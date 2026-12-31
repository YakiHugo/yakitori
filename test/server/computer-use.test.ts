import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { JsonObject } from "../../src/kernel/index.ts"
import { mcpResult } from "../../src/runtime/tools/mcp-result.ts"
import { createToolRegistry } from "../../src/runtime/tools/registry.ts"
import { ComputerControl } from "../../src/server/computer-control.ts"
import {
  bindComputerTool,
  connectComputerUse,
  disconnectComputerUse,
  isNativeComputerUseConfig,
  readComputerUseStatus,
} from "../../src/server/computer-use.ts"
import { createUserConfigStore } from "../../src/server/user-config.ts"

const directories: string[] = []
afterEach(async () => {
  vi.unstubAllEnvs()
  await Promise.all(
    directories
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true })),
  )
})

async function fixture(
  toolName = "observe",
  permissions: {
    accessibility: boolean
    screenRecording: boolean
    screenLocked?: boolean
  } = { accessibility: true, screenRecording: true },
) {
  const root = await mkdtemp(join(tmpdir(), "yakitori-computer-"))
  directories.push(root)
  const helperPath = join(root, "computer.cjs")
  // A real executable exercises initialization, permission probing and disposal.
  await writeFile(
    helperPath,
    `#!${process.execPath}
    const readline = require("node:readline");
    readline.createInterface({input: process.stdin}).on("line", line => {
      const request = JSON.parse(line);
      if (request.id === undefined) return;
      const result = request.method === "initialize"
        ? {protocolVersion: request.params.protocolVersion, capabilities: {tools: {}}, serverInfo: {name: "test-computer", version: "1"}}
        : request.method === "tools/call"
          ? request.params.name === "internal" && request.params.arguments.action === "status"
            ? {content: [], structuredContent: ${JSON.stringify(permissions)}}
            : {content: [], isError: true}
          : {tools: [${JSON.stringify(toolName)}, "input", "app", "internal"].map(name => ({name, annotations: {readOnlyHint: name === "observe"}, inputSchema: {type:"object"}}))};
      process.stdout.write(JSON.stringify({jsonrpc:"2.0", id:request.id, result}) + "\\n");
    });`,
    { mode: 0o755 },
  )
  const configPath = join(root, "config.toml")
  await writeFile(configPath, 'instructions = "preserve this"\n')
  return {
    options: { helperPath, platform: "darwin" },
    configPath,
    config: createUserConfigStore({ configPath }),
  }
}

describe("computer use connection", () => {
  it("recognizes diagnostics from the configured native executable and its MCP arguments", () => {
    const command = join(
      tmpdir(),
      "Yakitori Computer.app",
      "Contents",
      "MacOS",
      "yakitori-computer",
    )
    vi.stubEnv("YAKITORI_COMPUTER_EXECUTABLE", command)
    const native = { command, args: ["--mcp"] }
    expect(isNativeComputerUseConfig(native)).toBe(true)
    expect(
      isNativeComputerUseConfig({ ...native, command: "/other/server" }),
    ).toBe(false)
    expect(
      isNativeComputerUseConfig({ ...native, args: ["--mcp", "--other"] }),
    ).toBe(false)
    expect(
      isNativeComputerUseConfig({ url: "http://localhost/computer" }),
    ).toBe(false)
  })

  it("discovers a real MCP process and persists native connect and disconnect across store reloads", async () => {
    const { config, configPath, options } = await fixture()
    expect(await readComputerUseStatus(config, options)).toMatchObject({
      available: true,
      connected: false,
    })
    const connected = await connectComputerUse(config, options)
    expect(connected).toMatchObject({
      available: true,
      connected: true,
      tools: ["observe", "input", "app"],
    })
    expect(JSON.stringify(connected)).not.toContain("codex")
    const reloaded = createUserConfigStore({ configPath })
    const saved = await reloaded.readConfiguration()
    expect(saved.baseInstructions).toBe("preserve this")
    expect(saved.mcpServers?.computer).toMatchObject({
      enabled: true,
      enabledTools: ["observe", "input", "app"],
      args: ["--mcp"],
    })
    expect(await readComputerUseStatus(reloaded, options)).toMatchObject({
      connected: true,
      tools: ["observe", "input", "app"],
    })
    expect(await disconnectComputerUse(reloaded, options)).toMatchObject({
      connected: false,
    })
    expect(
      (await config.readConfiguration()).mcpServers?.computer?.enabled,
    ).toBe(false)
  })

  it("connects with a passive status check and preserves partial macOS access", async () => {
    const { config, options } = await fixture("observe", {
      accessibility: false,
      screenRecording: true,
    })
    expect(await connectComputerUse(config, options)).toMatchObject({
      connected: true,
      permissions: { accessibility: false, screenRecording: true },
    })
  })

  it("does not enable computer use when the passive probe reports a locked session", async () => {
    const { config, options } = await fixture("observe", {
      accessibility: true,
      screenRecording: true,
      screenLocked: true,
    })
    await expect(connectComputerUse(config, options)).rejects.toThrow("Unlock")
    expect(
      (await config.readConfiguration()).mcpServers?.computer,
    ).toBeUndefined()
  })

  it("does not persist a connection when the service lacks its desktop tool", async () => {
    const { config, configPath, options } = await fixture("unrelated")
    const before = await readFile(configPath, "utf8")
    await expect(connectComputerUse(config, options)).rejects.toThrow(
      "desktop tool",
    )
    expect(await readFile(configPath, "utf8")).toBe(before)
  })

  it("does not claim readiness when the configured desktop tool is disabled", async () => {
    const { config, options } = await fixture()
    await connectComputerUse(config, options)
    await config.writeValue({
      keyPath: ["mcp_servers", "computer", "disabled_tools"],
      value: ["input"],
    })
    expect(await readComputerUseStatus(config, options)).toMatchObject({
      connected: false,
      tools: [],
    })
  })

  it("reports unavailable without configuring a backend on unsupported hosts", async () => {
    const { config, configPath, options } = await fixture()
    const unsupported = { ...options, platform: "linux" }
    expect(await readComputerUseStatus(config, unsupported)).toMatchObject({
      available: false,
      connected: false,
      backend: null,
    })
    await expect(connectComputerUse(config, unsupported)).rejects.toThrow(
      "macOS before connecting",
    )
    expect(await readFile(configPath, "utf8")).toBe(
      'instructions = "preserve this"\n',
    )
  })
})

const owner = {
  sessionId: "session",
  turnId: "turn",
  interrupt: async () => {},
  released: Promise.resolve(),
}

function executeComputerReply(
  reply: JsonObject,
  nativeHelper = true,
  name: "input" | "observe" = "input",
) {
  const tool = bindComputerTool(
    {
      toolName: { namespace: "computer", name },
      description: name,
      inputSchema: {},
      approvalRequirement: { kind: "none" },
      effect: name === "observe" ? "observe" : "mutate",
      execute: (_input, context) => mcpResult(reply, context),
    },
    new ComputerControl(),
    () => owner,
    nativeHelper,
  )
  return tool.execute(
    { action: name === "observe" ? "observe" : "click" },
    {
      workspaceRoot: "/",
      turnId: owner.turnId,
      documentReading: { images: true, nativePdf: false },
    },
  )
}

it("exposes the native sequence failure and retains the postcondition error of the stopped step", async () => {
  const failure = await executeComputerReply({
    isError: true,
    structuredContent: {
      code: "sequence_stopped",
      completed_steps: [
        { action: "click", after_error: { code: "screen_locked" } },
      ],
    },
    content: [{ type: "text", text: "Sequence stopped after dispatch." }],
  })
  expect(failure).toMatchObject({ ok: false, code: "sequence_stopped" })
  expect(failure.desktopFailureCodes?.toSorted()).toEqual([
    "screen_locked",
    "sequence_stopped",
  ])
})

it("keeps text, invalid fields and an unrelated computer server out of desktop failure metadata", async () => {
  const reply = {
    isError: true,
    content: [{ type: "text", text: "screen_locked: the screen is locked" }],
  }
  for (const response of [
    executeComputerReply(reply),
    executeComputerReply({
      ...reply,
      structuredContent: { code: "arbitrary message" },
    }),
    executeComputerReply(
      { ...reply, structuredContent: { code: "screen_locked" } },
      false,
    ),
  ]) {
    const result = await response
    expect(result).toMatchObject({ ok: false, code: "mcp_tool_error" })
    expect(result.desktopFailureCodes ?? []).toEqual([])
  }
})

it("retains observation diagnostics on successful input and observation receipts", async () => {
  const input = await executeComputerReply({
    content: [],
    structuredContent: {
      effect: "unverified",
      observation: { accessibility_error_code: "app_control_not_allowed" },
      after_error: {
        code: "screen_locked",
        message: "The screen locked after the click.",
      },
    },
  })
  expect(input.ok).toBe(true)
  expect(input.desktopFailureCodes?.toSorted()).toEqual([
    "app_control_not_allowed",
    "screen_locked",
  ])
  const observation = await executeComputerReply(
    {
      content: [],
      structuredContent: {
        accessibility_error_code: "app_control_not_allowed",
        elements: [{ value: "user_input_active", code: "hotkey_blocked" }],
      },
    },
    true,
    "observe",
  )
  expect(observation).toMatchObject({
    ok: true,
    desktopFailureCodes: ["app_control_not_allowed"],
  })
})

it("keeps desktop search results scoped to the model when two steps share the same catalog", async () => {
  const registry = createToolRegistry([])
  registry.replaceExternalSource("computer", [
    bindComputerTool(
      {
        toolName: { namespace: "computer", name: "observe" },
        description: "Observe",
        exposure: "deferred",
        inputSchema: {
          type: "object",
          properties: { mode: { type: "string", enum: ["ax", "vision"] } },
        },
        approvalRequirement: { kind: "none" },
        effect: "observe",
        execute: async () => ({ ok: true, output: {}, content: "" }),
      },
      new ComputerControl(),
      () => owner,
      true,
    ),
  ])
  const step = (textOnly: boolean) =>
    registry.finalize({
      textOnly,
      enabledTrustedTools: new Set(),
      customToolMode: "native",
      wireProtocol: "openai_deferred",
    })
  const text = step(true)
  const vision = step(false)
  try {
    expect(vision.search("CUA")).toMatchObject([
      {
        name: "computer__observe",
        inputSchema: { properties: { mode: { enum: ["ax", "vision"] } } },
      },
    ])
    expect(text.search("查找控件")).toMatchObject([
      {
        name: "computer__observe",
        inputSchema: { properties: { mode: { enum: ["ax"] } } },
      },
    ])
  } finally {
    await Promise.all([text.release(), vision.release()])
    await registry.dispose()
  }
})

it("can reject image-bearing computer requests before any input or clipboard access", async () => {
  const control = new ComputerControl()
  const execute = vi.fn(async () => ({
    ok: true as const,
    output: {},
    content: "done",
  }))
  const bind = (name: string, native = true) =>
    bindComputerTool(
      {
        toolName: { namespace: "computer", name },
        description: name,
        inputSchema: {},
        approvalRequirement: {
          kind: "approval",
          action: "mcp_tool",
          subject: `computer/${name}`,
        },
        effect: "opaque",
        execute,
      },
      control,
      () => owner,
      native,
    )
  const input = bind("input")
  const context = {
    workspaceRoot: "/",
    turnId: owner.turnId,
    documentReading: { images: false, nativePdf: false },
  }
  const sequence = {
    action: "sequence",
    pid: 41,
    window_id: 6,
    steps: [
      {
        action: "type",
        text: "private text",
        selector: { title: "sensitive" },
        delivery: "foreground",
      },
      { action: "press", after: "both" },
    ],
  }
  if (typeof input.approvalRequirement !== "function")
    throw new Error("Missing approval.")
  expect(await input.approvalRequirement(sequence, context)).toEqual({
    kind: "approval",
    action: "computer_control",
    subject:
      "computer/input sequence pid=41 window_id=6 foreground type → press",
  })
  const snapshotId = "snapshot_4d307948-9e25-46f3-a275-c04011538a75"
  expect(
    await input.approvalRequirement(
      {
        action: "press",
        snapshot_id: snapshotId,
        element: 3,
        pid: 11,
        window_id: 7,
        clipboard_action: "clear",
      },
      context,
    ),
  ).toMatchObject({ subject: `computer/input press element=3 ${snapshotId}` })
  const click = { action: "click", after: "vision" }
  for (const request of [
    click,
    sequence,
    { action: "sequence", steps: [{ action: "wait_for", mode: "both" }] },
  ])
    expect(await input.execute(request, context)).toMatchObject({
      ok: false,
      code: "unsupported_model",
    })
  expect(
    await bind("app").execute(
      {
        action: "clipboard",
        clipboard_action: "read",
        clipboard_formats: ["image"],
      },
      context,
    ),
  ).toMatchObject({ ok: false, code: "unsupported_model" })
  expect(execute).not.toHaveBeenCalled()
  expect(control.owner).toBeUndefined()
  expect(await input.execute({ ...click, after: "ax" }, context)).toMatchObject(
    { ok: true },
  )
  expect(await bind("input", false).execute(click, context)).toMatchObject({
    ok: true,
  })
  expect(
    await input.execute(click, {
      ...context,
      documentReading: { images: true, nativePdf: false },
    }),
  ).toMatchObject({ ok: true })
})

it("admits AX-only computer observations for text models and releases the reader on completion", async () => {
  const control = new ComputerControl()
  const tool = bindComputerTool(
    {
      toolName: { namespace: "computer", name: "observe" },
      description: "observe",
      inputSchema: {},
      approvalRequirement: { kind: "none" },
      effect: "observe",
      async execute() {
        return { ok: true, output: {}, content: "observed" }
      },
    },
    control,
    () => owner,
  )
  const context = { workspaceRoot: "/", turnId: owner.turnId }
  for (const input of [
    { action: "observe" },
    { action: "zoom" },
    { action: "wait_for_change", mode: "vision" },
  ]) {
    expect(await tool.execute(input, context)).toMatchObject({
      ok: false,
      code: "unsupported_model",
    })
    expect(
      await tool.execute(input, {
        ...context,
        documentReading: { images: true, nativePdf: false },
      }),
    ).toMatchObject({ ok: true })
  }
  for (const input of [
    { action: "list" },
    { action: "query" },
    { action: "observe", mode: "ax" },
    { action: "wait_for" },
  ])
    expect(await tool.execute(input, context)).toMatchObject({ ok: true })
  expect(control.acquire({ ...owner, sessionId: "other" })).toBeUndefined()
  control.disconnect()
  expect(await tool.execute({ action: "query" }, context)).toMatchObject({
    ok: false,
    code: "computer_disconnected",
    desktopFailureCodes: ["computer_disconnected"],
  })
})
