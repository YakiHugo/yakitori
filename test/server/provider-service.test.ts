import { randomUUID } from "node:crypto"
import {
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  createProviderRegistry,
  type ModelRequest,
} from "../../src/runtime/index.ts"
import { providerPresets } from "../../src/runtime/models/provider-presets.ts"
import { createPermissionGate } from "../../src/runtime/permission-gate.ts"
import { executeToolCalls } from "../../src/runtime/tool-execution.ts"
import { createToolExecutionGate } from "../../src/runtime/tool-execution-gate.ts"
import { createVisibleFileObservations } from "../../src/runtime/tools/visible-file-observations.ts"
import { createToolRegistry } from "../../src/runtime/tools/registry.ts"
import { resolveToolPermissionRequest } from "../../src/runtime/tool-permissions.ts"
import { ConfigurationError } from "../../src/server/config-errors.ts"
import { createModelSourceTool } from "../../src/server/model-source-tools.ts"
import {
  providerConfigValue,
  requireProviderConfiguration,
} from "../../src/server/provider-configuration.ts"
import { createProviderService } from "../../src/server/provider-service.ts"
import { createUserConfigStore } from "../../src/server/user-config.ts"

const directories: string[] = []
afterEach(async () => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  await Promise.all(
    directories
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true })),
  )
})

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "yakitori-providers-"))
  directories.push(directory)
  const configPath = join(directory, "config.toml")
  const credentialDirectory = join(directory, "keys")
  const userConfig = createUserConfigStore({ configPath })
  const registry = createProviderRegistry({})
  const registrySource = registry.register("test", {})
  const applied = vi.fn()
  const changed = vi.fn()
  const service = createProviderService({
    userConfig,
    credentialDirectory,
    registry: () => registry,
    changed,
    apply: (providers, configurations) => {
      applied(configurations)
      void registrySource.replace(providers)
    },
  })
  return {
    service,
    registry,
    userConfig,
    configPath,
    credentialDirectory,
    applied,
    changed,
  }
}

const configuration = {
  name: "Personal",
  wireApi: "openai_chat_completions",
  baseURL: "http://127.0.0.1:1/v1",
  models: [{ id: "coding-model", contextWindowTokens: 64000 }],
} as const

describe("provider configuration", () => {
  it("requests approval before using a new credential binding or changing a model source", async () => {
    const { service } = await fixture()
    const saved = await service.write({
      id: "personal",
      configuration,
      apiKey: "test-key",
    })
    const registry = createToolRegistry([createModelSourceTool(service)])
    const plan = registry.finalize({
      enabledTrustedTools: new Set(["configure_model_sources"]),
      customToolMode: "function",
      wireProtocol: "meta_dispatch",
    })
    const context = { workspaceRoot: tmpdir() }
    const permission = async (args: Record<string, unknown>) =>
      resolveToolPermissionRequest(
        await plan.approvalRequirement(
          "configure_model_sources",
          args,
          context,
        ),
        "auto_file_tools",
      )
    try {
      for (const args of [
        {
          action: "discover",
          id: "personal",
          base_url: "https://catalog.example/v1",
        },
        {
          action: "preview",
          id: "personal",
          model_ids: [],
          api_backend: "messages",
        },
        {
          action: "preview",
          base_url: "https://catalog.example/v1",
          env_key: "FIXTURE_MODEL_KEY",
        },
        {
          action: "discover",
          base_url: "https://catalog.example/v1",
          api_key: "test-key",
        },
        { action: "save", id: "personal" },
        { action: "remove", id: "personal" },
        { action: "move", id: "personal" },
        { action: "restore", undo_id: saved.undoId },
      ]) {
        const requirement = await permission(args)
        expect(requirement).toMatchObject({
          action: "model_source_change",
          subject: expect.stringContaining(args.action),
        })
        expect(JSON.stringify(requirement)).not.toContain("test-key")
      }
      for (const args of [
        { action: "list" },
        { action: "discover", id: "personal" },
        {
          action: "preview",
          id: "personal",
          base_url: "https://catalog.example/v1",
          model_ids: ["chosen"],
        },
        {
          action: "discover",
          authentication: "none",
          base_url: "https://catalog.example/v1",
        },
      ])
        expect(await permission(args)).toBeUndefined()
      // Settings can change while another tool waits for approval in this batch.
      const read = { action: "discover", id: "personal" }
      expect(await permission(read)).toBeUndefined()
      await service.write({
        id: "personal",
        configuration: {
          ...configuration,
          baseURL: "http://127.0.0.1:2/v1",
          enabled: false,
        },
        apiKey: "replacement",
      })
      const fetch = vi.fn()
      vi.stubGlobal("fetch", fetch)
      expect(
        await plan.execute("configure_model_sources", read, context),
      ).toMatchObject({
        ok: false,
        message: expect.stringContaining("source changed"),
      })
      expect(fetch).not.toHaveBeenCalled()
    } finally {
      await plan.release()
      await registry.dispose()
    }
  })

  it("binds each removal approval to the selected connection and credential", async () => {
    const { service, userConfig } = await fixture()
    const id = "personal"
    await service.write({ id, configuration, apiKey: "initial" })
    const tool = createModelSourceTool(service)
    const approve = tool.approvalRequirement
    if (typeof approve !== "function") throw new Error("Missing approval")
    const input = { action: "remove", id }
    const prepare = async () => {
      const context = { workspaceRoot: tmpdir(), invocationKey: {} }
      expect(await approve(input, context)).toMatchObject({
        kind: "approval",
        action: "model_source_change",
      })
      return () => tool.execute(input, context)
    }
    const original = await prepare()
    const updated = { ...configuration, baseURL: "http://127.0.0.1:2/v1" }
    await service.write({ id, configuration: updated })
    const beforeRotation = await prepare()
    expect(await original()).toMatchObject({
      ok: false,
      code: "model_source_configuration",
      message: expect.stringContaining("source changed"),
    })
    await service.write({ id, configuration: updated, apiKey: "replacement" })
    const current = await prepare()
    expect(await beforeRotation()).toMatchObject({
      ok: false,
      code: "model_source_configuration",
    })
    expect(await service.resolveCredential(id)).toBe("replacement")
    await service.write({ id: "work", configuration, apiKey: "work-key" })
    expect(await current()).toMatchObject({
      ok: true,
      output: { providers: [{ id: "work" }], undoId: expect.any(String) },
    })
    const saved = await userConfig.readConfiguration()
    expect(Object.keys(saved.modelProviders ?? {})).toEqual(["work"])
  })

  it("shows the destination path and sends no catalog request when a same-host change is denied", async () => {
    const { service } = await fixture()
    const requests: (string | undefined)[] = []
    const endpoint = createServer((request, response) => {
      requests.push(request.url)
      response
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ data: [{ id: "fixture-model" }] }))
    })
    await new Promise<void>((resolve) =>
      endpoint.listen(0, "127.0.0.1", resolve),
    )
    const registry = createToolRegistry([createModelSourceTool(service)])
    const toolPlan = registry.finalize({
      enabledTrustedTools: new Set(["configure_model_sources"]),
      customToolMode: "function",
      wireProtocol: "meta_dispatch",
    })
    try {
      const address = endpoint.address()
      if (!address || typeof address === "string")
        throw new Error("Missing fixture endpoint")
      const origin = `http://127.0.0.1:${address.port}`
      const destination = `${origin}/tenant-b/v1`
      await service.write({
        id: "personal",
        configuration: {
          ...configuration,
          baseURL: `${origin}/tenant-a/v1`,
          enabled: false,
        },
        apiKey: "fixture-stored-key",
      })
      const permissionGate = createPermissionGate()
      const results = await Array.fromAsync(
        executeToolCalls({
          toolPlan,
          permissionGate,
          toolExecutionGate: createToolExecutionGate(),
          workspaceRoot: tmpdir(),
          threadId: "thread_test",
          turnId: "turn_test",
          rolloutId: "rollout_test",
          documentReading: { nativePdf: false, images: false },
          historyOutputBudget: { maxBytes: 8192, maxLines: 100 },
          signal: new AbortController().signal,
          approvalPolicy: "auto_file_tools",
          permissionTimeoutMs: 2000,
          visibleFileObservations: createVisibleFileObservations(),
          rolloutAssets: undefined,
          recordToolStarted: async () => {},
          recordNestedToolResult: async () => {},
          reportOperationalFailure: (cause) => {
            throw cause
          },
          publishPermissionEvent(event) {
            if (event.type !== "permission.requested") return
            expect(event.subject).toContain(destination)
            expect(JSON.stringify(event)).not.toContain("fixture-stored-key")
            expect(
              permissionGate.resolve({
                sessionId: event.sessionId,
                turnId: event.turnId,
                permissionRequestId: event.permissionRequestId,
                behavior: "deny",
              }),
            ).toBe(true)
          },
          calls: [
            {
              type: "tool_call",
              id: "catalog",
              name: "use_tool",
              input: {
                tool_name: "configure_model_sources",
                tool_input: {
                  action: "discover",
                  id: "personal",
                  base_url: destination,
                },
              },
            },
          ],
        }),
      )
      expect(results.map((entry) => entry.result)).toMatchObject([
        { ok: false, code: "permission_deny" },
      ])
      expect(requests).toEqual([])
    } finally {
      await toolPlan.release()
      await registry.dispose()
      endpoint.closeAllConnections()
      await new Promise<void>((resolve) => endpoint.close(() => resolve()))
    }
  })

  it("clears the environment binding when the tool switches to a different credential source", async () => {
    const { service } = await fixture()
    await service.write({
      id: "personal",
      configuration: {
        ...configuration,
        authentication: "environment",
        envKey: "SOURCE_TOKEN",
      },
    })
    const tool = createModelSourceTool(service)
    for (const authentication of ["none", "stored"]) {
      const result = await tool.execute(
        { action: "preview", id: "personal", authentication },
        { workspaceRoot: tmpdir() },
      )
      expect(result).toMatchObject({
        ok: true,
        output: { configuration: { authentication } },
      })
      if (
        !result.ok ||
        typeof result.output !== "object" ||
        !result.output ||
        !("configuration" in result.output)
      )
        throw new Error("Missing preview")
      expect(result.output.configuration).not.toHaveProperty("envKey")
    }
  })

  it("aborts catalog discovery before a model-authored save can persist the source", async () => {
    const { service } = await fixture()
    const started = Promise.withResolvers<AbortSignal>()
    vi.stubGlobal("fetch", (_url: URL, { signal }: RequestInit) => {
      if (!signal)
        throw new Error("Catalog request did not receive the turn signal")
      started.resolve(signal)
      return new Promise<Response>((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        }),
      )
    })
    const controller = new AbortController()
    const tool = createModelSourceTool(service)
    const pending = tool.execute(
      {
        action: "save",
        base_url: "https://catalog.example/v1",
        authentication: "none",
      },
      { workspaceRoot: tmpdir(), signal: controller.signal },
    )
    const signal = await started.promise
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: "AbortError" })
    expect(signal.aborted).toBe(true)
    expect((await service.read()).providers).toEqual([])
  })

  it.each([
    "list",
    "discover",
  ])("cancels %s while its execution or approval is reading source configuration", async (action) => {
    const { service, userConfig } = await fixture()
    const configuration = await userConfig.readConfiguration()
    const reading = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    vi.spyOn(userConfig, "readConfiguration").mockImplementationOnce(
      async () => {
        reading.resolve()
        await release.promise
        return configuration
      },
    )
    const registry = createToolRegistry([createModelSourceTool(service)])
    const toolPlan = registry.finalize({
      enabledTrustedTools: new Set(["configure_model_sources"]),
      customToolMode: "function",
      wireProtocol: "eager",
    })
    const controller = new AbortController()
    const pending = Array.fromAsync(
      executeToolCalls({
        toolPlan,
        calls: [
          {
            type: "tool_call",
            id: "call",
            name: "configure_model_sources",
            input: { action, id: "personal" },
          },
        ],
        signal: controller.signal,
        documentReading: { nativePdf: false, images: false },
        historyOutputBudget: { maxBytes: 1024, maxLines: 10 },
        threadId: "thread",
        turnId: "turn",
        rolloutId: "rollout",
        workspaceRoot: tmpdir(),
        permissionGate: createPermissionGate(),
        toolExecutionGate: createToolExecutionGate(),
        approvalPolicy: "auto_file_tools",
        permissionTimeoutMs: 2000,
        visibleFileObservations: createVisibleFileObservations(),
        rolloutAssets: undefined,
        recordToolStarted: async () => {},
        recordNestedToolResult: async () => {},
        publishPermissionEvent: () => {
          throw new Error("Cancelled preparation requested permission")
        },
        reportOperationalFailure: (cause) => {
          throw cause
        },
      }),
    )
    try {
      await reading.promise
      controller.abort()
      await expect(pending).rejects.toMatchObject({ name: "AbortError" })
    } finally {
      release.resolve()
      await toolPlan.release()
      await registry.dispose()
    }
  })

  it.each([
    false,
    true,
  ])("cancels a refresh of all sources with a concurrent host reload: %s", async (shared) => {
    const { service, userConfig, applied } = await fixture()
    await userConfig.writeValue({
      keyPath: ["model_providers", "personal"],
      value: providerConfigValue({ ...configuration, authentication: "none" }),
    })
    const started = Promise.withResolvers<AbortSignal>()
    const response = Promise.withResolvers<Response>()
    vi.stubGlobal("fetch", (_url: URL, { signal }: RequestInit) => {
      if (!signal) throw new Error("Missing catalog request signal")
      started.resolve(signal)
      signal.addEventListener("abort", () => response.reject(signal.reason), {
        once: true,
      })
      return response.promise
    })
    const controller = new AbortController()
    const reloading = vi.spyOn(service, "reload")
    const host = shared ? service.reload() : undefined
    if (host) await started.promise
    const refresh = createModelSourceTool(service).execute(
      { action: "refresh" },
      { workspaceRoot: tmpdir(), signal: controller.signal },
    )
    const networkSignal = await started.promise
    await expect
      .poll(() =>
        reloading.mock.calls.some(([signal]) => signal === controller.signal),
      )
      .toBe(true)
    controller.abort()
    await expect(refresh).rejects.toMatchObject({ name: "AbortError" })
    if (host) {
      expect(networkSignal.aborted).toBe(false)
      response.resolve(Response.json({ data: [{ id: "coding-model" }] }))
      expect(await host).toHaveProperty("personal")
      expect(applied).toHaveBeenCalledOnce()
    } else {
      await expect.poll(() => networkSignal.aborted).toBe(true)
      expect(applied).not.toHaveBeenCalled()
    }
  })

  it("applies account metadata changes without requiring another catalog request", async () => {
    const fetch = vi
      .fn()
      .mockImplementation(
        async () =>
          new Response(JSON.stringify({ data: [{ id: "account-coder" }] })),
      )
    vi.stubGlobal("fetch", fetch)
    const { service, userConfig } = await fixture()
    const connected = await service.write({
      configuration: { ...configuration, models: [], authentication: "stored" },
      apiKey: "fixture-key",
    })
    const saved = connected.providers[0]
    if (!saved) throw new Error("Missing account")
    fetch.mockImplementation(async () => {
      throw new Error("Network unavailable")
    })
    const updated = await service.write({
      id: saved.id,
      configuration: { ...saved.configuration, name: "Work account" },
    })
    expect(updated.providers[0]?.configuration.name).toBe("Work account")
    expect(
      (await userConfig.readConfiguration()).modelProviders?.[saved.id]?.name,
    ).toBe("Work account")
    expect(
      (await service.readModels(saved.id)).models.map((model) => model.id),
    ).toEqual(["account-coder"])
    await expect(
      service.write({
        id: saved.id,
        configuration: {
          ...saved.configuration,
          baseURL: "https://different.example/v1",
        },
      }),
    ).rejects.toThrow("Network unavailable")
  })

  it("rejects disconnected, missing and non-chat title models without changing persisted state", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          data: [
            { id: "coding-model", kind: "chat" },
            { id: "image-model", kind: "image" },
          ],
        }),
      ),
    )
    const { service, userConfig, configPath, applied, changed, registry } =
      await fixture()
    await service.write({
      id: "personal",
      configuration,
      apiKey: "fixture-key",
    })
    const { version } = await service.readModels("personal")
    const content = await readFile(configPath, "utf8")
    const write = vi.spyOn(userConfig, "writeValue")
    applied.mockClear()
    changed.mockClear()
    for (const [provider, model, message] of [
      ["disconnected", "coding-model", "Provider is not connected."],
      ["personal", "missing", "Model missing is not configured for personal."],
      ["personal", "IMAGE-MODEL", "is not a chat model"],
      ["personal", "  ", "non-empty model ID"],
    ] as const) {
      await expect(
        service.writeTitleModel(provider, model, version),
      ).rejects.toThrow(message)
    }
    expect(write).not.toHaveBeenCalled()
    expect(applied).not.toHaveBeenCalled()
    expect(changed).not.toHaveBeenCalled()
    expect(await readFile(configPath, "utf8")).toBe(content)
    await registry.close()
  })

  it("rejects a failed catalog without persisting the supplied credential or configuration", async () => {
    const endpoint = createServer((_request, response) => {
      response.writeHead(401)
      response.end()
    })
    await new Promise<void>((resolve) =>
      endpoint.listen(0, "127.0.0.1", resolve),
    )
    try {
      const address = endpoint.address()
      if (!address || typeof address === "string")
        throw new Error("Missing address")
      const { service, userConfig, credentialDirectory, registry } =
        await fixture()
      await expect(
        service.write({
          configuration: {
            ...configuration,
            baseURL: `http://127.0.0.1:${address.port}/v1`,
            models: [],
          },
          apiKey: "invalid-key",
        }),
      ).rejects.toThrow("HTTP 401")
      expect(
        (await userConfig.readConfiguration()).modelProviders,
      ).toBeUndefined()
      await expect(readdir(credentialDirectory)).rejects.toMatchObject({
        code: "ENOENT",
      })
      expect(registry.providers).toEqual([])
    } finally {
      endpoint.closeAllConnections()
      await new Promise<void>((resolve) => endpoint.close(() => resolve()))
    }
  })
  it("retains protected credential references for undo after the last connection is removed", async () => {
    const { service, userConfig, configPath, credentialDirectory } =
      await fixture()
    await service.write({ id: "personal", configuration, apiKey: "shared" })
    const provider = (await userConfig.readConfiguration()).modelProviders
      ?.personal
    if (provider === undefined) throw new Error("Missing saved provider")
    await userConfig.writeValue({
      keyPath: ["model_providers", "work"],
      value: providerConfigValue({ ...provider, name: "Work" }),
    })
    await service.reload()
    await service.write({
      id: "personal",
      configuration,
      apiKey: "replacement",
    })
    await service.delete("personal")
    const orphan = join(credentialDirectory, `key_${randomUUID()}`)
    await writeFile(orphan, "abandoned")
    const restarted = createProviderService({
      userConfig: createUserConfigStore({ configPath }),
      credentialDirectory,
      apply() {},
    })
    await restarted.reload()
    await expect(stat(orphan)).rejects.toMatchObject({ code: "ENOENT" })
    expect((await restarted.read()).providers).toMatchObject([
      {
        id: "work",
        configuration: { ...configuration, name: "Work" },
        credential: "stored",
      },
    ])
    expect(await readdir(credentialDirectory)).toHaveLength(2)
    const deleted = await restarted.delete("work")
    if (!deleted.undoId) throw new Error("Missing undo token")
    await restarted.restore(deleted.undoId)
    expect((await restarted.read()).providers[0]?.credential).toBe("stored")
  })

  it("protects a staged credential when another provider service starts before config publication", async () => {
    const { service, userConfig, configPath, credentialDirectory } =
      await fixture()
    const publish = userConfig.writeValue.bind(userConfig)
    const other = createProviderService({
      userConfig: createUserConfigStore({ configPath }),
      credentialDirectory,
      apply() {},
    })
    vi.spyOn(userConfig, "writeValue").mockImplementationOnce(async (input) => {
      await other.reload()
      return publish(input)
    })
    await service.write({ id: "personal", configuration, apiKey: "staged" })
    expect(await service.resolveCredential("personal")).toBe("staged")
  })

  it("keeps a published key if the config write loses its acknowledgement", async () => {
    const { service, userConfig } = await fixture()
    const publish = userConfig.writeValue.bind(userConfig)
    vi.spyOn(userConfig, "writeValue").mockImplementationOnce(async (input) => {
      await publish(input)
      throw new Error("Lost acknowledgement")
    })
    await expect(
      service.write({ id: "personal", configuration, apiKey: "published" }),
    ).rejects.toThrow("Lost acknowledgement")
    expect(await service.resolveCredential("personal")).toBe("published")
  })

  it("persists connections with separately protected credentials and restores them after restart", async () => {
    const fixtureData = await fixture()
    const { service, userConfig, registry, configPath, credentialDirectory } =
      fixtureData
    const response = await service.write({
      id: "personal",
      configuration,
      apiKey: "secret-one",
    })
    expect(response.providers[0]).toMatchObject({
      id: "personal",
      configuration,
      credential: "stored",
    })
    expect(JSON.stringify(await userConfig.readSnapshot())).not.toContain(
      "secret-one",
    )
    expect(await readFile(configPath, "utf8")).not.toContain("secret-one")
    expect(registry.providers).toEqual(["personal"])
    const references = await readdir(credentialDirectory)
    expect(references).toHaveLength(1)
    expect(
      await readFile(join(credentialDirectory, references.at(0) ?? ""), "utf8"),
    ).toBe("secret-one")
    if (process.platform !== "win32")
      expect(
        (await stat(join(credentialDirectory, references.at(0) ?? ""))).mode &
          0o777,
      ).toBe(0o600)
    const restored = createProviderRegistry({})
    const restoredSource = restored.register("test", {})
    const next = createProviderService({
      userConfig: createUserConfigStore({ configPath }),
      credentialDirectory,
      apply: (providers) => {
        void restoredSource.replace(providers)
      },
    })
    await next.reload()
    expect(
      restored
        .models("personal")
        .resolve({ provider: "personal", model: "coding-model" })
        .fileEditingToolType,
    ).toBe("edit_write")
    expect((await next.read()).providers).toEqual(response.providers)
    await next.write({
      id: "personal",
      configuration: { ...configuration, name: "Renamed" },
    })
    expect(
      await readFile(join(credentialDirectory, references.at(0) ?? ""), "utf8"),
    ).toBe("secret-one")
    await next.write({ id: "personal", configuration, apiKey: "secret-two" })
    const rotated = await readdir(credentialDirectory)
    expect(rotated).toHaveLength(2)
    expect(rotated).not.toEqual(references)
    await next.delete("personal")
    expect(restored.providers).toEqual([])
    expect(await readdir(credentialDirectory)).toHaveLength(2)
    expect(
      (await userConfig.readConfiguration()).modelProviders,
    ).toBeUndefined()
  })

  it("lists missing credentials without admitting the connection", async () => {
    const { service, registry } = await fixture()
    const result = await service.write({ id: "personal", configuration })
    expect(result.providers[0]?.credential).toBe("missing")
    expect(registry.providers).toEqual([])
  })

  it("validates connection changes before modifying durable state", async () => {
    const { service, configPath, credentialDirectory } = await fixture()
    await service.write({ id: "personal", configuration, apiKey: "secret" })
    const previous = await readFile(configPath, "utf8")
    const keys = await readdir(credentialDirectory)
    for (const invalid of [
      { ...configuration, baseURL: "file:///tmp/model" },
      { ...configuration, models: [] },
      { ...configuration, baseURL: "https://user:secret@example.com" },
      { ...configuration, models: [{ id: "model", defaultEffort: "high" }] },
    ]) {
      await expect(
        service.write({
          id: "personal",
          configuration: invalid,
          apiKey: "replace",
        }),
      ).rejects.toThrow()
      expect(await readFile(configPath, "utf8")).toBe(previous)
      expect(await readdir(credentialDirectory)).toEqual(keys)
    }
    expect(() =>
      requireProviderConfiguration({
        ...configuration,
        models: [{ id: "model", efforts: [] }],
      }),
    ).not.toThrow()
    expect(() =>
      requireProviderConfiguration({
        ...configuration,
        models: [{ id: "model", instructionProfileId: "unknown" }],
      }),
    ).toThrow(ConfigurationError)
  })

  it("uses the configured endpoint and key for a real stream and an unsaved connection test", async () => {
    const seen: {
      authorization: string | undefined
      path: string | undefined
      body: string
    }[] = []
    const server = createServer(async (request, response) => {
      let body = ""
      for await (const chunk of request) body += chunk
      seen.push({
        authorization: request.headers.authorization,
        path: request.url,
        body,
      })
      response.writeHead(200, { "content-type": "text/event-stream" })
      response.end(
        'data: {"id":"completion","choices":[{"index":0,"delta":{"content":"OK"},"finish_reason":null}]}\n\ndata: {"id":"completion","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      )
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    try {
      const address = server.address()
      if (typeof address !== "object" || address === null)
        throw new Error("Missing server address")
      const connection = {
        ...configuration,
        baseURL: `http://127.0.0.1:${address.port}/v1`,
      }
      const { service, registry, userConfig } = await fixture()
      await expect(
        service.test({
          id: "test",
          configuration: connection,
          apiKey: "unsaved",
        }),
      ).resolves.toEqual({ ok: true })
      expect(
        (await userConfig.readConfiguration()).modelProviders,
      ).toBeUndefined()
      await service.write({
        id: "personal",
        configuration: connection,
        apiKey: "saved",
      })
      const modelRequest: ModelRequest = {
        target: {
          provider: "personal",
          model: "coding-model",
          instructionProfileId: "default",
        },
        system: [],
        messages: [
          { role: "user", content: [{ type: "text", text: "Hello" }] },
        ],
        tools: [],
        toolWireProtocol: "eager",
      }
      const events = []
      for await (const event of registry.stream(modelRequest))
        events.push(event)
      expect(events.at(-1)).toMatchObject({ type: "response" })
      expect(
        seen.map(({ authorization, path }) => ({ authorization, path })),
      ).toEqual([
        { authorization: "Bearer unsaved", path: "/v1/chat/completions" },
        { authorization: "Bearer saved", path: "/v1/models" },
        { authorization: "Bearer saved", path: "/v1/chat/completions" },
      ])
      expect(JSON.parse(seen.at(-1)?.body ?? "")).toMatchObject({
        model: "coding-model",
        stream: true,
      })
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      )
    }
  })
})

it.each([
  "openai",
  "anthropic",
  "kimi-code",
  "xai",
])("keeps %s accounts explicit and binds exactly one credential source", async (serviceId) => {
  const preset = providerPresets.find((entry) => entry.id === serviceId)
  if (!preset?.envKey) throw new Error("Missing service definition")
  vi.stubEnv(preset.envKey, "environment-key")
  const seen: string[] = []
  vi.stubGlobal("fetch", async (_url: unknown, init?: RequestInit) => {
    const headers = new Headers(init?.headers)
    seen.push(
      headers.get("x-api-key") ??
        headers.get("Authorization")?.replace("Bearer ", "") ??
        "",
    )
    return Response.json({ data: [{ id: "future-model" }] })
  })
  const { service, registry, userConfig, credentialDirectory } = await fixture()
  await service.reload()
  expect((await service.read()).providers).toEqual([])
  const configuration = {
    name: "Personal",
    service: serviceId,
    preset: preset.id,
    authentication: "environment" as const,
    envKey: preset.envKey,
    baseURL: preset.baseURL,
    wireApi: preset.wireApi,
    models: [],
  }
  await service.write({ id: "personal", configuration })
  expect(await service.resolveCredential("personal")).toBe("environment-key")
  const stored = { ...configuration, authentication: "stored" as const }
  await service.write({
    id: "personal",
    configuration: stored,
    apiKey: "saved-key",
  })
  expect(
    (await service.read()).providers.map((entry) => [
      entry.id,
      entry.credential,
    ]),
  ).toEqual([["personal", "stored"]])
  expect(seen).toEqual(["environment-key", "saved-key"])
  const reference = (await userConfig.readConfiguration()).modelProviders
    ?.personal?.credentialRef
  if (!reference) throw new Error("Missing stored credential")
  await rm(join(credentialDirectory, reference))
  expect(await service.resolveCredential("personal")).toBeUndefined()
  await service.reload()
  expect(registry.providers).toEqual([])
  await service.write({
    id: "team",
    configuration: { ...stored, name: "Team" },
    apiKey: "saved-key",
  })
  expect((await service.read()).providers.map((entry) => entry.id)).toEqual([
    "personal",
    "team",
  ])
  await service.delete("personal")
  expect(registry.providers).toEqual(["team"])
  await service.delete("team")
  await service.reload()
  expect((await service.read()).providers).toEqual([])
  await registry.close()
})

it("retains generation metadata on disk but excludes it from chat models after reload and visibility overrides", async () => {
  vi.stubEnv("XAI_API_KEY", "environment-key")
  vi.stubGlobal("fetch", async () =>
    Response.json({
      data: [
        {
          id: "grok-future",
          input_modalities: ["text", "image"],
          architecture: { output_modalities: ["text"] },
        },
        { id: "grok-imagine-image" },
        { id: "grok-imagine-video" },
      ],
    }),
  )
  const { service, registry, userConfig, credentialDirectory } = await fixture()
  await service.write({
    id: "grok",
    configuration: {
      name: "Grok account",
      service: "xai",
      preset: "xai",
      authentication: "environment",
      envKey: "XAI_API_KEY",
      baseURL: "https://api.x.ai/v1",
      wireApi: "openai_responses",
      models: [],
    },
  })
  await service.reload()
  const catalog = (await service.read()).providers[0]?.catalog
  expect(catalog?.models.map((m) => [m.id, m.kind])).toEqual([
    ["grok-future", "chat"],
    ["grok-imagine-image", "image"],
    ["grok-imagine-video", "video"],
  ])
  const connection = (await service.read()).providers[0]
  if (!connection) throw new Error("Missing default Grok connection")
  await service.write({
    id: "grok",
    configuration: {
      ...connection.configuration,
      models: [{ id: "grok-imagine-image", visible: true }],
    },
  })
  expect(
    (await registry.models("grok").listModels({ includeHidden: true })).map(
      (m) => m.model,
    ),
  ).toEqual(["grok-future"])
  const read = await service.readModels("grok")
  await expect(
    service.writeModels(
      "grok",
      { "GROK-IMAGINE-VIDEO": { visible: true } },
      read.version,
    ),
  ).rejects.toThrow("not a chat model")
  expect(() =>
    registry
      .models("grok")
      .validate({ provider: "grok", model: "grok-imagine-image" }),
  ).toThrow("not a chat model")
  const restarted = createProviderService({
    userConfig,
    credentialDirectory,
    apply() {},
  })
  const restored = await restarted.reload()
  expect(
    (await restored.grok?.models.listModels())?.map((m) => m.model),
  ).toEqual(["grok-future"])
  expect((await restarted.read()).providers[0]?.catalog?.models).toEqual(
    catalog?.models,
  )
  await registry.close()
})
