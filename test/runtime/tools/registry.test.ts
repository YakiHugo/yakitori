import { describe, expect, it } from "vitest"
import { isModelMessage } from "../../../src/kernel/events.ts"
import {
  canonicalToolName,
  createDefaultTools,
  createToolRegistry,
  plainToolName,
} from "../../../src/runtime/tools/registry.ts"
import type { ToolName } from "../../../src/runtime/tools/tool-name.ts"
import type {
  RuntimeTool,
  ToolExposure,
} from "../../../src/runtime/tools/types.ts"

describe("finalized tool router", () => {
  it("enables current collaboration tools by default and honors a host opt-out", () => {
    const collaborationTools = [
      "spawn_agent",
      "send_message",
      "followup_task",
      "wait_agent",
      "interrupt_agent",
      "list_agents",
      "list_models",
      "create_thread",
      "list_threads",
      "read_thread",
      "send_message_to_thread",
      "wait_threads",
    ]
    const defaults = createToolRegistry()
    const router = finalize(defaults, new Set(defaults.trustedToolNames()))
    expect(router.modelDefinitions.map(({ name }) => name)).toEqual(
      expect.arrayContaining(collaborationTools),
    )
    for (const [query, name] of [
      ["创建会话", "create_thread"],
      ["思考强度", "list_models"],
      ["list subagents", "list_agents"],
      ["查看子代理状态", "list_agents"],
      ["stop subagent", "interrupt_agent"],
      ["中断子代理", "interrupt_agent"],
    ] as const) {
      expect(router.search(query)[0]?.name).toBe(name)
      expect(router.definitions.map((tool) => tool.name)).not.toContain(name)
      expect(router.deferredDefinitions.map((tool) => tool.name)).toContain(name)
    }
    expect(router.search("帮我查找历史对话")[0]?.name).toBe("list_threads")
    expect(router.definitions.some(({ name }) => name === "list_threads")).toBe(false)
    expect(router.deferredDefinitions.some(({ name }) => name === "read_document")).toBe(true)

    const restricted = createToolRegistry(
      createDefaultTools({ includeMultiAgent: false }),
    )
    const restrictedRouter = finalize(
      restricted,
      new Set(defaults.trustedToolNames()),
    )
    for (const name of collaborationTools) {
      expect(restrictedRouter.get(name)).toBeUndefined()
    }
  })

  it("advertises and dispatches the same enabled tool set", async () => {
    const registry = createToolRegistry([tool("read_file"), tool("grep")])
    const router = finalize(registry, new Set(["grep"]))

    expect(router.definitions.map((definition) => definition.name)).toEqual([
      "grep",
    ])
    expect(router.get("read_file")).toBeUndefined()
    await expect(
      router.execute("read_file", {}, { workspaceRoot: "/workspace" }),
    ).resolves.toMatchObject({
      ok: false,
      code: "unknown_tool",
      message: "Unknown or disabled tool: read_file",
    })
    await expect(
      router.execute("grep", {}, { workspaceRoot: "/workspace" }),
    ).resolves.toMatchObject({ ok: true, output: { name: "grep" } })
  })

  it("uses runtime parallel capability but never grants it to hidden or unknown tools", () => {
    const parallel = { ...tool("parallel"), supportsParallelToolCalls: true }
    const hidden = {
      ...tool("hidden"),
      exposure: "hidden" as const,
      supportsParallelToolCalls: true,
    }
    const registry = createToolRegistry([parallel, hidden])
    const router = finalize(registry, new Set(["parallel", "hidden"]))

    expect(router.supportsParallelToolCalls("parallel")).toBe(true)
    expect(router.supportsParallelToolCalls("hidden")).toBe(false)
    expect(router.supportsParallelToolCalls("missing")).toBe(false)
  })

  it("matches Codex builtin parallel opt-ins for exec and collaboration ordering", () => {
    const registry = createToolRegistry()
    const router = finalize(registry, new Set(registry.trustedToolNames()))

    expect(router.supportsParallelToolCalls("exec_command")).toBe(true)
    expect(router.supportsParallelToolCalls("read_file")).toBe(true)
    expect(router.supportsParallelToolCalls("spawn_agent")).toBe(false)
    expect(router.supportsParallelToolCalls("list_agents")).toBe(true)
  })

  it("rejects duplicate tool names before a Step is finalized", () => {
    expect(() => createToolRegistry([tool("grep"), tool("grep")])).toThrow(
      "Duplicate trusted tool name: grep",
    )
  })

  it("advertises direct tools, searches deferred tools, and omits hidden tools", async () => {
    const registry = createToolRegistry([])
    const direct = identifiedTool(
      { namespace: "calendar", name: "create_event" },
      "direct",
    )
    const deferred = identifiedTool(
      { namespace: "calendar", name: "search_events" },
      "deferred",
      "deferred",
    )
    const hidden = identifiedTool(
      { namespace: "calendar", name: "refresh_token" },
      "hidden",
      "hidden",
    )
    registry.replaceExternalSource("calendar-server", [
      direct,
      deferred,
      hidden,
    ])
    const router = finalize(registry, new Set())

    expect(router.definitions.map((definition) => definition.name)).toEqual([
      "calendar__create_event",
      "tool_search",
    ])
    expect(router.search("search calendar events")).toMatchObject([
      { name: "calendar__search_events" },
    ])
    expect(router.search("search calendar events", 21)).toMatchObject([
      { name: "calendar__search_events" },
    ])
    expect(
      JSON.stringify(
        router.definitions.find(({ name }) => name === "tool_search")
          ?.inputSchema,
      ),
    ).not.toContain('"maximum"')
    await expect(
      router.execute(
        "tool_search",
        { query: "search calendar events", limit: 21 },
        { workspaceRoot: "/workspace" },
      ),
    ).resolves.toMatchObject({
      ok: true,
      output: { tools: [{ name: "calendar__search_events" }] },
    })
    await expect(
      router.execute(
        "calendar__search_events",
        {},
        { workspaceRoot: "/workspace" },
      ),
    ).resolves.toMatchObject({ ok: true, content: "deferred" })
  })

  it("returns eight deferred tools by default", () => {
    const registry = createToolRegistry([])
    registry.replaceExternalSource(
      "calendar-server",
      Array.from({ length: 9 }, (_, index) =>
        identifiedTool(
          { namespace: "calendar", name: `search_events_${String(index)}` },
          "deferred",
          "deferred",
        ),
      ),
    )
    const router = finalize(registry, new Set())

    expect(router.search("search events")).toHaveLength(8)
  })

  it("adds newly registered external tools to the next Step without mutating the trusted allowlist", () => {
    const registry = createToolRegistry([tool("read_file")])
    const trustedTools = new Set(["read_file"])
    const beforeRegistration = finalize(registry, trustedTools)

    registry.replaceExternalSource("calendar-server", [
      identifiedTool({ namespace: "calendar", name: "list_events" }),
    ])
    const afterRegistration = finalize(registry, trustedTools)

    expect(
      beforeRegistration.definitions.map((definition) => definition.name),
    ).toEqual(["read_file"])
    expect(
      afterRegistration.definitions.map((definition) => definition.name),
    ).toEqual(["read_file", "calendar__list_events"])
  })

  it("keeps wire definitions byte-stable across equivalent external catalog refreshes", () => {
    const registry = createToolRegistry([])
    const alpha = identifiedTool({ namespace: "demo", name: "alpha" })
    const beta = identifiedTool({ namespace: "demo", name: "beta" })
    const a = { type: "string", enum: ["z", "a"] }
    const b = { type: "number" }
    registry.replaceExternalSource("demo", [
      alpha,
      {
        ...beta,
        inputSchema: { type: "object", properties: { b, a } },
      },
    ])
    const first = finalize(registry, new Set())
    registry.replaceExternalSource("demo", [
      {
        ...beta,
        inputSchema: {
          properties: { a: { enum: ["z", "a"], type: "string" }, b },
          type: "object",
        },
      },
      alpha,
    ])
    const next = finalize(registry, new Set())
    expect(JSON.stringify(next.definitions)).toEqual(
      JSON.stringify(first.definitions),
    )
    expect(next.definitions[1]?.inputSchema).toMatchObject({
      properties: { a },
    })
  })

  it("validates structured names at the external registration boundary", () => {
    const registry = createToolRegistry([])
    const invalid = {
      ...tool("read"),
      toolName: { namespace: "bad__namespace", name: "read" },
    }

    expect(() => registry.replaceExternalSource("mcp-a", [invalid])).toThrow(
      "Invalid tool namespace name",
    )
    expect(() =>
      registry.replaceExternalSource(" mcp-a", [tool("read")]),
    ).toThrow("contain no surrounding whitespace")
    expect(() => canonicalToolName({ namespace: "a", name: "_b" })).toThrow(
      "Invalid namespaced tool boundary",
    )
    expect(() => canonicalToolName({ namespace: "a_", name: "b" })).toThrow(
      "Invalid namespaced tool boundary",
    )
  })

  it("protects trusted names and namespace ownership from external tools", () => {
    const registry = createToolRegistry([
      tool("read_file"),
      identifiedTool({ namespace: "github", name: "status" }),
    ])
    expect(() =>
      registry.replaceExternalSource("mcp-a", [tool("read_file")]),
    ).toThrow("conflicting tool read_file")
    expect(() =>
      registry.replaceExternalSource("mcp-a", [tool("exec_command")]),
    ).toThrow("conflicting tool exec_command")
    expect(() =>
      registry.replaceExternalSource("mcp-a", [tool("create_visualization")]),
    ).toThrow("conflicting tool create_visualization")
    expect(() =>
      registry.replaceExternalSource("mcp-a", [
        identifiedTool({ namespace: "github", name: "issues" }),
      ]),
    ).toThrow("conflicting tool github__issues")
    registry.replaceExternalSource("mcp-a", [
      identifiedTool({ namespace: "gitlab", name: "pulls" }),
    ])
    expect(() =>
      registry.replaceExternalSource("trusted", [
        identifiedTool({ namespace: "gitlab", name: "issues" }),
      ]),
    ).toThrow("conflicting tool gitlab__issues")
  })

  it("keeps trusted configuration and external catalogs scoped separately", () => {
    const trusted = [tool("read_file")]
    const firstSession = createToolRegistry(trusted)
    const secondSession = createToolRegistry(trusted)

    firstSession.replaceExternalSource("calendar-server", [
      identifiedTool({ namespace: "calendar", name: "events" }),
    ])

    expect(firstSession.trustedToolNames()).toEqual(["read_file"])
    expect(secondSession.trustedToolNames()).toEqual(["read_file"])
    expect(
      finalize(
        firstSession,
        new Set(firstSession.trustedToolNames()),
      ).definitions.map((definition) => definition.name),
    ).toEqual(["read_file", "calendar__events"])
    expect(
      finalize(
        secondSession,
        new Set(secondSession.trustedToolNames()),
      ).definitions.map((definition) => definition.name),
    ).toEqual(["read_file"])
  })

  it("keeps a finalized router bound to the runtime the model saw", async () => {
    const registry = createToolRegistry([])
    const toolName = { namespace: "demo", name: "lookup" }
    registry.replaceExternalSource("demo", [
      identifiedTool(toolName, "version one"),
    ])
    const first = finalize(registry, new Set([canonicalToolName(toolName)]))

    registry.replaceExternalSource("demo", [])
    registry.replaceExternalSource("demo", [
      identifiedTool(toolName, "version two"),
    ])
    const second = finalize(registry, new Set([canonicalToolName(toolName)]))

    await expect(
      first.execute("demo__lookup", {}, { workspaceRoot: "/workspace" }),
    ).resolves.toMatchObject({ content: "version one" })
    await expect(
      second.execute("demo__lookup", {}, { workspaceRoot: "/workspace" }),
    ).resolves.toMatchObject({ content: "version two" })
    await first.release()
    await second.release()
  })

  it("keeps deferred search results bound to each Step when replacement runtimes have the same definition", async () => {
    const registry = createToolRegistry([])
    const toolName = { namespace: "demo", name: "lookup" }
    registry.replaceExternalSource("demo", [
      identifiedTool(toolName, "version one", "deferred"),
    ])
    const first = finalize(registry, new Set())

    registry.replaceExternalSource("demo", [
      identifiedTool(toolName, "version two", "deferred"),
    ])
    const second = finalize(registry, new Set())

    for (const router of [first, second]) {
      expect(router.search("lookup")).toMatchObject([
        { name: "demo__lookup", description: "demo__lookup description" },
      ])
    }
    await expect(
      first.execute("demo__lookup", {}, { workspaceRoot: "/workspace" }),
    ).resolves.toMatchObject({ content: "version one" })
    await expect(
      second.execute("demo__lookup", {}, { workspaceRoot: "/workspace" }),
    ).resolves.toMatchObject({ content: "version two" })
    await first.release()
    await second.release()
    await registry.dispose()
  })

  it("replaces one external source atomically and retires old runtimes after Step release", async () => {
    const disposed: string[] = []
    const versionOne = {
      ...identifiedTool({ namespace: "demo", name: "lookup" }, "version one"),
      dispose() {
        disposed.push("version one")
      },
    }
    const versionTwo = {
      ...identifiedTool({ namespace: "demo", name: "lookup" }, "version two"),
      dispose() {
        disposed.push("version two")
      },
    }
    const registry = createToolRegistry([])
    registry.replaceExternalSource("demo", [versionOne])
    const oldStep = finalize(registry, new Set())

    expect(registry.replaceExternalSource("demo", [versionTwo])).toEqual({
      removed: 1,
      registered: 1,
    })
    expect(disposed).toEqual([])
    await expect(
      oldStep.execute("demo__lookup", {}, { workspaceRoot: "/workspace" }),
    ).resolves.toMatchObject({ content: "version one" })

    const newStep = finalize(registry, new Set())
    await expect(
      newStep.execute("demo__lookup", {}, { workspaceRoot: "/workspace" }),
    ).resolves.toMatchObject({ content: "version two" })
    await oldStep.release()
    expect(disposed).toEqual(["version one"])
    await newStep.release()
    await registry.dispose()
    expect(disposed).toEqual(["version one", "version two"])
  })

  it("keeps a disposable runtime leased while readiness outlives its Step", async () => {
    let entered!: () => void
    let resolveReadiness!: () => void
    const readinessEntered = new Promise<void>((resolve) => {
      entered = resolve
    })
    const readiness = new Promise<void>((resolve) => {
      resolveReadiness = resolve
    })
    let disposed = false
    const runtime = {
      ...identifiedTool({ namespace: "demo", name: "lookup" }),
      async waitUntilReady() {
        entered()
        await readiness
      },
      dispose() {
        disposed = true
      },
    }
    const registry = createToolRegistry([])
    registry.replaceExternalSource("demo", [runtime])
    const step = finalize(registry, new Set())
    const pendingReadiness = step.waitUntilReady("demo__lookup", {
      workspaceRoot: "/workspace",
    })
    await readinessEntered

    registry.replaceExternalSource("demo", [])
    await step.release()
    expect(disposed).toBe(false)

    resolveReadiness()
    await pendingReadiness
    expect(disposed).toBe(true)
  })

  it("leaves the previous external source untouched when replacement validation fails", async () => {
    const registry = createToolRegistry([tool("read_file")])
    const previous = identifiedTool(
      { namespace: "demo", name: "lookup" },
      "previous",
    )
    registry.replaceExternalSource("demo", [previous])

    expect(() =>
      registry.replaceExternalSource("demo", [
        identifiedTool({ namespace: "demo", name: "new_lookup" }),
        tool("read_file"),
      ]),
    ).toThrow("conflicting tool read_file")

    const step = finalize(registry, new Set(["read_file"]))
    expect(step.get("demo__lookup")).toBeDefined()
    expect(step.get("demo__new_lookup")).toBeUndefined()
    await expect(
      step.execute("demo__lookup", {}, { workspaceRoot: "/workspace" }),
    ).resolves.toMatchObject({ content: "previous" })
    await step.release()
    await registry.dispose()
  })

  it("uses exact-name lookup and BM25 identifier/schema terms for deferred tools", async () => {
    const registry = createToolRegistry([])
    registry.replaceExternalSource("grafana", [
      {
        ...identifiedTool(
          { namespace: "grafana-ai", name: "SearchDashboards" },
          "dashboards",
          "deferred",
        ),
        description: "Find observability views using XMLParsers",
        inputSchema: {
          type: "object",
          properties: {
            datasourceId: {
              anyOf: [
                {
                  type: "string",
                  description: "Prometheus data source identifier",
                },
              ],
            },
          },
        },
      },
    ])
    registry.replaceExternalSource("calendar", [
      {
        ...identifiedTool(
          { namespace: "calendar", name: "search_events" },
          "events",
          "deferred",
        ),
        description: "Find meetings and calendar appointments",
      },
    ])

    const step = finalize(registry, new Set())
    await expect(step.execute("tool_search", { query: "events", bogus: "x" }, { workspaceRoot: "/" })).resolves.toMatchObject({ ok: false, code: "invalid_tool_input" })
    expect(step.search("grafana-ai__SearchDashboards")[0]?.name).toBe(
      "grafana-ai__SearchDashboards",
    )
    expect(step.search("parser")[0]?.name).toBe("grafana-ai__SearchDashboards")
    expect(step.search("search dashboards")[0]?.name).toBe(
      "grafana-ai__SearchDashboards",
    )
    expect(step.search("Prometheus datasource")[0]?.name).toBe(
      "grafana-ai__SearchDashboards",
    )
    expect(step.deferredDefinitions).toHaveLength(2)
    expect(step.deferredDefinitions.every((tool) => tool.deferLoading)).toBe(
      true,
    )
    expect(step.modelDefinitions.map((tool) => tool.name)).toEqual([
      "tool_search",
      "calendar__search_events",
      "grafana-ai__SearchDashboards",
    ])
    await step.release()
    await registry.dispose()
  })

  it("captures runtime method identity and capabilities for the finalized Step", async () => {
    const mutable = {
      ...identifiedTool({ namespace: "demo", name: "mutable" }, "version one"),
      supportsParallelToolCalls: true,
    }
    const registry = createToolRegistry([])
    registry.replaceExternalSource("demo", [mutable])
    const router = finalize(registry, new Set())

    Reflect.set(mutable, "supportsParallelToolCalls", false)
    Reflect.set(mutable, "execute", async () => ({
      ok: true,
      output: {},
      content: "version two",
    }))

    expect(router.supportsParallelToolCalls("demo__mutable")).toBe(true)
    await expect(
      router.execute("demo__mutable", {}, { workspaceRoot: "/workspace" }),
    ).resolves.toMatchObject({ content: "version one" })
  })

  it("owns an immutable definition snapshot for deferred custom tools", () => {
    const external = {
      ...identifiedTool(
        { namespace: "demo", name: "evaluate" },
        "evaluate",
        "deferred",
      ),
      inputSchema: {
        type: "object",
        properties: { code: { type: "string" } },
        required: ["code"],
      },
      customInputFormat: {
        type: "grammar" as const,
        syntax: "lark" as const,
        definition: "start: /.+/",
      },
      customInputFallbackKey: "code",
      search: { searchText: "alpha evaluator", source: "demo" },
    } satisfies RuntimeTool
    const registry = createToolRegistry([])
    registry.replaceExternalSource("demo", [external])
    const router = finalize(registry, new Set())

    external.inputSchema.properties.code.type = "number"
    external.customInputFormat.definition = "start: /changed/"
    external.search.searchText = "beta evaluator"

    expect(router.search("evaluate")).toMatchObject([
      {
        inputSchema: { properties: { code: { type: "string" } } },
        inputFormat: { definition: "start: /.+/" },
      },
    ])
    expect(Object.isFrozen(router.search("evaluate")[0]?.inputSchema)).toBe(
      true,
    )
    expect(router.search("alpha")).toHaveLength(1)
    expect(router.search("beta")).toHaveLength(0)
  })

  it("produces durable deferred history when custom tools fall back to functions", () => {
    const external = {
      ...identifiedTool(
        { namespace: "demo", name: "evaluate" },
        "evaluate",
        "deferred",
      ),
      inputSchema: {
        type: "object",
        properties: { code: { type: "string" } },
        required: ["code"],
      },
      customInputFormat: {
        type: "grammar" as const,
        syntax: "lark" as const,
        definition: "start: /.+/",
      },
      customInputFallbackKey: "code",
      search: { searchText: "expression evaluator", source: "demo" },
    } satisfies RuntimeTool
    const registry = createToolRegistry([])
    registry.replaceExternalSource("demo", [external])
    const router = registry.finalize({
      enabledTrustedTools: new Set(),
      customToolMode: "function",
      wireProtocol: "anthropic_deferred",
    })

    const tools = router.search("evaluate")
    expect(tools).toMatchObject([
      {
        name: "demo__evaluate",
        inputSchema: { required: ["code"] },
        deferLoading: true,
      },
    ])
    expect(tools[0]).not.toHaveProperty("kind")
    expect(tools[0]).not.toHaveProperty("inputFormat")
    expect(tools[0]).not.toHaveProperty("customInputFallbackKey")
    expect(
      isModelMessage({
        role: "tool",
        toolCallId: "search_1",
        content: [{ type: "text", text: JSON.stringify({ tools }) }],
        toolSearch: { tools },
      }),
    ).toBe(true)
  })

  it("keeps captured deferred custom definitions in their Step's encoding when later Steps change mode", async () => {
    const external = {
      ...identifiedTool(
        { namespace: "demo", name: "evaluate" },
        "evaluate",
        "deferred",
      ),
      inputSchema: {
        type: "object",
        properties: { code: { type: "string" } },
        required: ["code"],
      },
      customInputFormat: {
        type: "grammar" as const,
        syntax: "lark" as const,
        definition: "start: /.+/",
      },
      customInputFallbackKey: "code",
    } satisfies RuntimeTool
    const registry = createToolRegistry([])
    registry.replaceExternalSource("demo", [external])
    const native = finalize(registry, new Set())
    const functions = registry.finalize({
      enabledTrustedTools: new Set(),
      customToolMode: "function",
      wireProtocol: "anthropic_deferred",
    })
    const nativeAgain = finalize(registry, new Set())

    expect(functions.search("evaluate")).toMatchObject([
      { name: "demo__evaluate", inputSchema: { required: ["code"] } },
    ])
    expect(functions.search("evaluate")[0]).not.toHaveProperty("kind")
    for (const router of [native, nativeAgain]) {
      expect(router.search("evaluate")).toMatchObject([
        {
          name: "demo__evaluate",
          kind: "custom",
          inputFormat: { definition: "start: /.+/" },
        },
      ])
    }
    await native.release()
    await functions.release()
    await nativeAgain.release()
    await registry.dispose()
  })

  it("refreshes a later Step when deferred metadata mutates in place", async () => {
    const external = {
      ...identifiedTool(
        { namespace: "demo", name: "lookup" },
        "version one",
        "deferred",
      ),
      search: { searchText: "alpha lookup", source: "demo" },
    } satisfies RuntimeTool
    const registry = createToolRegistry([])
    registry.replaceExternalSource("demo", [external])
    const first = finalize(registry, new Set())

    external.description = "version two description"
    external.search.searchText = "beta lookup"
    const second = finalize(registry, new Set())

    expect(first.search("alpha")).toMatchObject([
      { name: "demo__lookup", description: "demo__lookup description" },
    ])
    expect(first.search("beta")).toHaveLength(0)
    expect(second.search("alpha")).toHaveLength(0)
    expect(second.search("beta")).toMatchObject([
      { name: "demo__lookup", description: "version two description" },
    ])
    await first.release()
    await second.release()
  })

  it("rejects custom tools without a required string fallback property", () => {
    const invalid = {
      ...identifiedTool({ namespace: "demo", name: "invalid" }),
      customInputFormat: {
        type: "grammar" as const,
        syntax: "lark" as const,
        definition: "start: /.+/",
      },
      customInputFallbackKey: "code",
      inputSchema: {
        type: "object",
        properties: { code: { type: "number" } },
        required: [],
      },
    } satisfies RuntimeTool

    expect(() =>
      createToolRegistry([]).replaceExternalSource("demo", [invalid]),
    ).toThrow("must require string property code")
  })

  it("keeps execution presentation separate from approval requirements", async () => {
    const registry = createToolRegistry()
    const router = finalize(registry, new Set(registry.trustedToolNames()))

    await expect(
      router.approvalRequirement(
        "read_file",
        { path: "README.md" },
        { workspaceRoot: "/workspace" },
      ),
    ).resolves.toEqual({ kind: "none" })
    await expect(
      router.approvalRequirement(
        "write_file",
        { path: "src/a.ts", content: "value" },
        { workspaceRoot: "/workspace" },
      ),
    ).resolves.toMatchObject({
      kind: "approval",
      action: "file_change",
      subject: "src/a.ts",
    })
    await expect(
      router.approvalRequirement(
        "exec_command",
        { cmd: "git status" },
        { workspaceRoot: process.cwd() },
      ),
    ).resolves.toMatchObject({
      kind: "approval",
      action: "command_execution",
      subject: "git status",
      workingDirectory: process.cwd(),
    })

    const requirements = await Promise.all(
      router.modelDefinitions.map(async (definition) => {
        const requirement = await router.approvalRequirement(
          definition.name,
          approvalInput(definition.name),
          { workspaceRoot: process.cwd() },
        )
        return [
          definition.name,
          requirement.kind === "none" ? "none" : requirement.action,
        ] as const
      }),
    )
    expect(Object.fromEntries(requirements)).toEqual({
      read_file: "none",
      view_image: "none",
      read_document: "none",
      grep: "none",
      glob: "none",
      edit_file: "file_change",
      write_file: "file_change",
      apply_patch: "file_change",
      exec_command: "command_execution",
      write_stdin: "none",
      web_fetch: "network_fetch",
      web_search: "none",
      create_visualization: "none",
      request_user_input_async: "none",
      spawn_agent: "none",
      send_message: "none",
      followup_task: "none",
      wait_agent: "none",
      interrupt_agent: "none",
      list_agents: "none",
      list_models: "none",
      create_thread: "create_thread",
      list_threads: "none",
      read_thread: "none",
      send_message_to_thread: "send_message_to_thread",
      wait_threads: "none",
      tool_search: "none",
      run_script: "none",
    })


    expect(
      router.describeExecution("exec_command", { cmd: "git status" }),
    ).toMatchObject({ type: "command_execution", command: "git status" })
  })

  it("lets the owning tool project its completed durable execution", () => {
    const registry = createToolRegistry([
      {
        ...tool("grep"),
        completeExecution(started, output) {
          return {
            ...started,
            type: "file_search",
            operation: "grep",
            pattern: "needle",
            lineNumbers: true,
            result: {
              path: ".",
              outputMode: "content",
              count: 1,
              truncated: false,
              timedOut: false,
              matches: [{ path: "src/a.ts", line: 4, text: String(output) }],
            },
          }
        },
      },
    ])
    const router = finalize(registry, new Set(["grep"]))

    expect(
      router.completeExecution(
        "grep",
        {
          type: "file_search",
          operation: "grep",
          pattern: "needle",
          lineNumbers: true,
        },
        "matched",
        true,
      ),
    ).toMatchObject({
      result: {
        matches: [{ path: "src/a.ts", line: 4, text: "matched" }],
      },
    })
  })
})

function tool(name: string): RuntimeTool {
  return identifiedTool(plainToolName(name), name)
}

function finalize(
  registry: ReturnType<typeof createToolRegistry>,
  enabledTrustedTools: ReadonlySet<string>,
) {
  return registry.finalize({
    enabledTrustedTools,
    customToolMode: "native",
    wireProtocol: "openai_deferred",
  })
}

function identifiedTool(
  toolName: ToolName,
  content = canonicalToolName(toolName),
  exposure: ToolExposure = "direct",
): RuntimeTool {
  return {
    toolName,
    exposure,
    description: `${canonicalToolName(toolName)} description`,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
    approvalRequirement: { kind: "none" },
    effect: "observe",
    async execute() {
      return {
        ok: true,
        output: { name: canonicalToolName(toolName) },
        content,
      }
    },
  }
}

function approvalInput(name: string) {
  if (name === "web_fetch") return { url: "https://example.com/" }
  if (name === "exec_command") return { cmd: "git status" }
  if (name === "write_file") return { path: "a.txt", content: "value" }
  if (name === "edit_file") {
    return { path: "a.txt", oldString: "old", newString: "new" }
  }
  return {}
}
