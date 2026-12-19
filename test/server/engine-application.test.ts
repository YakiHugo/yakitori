import { pngImageBytes } from "../fixtures/images.ts"
import { createHash } from "node:crypto"
import { inputFixture } from "../fixtures/user-input.ts"
import { DatabaseSync } from "node:sqlite"
import { createRequestGate } from "../../src/server/request-gate.ts"
import { spawnServerProcess } from "../../src/desktop/server-process.ts"
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { create as createTar } from "tar"
import { join, resolve } from "node:path"
import { afterEach, expect, it, vi } from "vitest"
import { WebSocket } from "ws"
import {
  createYakitoriApplication,
  type YakitoriApplication,
} from "../../src/server/application.ts"
import { createAppRpcClient } from "../../src/gui/lib/rpc-client.ts"
import type { SidebarChangedNotification } from "../../src/protocol/rpc-methods.ts"
import type {
  EngineRpcParams,
  EngineRpcResponses,
  EngineSessionSnapshot,
} from "../../src/protocol/engine.ts"
import type {
  WorkbenchListResponse,
  WorkbenchSearchResponse,
} from "../../src/protocol/workbench.ts"
import {
  createUserShellEnv,
  type UserShellEnv,
} from "../../src/runtime/user-shell-env.ts"
import { projectEngineSession } from "../../src/shared/acp-execution-view.ts"
import { readAcpEngineConfiguration } from "../../src/server/engine-configuration.ts"
import { openExternalParentHistory } from "../../src/server/external-side-context.ts"
import { handleServerControlRequest } from "../../src/server/server-process.ts"
import { pdfFixture } from "../runtime/tools/pdf-fixture.ts"
import type { InputContent } from "../../src/protocol/user-input.ts"

let app: YakitoriApplication | undefined
let root: string | undefined
let stopServer: (() => Promise<void>) | undefined
let socket: WebSocket | undefined

afterEach(async () => {
  socket?.terminate()
  await stopServer?.()
  await app?.close()
  if (root) await rm(root, { recursive: true, force: true })
  socket = undefined
  stopServer = undefined
  app = undefined
  root = undefined
  vi.unstubAllEnvs()
})

async function start(
  configured = true,
  sidecar = false,
  userShellEnv?: UserShellEnv,
  fixtureMode = "resume",
  fixtureScript = "agent.mjs",
  fixtureEnv?: Record<string, string>,
  agyFixture = false,
) {
  root ??= await realpath(await mkdtemp(join(tmpdir(), "yakitori-engine-rpc-")))
  const command = agyFixture ? join(root, "agy") : process.execPath
  if (agyFixture) await symlink(process.execPath, command)
  vi.stubEnv("CODEX_HOME", join(root, "no-codex"))
  const acpEngines = configured
    ? [
        {
          id: "fixture",
          label: "Fixture ACP",
          command,
          args: [
            resolve("test/fixtures/acp", fixtureScript),
            fixtureMode,
            ...(agyFixture ? ["acp"] : []),
          ],
          env: { ACP_HISTORY_CWD: root, ...fixtureEnv },
        },
      ]
    : []
  const requestGate = createRequestGate()
  let url: string
  if (sidecar) {
    const server = await spawnServerProcess({
      command: process.execPath,
      args: [resolve("src/server/desktop-entry.ts")],
      cwd: root,
      env: {
        ...process.env,
        PORT: "0",
        YAKITORI_PROVIDER: "faux",
        YAKITORI_HOME: root,
        YAKITORI_WORKSPACE: root,
        YAKITORI_ACP_ENGINES: JSON.stringify(acpEngines),
        CODEX_HOME: join(root, "no-codex"),
        GROK_CREDENTIALS: join(root, "no-grok"),
      },
      onStderr: () => {},
    })
    stopServer = () => server.stop()
    url = server.url
  } else {
    app = await createYakitoriApplication({
      rootDir: root,
      workspace: root,
      provider: "faux",
      userConfigPath: join(root, "config.toml"),
      ...(userShellEnv ? { userShellEnv } : {}),
      acpEngines,
    })
    const server = app.createHttpServer({ requestGate })
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
    stopServer = () =>
      new Promise<void>((done, reject) =>
        server.close((error) => (error ? reject(error) : done())),
      )
    const address = server.address()
    if (!address || typeof address === "string")
      throw new Error("Expected TCP address")
    url = `http://127.0.0.1:${address.port}`
  }
  socket = new WebSocket(`${url.replace(/^http/, "ws")}/rpc`)
  await new Promise<void>((done, reject) => {
    socket?.once("open", done)
    socket?.once("error", reject)
  })
  const ws = socket
  let id = 0
  const notifications: unknown[] = []
  const completions: unknown[] = []
  const events: import("../../src/protocol/engine.ts").EngineSessionChange[] =
    []
  const summaries: import("../../src/protocol/engine.ts").EngineSessionSummary[] =
    []
  ws.on("message", (data) => {
    const frame = JSON.parse(data.toString())
    if (frame.method === "engineSession/summaryChanged")
      summaries.push(frame.params.session)
    if (frame.method === "engineSession/event") events.push(frame.params)
    if (frame.method === "session/completed") completions.push(frame.params)
    if (frame.method === "engineSession/changed")
      notifications.push(frame.params)
  })
  async function callRaw(method: string, params: unknown): Promise<unknown> {
    const requestId = ++id
    return new Promise((done, reject) => {
      const receive = (data: WebSocket.RawData) => {
        const frame = JSON.parse(data.toString()) as {
          id?: number
          result?: unknown
          error?: { message: string }
        }
        if (frame.id !== requestId) return
        ws.off("message", receive)
        if (frame.error) reject(new Error(frame.error.message))
        else done(frame.result)
      }
      ws.on("message", receive)
      ws.send(JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params }))
    })
  }
  await callRaw("initialize", {
    clientInfo: { name: "engine-test", version: "1" },
  })
  return {
    apiBase: url,
    application: app,
    requestGate,
    configPath: join(root, "config.toml"),
    callRaw,
    notifications,
    events,
    summaries,
    completions,
    call: <M extends keyof EngineRpcParams>(
      method: M,
      params: EngineRpcParams[M],
    ) => callRaw(method, params) as Promise<EngineRpcResponses[M]>,
  }
}

it("refreshes and persists a catalog, and allows the same create receipt after explicit config rejection", async () => {
  const rpc = await start(true, false, undefined, "config")
  const { catalog } = await rpc.call("engine/refreshCatalog", {
    engineId: "fixture",
  })
  expect(catalog).toMatchObject({
    status: "ready",
    commands: [{ name: "/status" }],
    controls: [{ id: "thought_level", value: "fast" }],
  })
  const create = { engineId: "fixture", requestId: "draft-receipt" }
  await expect(
    rpc.call("engineSession/create", {
      ...create,
      config: [{ configId: "thought_level", value: "removed", explicit: true }],
    }),
  ).rejects.toThrow("no longer available")
  expect(await rpc.call("engineSession/list", {})).toEqual({ sessions: [] })
  const created = await rpc.call("engineSession/create", {
    ...create,
    config: [{ configId: "thought_level", value: "removed" }],
  })
  expect(projectEngineSession(created).chrome.controls[0]?.value).toBe("fast")
  const side = {
    parentSessionId: created.session.id,
    requestId: "side-receipt",
  }
  await expect(
    rpc.call("engineSession/createSideChat", {
      ...side,
      config: [{ configId: "thought_level", value: "removed", explicit: true }],
    }),
  ).rejects.toThrow("no longer available")
  const child = await rpc.call("engineSession/createSideChat", {
    ...side,
    config: [{ configId: "thought_level", value: "deep", explicit: true }],
  })
  expect(projectEngineSession(child).chrome.controls[0]?.value).toBe("deep")
  socket?.terminate()
  await stopServer?.()
  await app?.close()
  const restarted = await start(true, false, undefined, "config")
  expect(
    (await restarted.call("engine/list", {})).engines.find(
      ({ id }) => id === "fixture",
    )?.catalog,
  ).toMatchObject({
    status: "ready",
    controls: [{ id: "thought_level", value: "deep" }],
  })
})

it("retains Antigravity's discovered model settings when a new session reports config asynchronously", async () => {
  const rpc = await start(
    true,
    false,
    undefined,
    "catalog",
    "catalog-session.mjs",
    undefined,
    true,
  )
  const { catalog } = await rpc.call("engine/refreshCatalog", {
    engineId: "fixture",
    force: true,
  })
  const expected = {
    fast: [{ id: "thought_level", value: "low" }],
    slow: [{ id: "thought_level", value: "high" }],
  }
  expect(catalog?.modelOptions).toMatchObject(expected)
  const { session } = await rpc.call("engineSession/create", {
    engineId: "fixture",
  })
  await vi.waitFor(async () => {
    const snapshot = await rpc.call("engineSession/read", {
      sessionId: session.id,
    })
    expect(projectEngineSession(snapshot).chrome.controls).toMatchObject([
      { id: "model", value: "fast" },
      { id: "thought_level", value: "low" },
    ])
  })
  const { engines } = await rpc.call("engine/list", {})
  expect(
    engines.find(({ id }) => id === "fixture")?.catalog?.modelOptions,
  ).toMatchObject(expected)
})

it("preserves Antigravity's cached catalog and allows retrying the same create receipt when models are not ready yet", async () => {
  const markerDir = await mkdtemp(join(tmpdir(), "yakitori-agy-unready-"))
  const marker = join(markerDir, "mode-only")
  try {
    const rpc = await start(
      true,
      false,
      undefined,
      "catalog",
      "catalog-session.mjs",
      { ACP_CATALOG_MODE_ONLY_FILE: marker },
      true,
    )
    const { catalog } = await rpc.call("engine/refreshCatalog", {
      engineId: "fixture",
      force: true,
    })
    expect(catalog?.controls.some((control) => control.id === "model")).toBe(
      true,
    )
    await writeFile(marker, "1")
    await expect(
      rpc.call("engine/refreshCatalog", { engineId: "fixture", force: true }),
    ).rejects.toThrow("initializing its model list")
    const create = { engineId: "fixture", requestId: "unready-receipt" }
    await expect(rpc.call("engineSession/create", create)).rejects.toThrow(
      "initializing its model list",
    )
    expect(await rpc.call("engineSession/list", {})).toEqual({ sessions: [] })
    expect(
      (await rpc.call("engine/list", {})).engines
        .find(({ id }) => id === "fixture")
        ?.catalog?.controls.some((control) => control.id === "model"),
    ).toBe(true)

    await rm(marker)
    const created = await rpc.call("engineSession/create", create)
    expect(
      projectEngineSession(created).chrome.controls.some(
        (control) => control.id === "model",
      ),
    ).toBe(true)
  } finally {
    await rm(markerDir, { recursive: true, force: true })
  }
})

it("only admits a first input to its own empty creation and allows replay without steering", async () => {
  const rpc = await start(true, false, undefined, "steering")
  const { session } = await rpc.call("engineSession/create", {
    engineId: "fixture",
    requestId: "create-a",
  })
  const first = {
    sessionId: session.id,
    creationRequestId: "create-a",
    requestId: "first",
    text: "hold for steer",
  }
  expect(
    await rpc.call("engineSession/send", {
      ...first,
      creationRequestId: "create-b",
    }),
  ).toMatchObject({ status: "rejected" })
  const accepted = await rpc.call("engineSession/send", first)
  expect(accepted.status).toBe("accepted")
  expect(await rpc.call("engineSession/send", first)).toMatchObject({
    status: "accepted",
    replayed: true,
  })
  expect(
    await rpc.call("engineSession/send", {
      ...first,
      requestId: "other",
      text: "second draft",
    }),
  ).toMatchObject({ status: "rejected" })
  const read = await rpc.call("engineSession/read", { sessionId: session.id })
  expect(read.requests.map(({ input }) => input.text)).toEqual([first.text])
})

it.each([
  "steering",
  "agy-1.5.0",
])("keeps the turn active while a steered prompt is still awaiting permission (%s)", async (mode) => {
  const rpc = await start(true, false, undefined, mode)
  const { session } = await rpc.call("engineSession/create", {
    engineId: "fixture",
  })
  const sessionId = session.id
  const original = await rpc.call("engineSession/send", {
    sessionId,
    requestId: "original",
    text: "hold for steer",
  })
  if (original.status !== "accepted")
    throw new Error("Original prompt was not accepted.")
  expect(
    await rpc.call("engineSession/send", {
      sessionId,
      requestId: "steered",
      text: "steer with permission",
    }),
  ).toMatchObject({
    status: "accepted",
    steered: true,
    turnId: original.turnId,
  })
  let requestId: string | undefined
  await vi.waitFor(async () => {
    const snapshot = await rpc.call("engineSession/read", { sessionId })
    const view = projectEngineSession(snapshot)
    requestId = view.permissions[0]?.requestId
    expect(requestId).toBeDefined()
    expect(view.activeTurnId).toBe(original.turnId)
    expect(rpc.application?.desktopActivity().tasks).toMatchObject([
      { sessionId, external: true, waiting: true },
    ])
    expect(
      view.executionView.entries.flatMap((entry) =>
        entry.kind === "user_input" ? [entry.text] : [],
      ),
    ).toEqual(["hold for steer", "steer with permission"])
  })
  if (!requestId) throw new Error("Missing steering permission.")
  expect(
    await rpc.call("engineSession/respondPermission", {
      sessionId,
      requestId,
      turnId: original.turnId,
      optionId: "opaque:allow/once",
    }),
  ).toBe(true)
  await vi.waitFor(async () => {
    const { events } = await rpc.call("engineSession/read", { sessionId })
    expect(
      events
        .filter(({ event }) => event.type === "turn.status")
        .map(({ event }) => event),
    ).toEqual(
      ["accepted", "running", "completed"].map((status) =>
        expect.objectContaining({
          type: "turn.status",
          turnId: original.turnId,
          status,
        }),
      ),
    )
  })
})

it("edits and reorders durable follow-ups, automatically dispatching after successful turns", async () => {
  const rpc = await start()
  const { session } = await rpc.call("engineSession/create", {
    engineId: "fixture",
  })
  const sessionId = session.id
  const active = await rpc.call("engineSession/send", {
    sessionId,
    requestId: "original",
    text: "permission",
  })
  if (active.status !== "accepted")
    throw new Error("Original prompt was not accepted.")
  const firstInput = { sessionId, requestId: "first", text: "first queued" }
  const first = await rpc.call("engineSession/send", firstInput)
  const second = await rpc.call("engineSession/send", {
    sessionId,
    requestId: "second",
    text: "second queued",
    mode: "queue",
  })
  if (first.status !== "queued" || second.status !== "queued")
    throw new Error("Expected both follow-ups to be queued.")
  expect(await rpc.call("engineSession/send", firstInput)).toEqual(first)
  expect(
    await rpc.call("engineSession/queue", {
      sessionId,
      action: "update",
      queueId: second.queueId,
      text: "edited",
    }),
  ).toBe(true)
  expect(
    await rpc.call("engineSession/queue", {
      sessionId,
      action: "reorder",
      queueIds: [second.queueId, first.queueId],
    }),
  ).toBe(true)
  let permission: string | undefined
  await vi.waitFor(async () => {
    const snapshot = await rpc.call("engineSession/read", { sessionId })
    expect(snapshot.queue?.items.map(({ text }) => text)).toEqual([
      "edited",
      "first queued",
    ])
    permission = projectEngineSession(snapshot).permissions[0]?.requestId
    expect(permission).toBeDefined()
  })
  if (!permission) throw new Error("Missing permission.")
  expect(
    await rpc.call("engineSession/respondPermission", {
      sessionId,
      requestId: permission,
      optionId: "opaque:allow/once",
    }),
  ).toBe(true)
  await vi.waitFor(async () => {
    const snapshot = await rpc.call("engineSession/read", { sessionId })
    expect(
      snapshot.events.flatMap(({ event }) =>
        event.type === "input.submitted" ? [event.text] : [],
      ),
    ).toEqual(["permission", "edited", "first queued"])
    expect(
      snapshot.requests.find(({ requestId }) => requestId === "second")?.input
        .text,
    ).toBe("edited")
    expect(snapshot.queue?.items ?? []).toEqual([])
    expect(snapshot.requests.map(({ status }) => status)).toEqual([
      "terminal",
      "terminal",
      "terminal",
    ])
  })
})

it("defers a queued prompt when background permission arrives during attachment preparation", async () => {
  root = await realpath(
    await mkdtemp(join(tmpdir(), "yakitori-queue-approval-")),
  )
  const trigger = join(root, "request-background-permission")
  const rpc = await start(true, false, undefined, "config", "agent.mjs", {
    ACP_BACKGROUND_PERMISSION_TRIGGER: trigger,
  })
  if (!app) throw new Error("Missing application")
  const { rolloutAssets } = app
  const { session } = await rpc.call("engineSession/create", {
    engineId: "fixture",
  })
  const sessionId = session.id
  const readSession = () => rpc.call("engineSession/read", { sessionId })
  const active = await rpc.call("engineSession/send", {
    sessionId,
    requestId: "active",
    text: "permission",
  })
  if (active.status !== "accepted") throw new Error("Expected active turn.")
  const [image] = await rolloutAssets.importAttachmentBytes(
    sessionId,
    "draft",
    [{ name: "queued.png", data: pngImageBytes() }],
  )
  if (!image) throw new Error("Missing queued attachment")
  const queued = await rpc.call("engineSession/send", {
    sessionId,
    requestId: "image",
    text: "Check the image",
    content: inputFixture([
      { type: "text", text: "Check the image" },
      { type: "image", ...image },
    ]),
  })
  if (queued.status !== "queued") throw new Error("Expected a queued input.")
  const foreground = await vi.waitFor(async () => {
    const permission = projectEngineSession(await readSession()).permissions[0]
    if (!permission) throw new Error("Waiting for foreground permission")
    return permission
  })
  const reading = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const read = rolloutAssets.read.bind(rolloutAssets)
  const held = vi
    .spyOn(rolloutAssets, "read")
    .mockImplementationOnce(async (file) => {
      reading.resolve()
      await resume.promise
      return read(file)
    })
  try {
    await rpc.call("engineSession/respondPermission", {
      sessionId,
      requestId: foreground.requestId,
      optionId: "opaque:allow/once",
    })
    await reading.promise
    await writeFile(trigger, "request")
    const background = await vi.waitFor(async () => {
      const permission = projectEngineSession(
        await readSession(),
      ).permissions.find(
        ({ description }) => description === "Approve scheduled tool",
      )
      if (!permission) throw new Error("Waiting for background permission")
      expect(permission.turnId).not.toBe(active.turnId)
      return permission
    })
    resume.resolve()
    await vi.waitFor(async () => {
      const snapshot = await readSession()
      expect(snapshot.queue).toEqual({
        paused: false,
        items: [expect.objectContaining({ id: queued.queueId })],
      })
      expect(
        snapshot.requests.find(({ requestId }) => requestId === "image")
          ?.status,
      ).toBe("queued")
    })
    expect(
      await rpc.call("engineSession/respondPermission", {
        sessionId,
        requestId: background.requestId,
        optionId: "allow-late",
      }),
    ).toBe(true)
    await vi.waitFor(async () => {
      const snapshot = await readSession()
      expect(snapshot.queue?.items ?? []).toEqual([])
      expect(
        snapshot.events.flatMap(({ event }) =>
          event.type === "input.submitted" ? [event.requestId] : [],
        ),
      ).toEqual(["active", "image"])
      const receipt = snapshot.requests.find(
        ({ requestId }) => requestId === "image",
      )
      expect(receipt?.status).toBe("terminal")
      const submitted = snapshot.events.find(
        ({ event }) =>
          event.type === "input.submitted" && event.requestId === "image",
      )?.event
      if (submitted?.type !== "input.submitted" || !submitted.content)
        throw new Error("Missing submitted attachment")
      expect(receipt?.input.content?.attachments).toEqual(
        submitted.content.attachments,
      )
    })
  } finally {
    resume.resolve()
    held.mockRestore()
  }
})

it("keeps a queued input and its reason when automatic dispatch is explicitly rejected", async () => {
  const rpc = await start()
  const {
    session: { id: sessionId },
  } = await rpc.call("engineSession/create", { engineId: "fixture" })
  await rpc.call("engineSession/send", {
    sessionId,
    requestId: "active",
    text: "permission",
  })
  const followup = await rpc.call("engineSession/send", {
    sessionId,
    requestId: "follow-up",
    text: "Inspect this",
    content: {
      kind: "input",
      text: "Inspect this",
      elements: [],
      attachments: [],
      references: [
        {
          id: "excerpt",
          text: "Context",
          source: { kind: "file", path: "notes.txt", label: "Notes" },
        },
      ],
    },
  })
  if (followup.status !== "queued")
    throw new Error("Expected a queued follow-up.")
  const permission = await vi.waitFor(async () => {
    const { permissions } = projectEngineSession(
      await rpc.call("engineSession/read", { sessionId }),
    )
    if (!permissions[0]) throw new Error("Waiting for permission.")
    return permissions[0]
  })
  await rpc.call("engineSession/respondPermission", {
    sessionId,
    requestId: permission.requestId,
    optionId: "opaque:allow/once",
  })
  await vi.waitFor(async () => {
    const snapshot = await rpc.call("engineSession/read", { sessionId })
    expect(snapshot.queue).toMatchObject({
      paused: true,
      failure: {
        queueId: followup.queueId,
        reason: "This engine does not accept embedded context.",
      },
      items: [{ id: followup.queueId, text: "Inspect this" }],
    })
    expect(snapshot.requests).toContainEqual(
      expect.objectContaining({ requestId: "follow-up", status: "queued" }),
    )
  })
  expect(
    await rpc.call("engineSession/queue", {
      sessionId,
      action: "update",
      queueId: followup.queueId,
      text: "Inspect this without an excerpt",
    }),
  ).toBe(true)
  expect(
    await rpc.call("engineSession/queue", {
      sessionId,
      action: "start",
      queueId: followup.queueId,
    }),
  ).toBe(true)
  expect(
    (await rpc.call("engineSession/read", { sessionId })).events.map(
      ({ event }) => event,
    ),
  ).toContainEqual(
    expect.objectContaining({
      type: "input.submitted",
      text: "Inspect this without an excerpt",
    }),
  )
  const { changes } = await rpc.call("engineSession/changes", {
    sessionId,
    afterSeq: 0,
  })
  const deltas = changes.flatMap(({ queueDelta }) => queueDelta ?? [])
  const { queueId } = followup
  expect(deltas).toMatchObject([
    { op: "upsert", index: 0, paused: false },
    { op: "remove", queueId, paused: false },
    {
      op: "upsert",
      item: { id: queueId, text: "Inspect this" },
      index: 0,
      paused: true,
      failure: {
        queueId,
        reason: "This engine does not accept embedded context.",
      },
    },
    {
      op: "upsert",
      item: { id: queueId, text: "Inspect this without an excerpt" },
      index: 0,
      paused: true,
    },
    { op: "remove", queueId, paused: false },
  ])
  expect(deltas[3]?.failure).toBeUndefined()
  expect(
    changes
      .flatMap(({ receipts }) => receipts ?? [])
      .filter(
        (receipt) =>
          receipt.requestId === "follow-up" && receipt.status === "pending",
      )
      .map(({ input }) => input.text),
  ).toEqual(["Inspect this", "Inspect this without an excerpt"])
})

it("keeps queued input paused after cancellation and restart until explicitly sent", async () => {
  let rpc = await start()
  const { session } = await rpc.call("engineSession/create", {
    engineId: "fixture",
  })
  const sessionId = session.id
  const active = await rpc.call("engineSession/send", {
    sessionId,
    requestId: "active",
    text: "cancel",
  })
  if (active.status !== "accepted")
    throw new Error("Original prompt was not accepted.")
  const followup = await rpc.call("engineSession/send", {
    sessionId,
    requestId: "followup",
    text: "kept",
  })
  if (followup.status !== "queued")
    throw new Error("Expected a queued follow-up.")
  await rpc.call("engineSession/cancel", { sessionId, turnId: active.turnId })
  await vi.waitFor(async () => {
    expect(
      (await rpc.call("engineSession/read", { sessionId })).queue,
    ).toMatchObject({ paused: true, items: [{ id: followup.queueId }] })
  })
  socket?.terminate()
  await stopServer?.()
  await app?.close()
  rpc = await start()
  expect(
    (await rpc.call("engineSession/read", { sessionId })).queue,
  ).toMatchObject({ paused: true, items: [{ id: followup.queueId }] })
  expect(
    await rpc.call("engineSession/queue", {
      sessionId,
      action: "start",
      queueId: followup.queueId,
    }),
  ).toBe(true)
  await vi.waitFor(async () => {
    const snapshot = await rpc.call("engineSession/read", { sessionId })
    expect(
      snapshot.events.flatMap(({ event }) =>
        event.type === "input.submitted" ? [event.text] : [],
      ),
    ).toEqual(["cancel", "kept"])
    expect(snapshot.queue?.items ?? []).toEqual([])
  })
})

it.each([
  ["fail after permission", "failed"],
  ["disconnect after permission", "disconnected"],
])("pauses the queue after %s", async (text, outcome) => {
  const rpc = await start()
  const {
    session: { id: sessionId },
  } = await rpc.call("engineSession/create", { engineId: "fixture" })
  const original = await rpc.call("engineSession/send", {
    sessionId,
    requestId: "original",
    text,
  })
  if (original.status !== "accepted")
    throw new Error("Expected the first prompt to start.")
  const queued = await rpc.call("engineSession/send", {
    sessionId,
    requestId: "followup",
    text: "Keep this queued.",
  })
  if (queued.status !== "queued")
    throw new Error("Expected a queued follow-up.")
  const requestId = await vi.waitFor(async () => {
    const snapshot = await rpc.call("engineSession/read", { sessionId })
    const permission = projectEngineSession(snapshot).permissions[0]
    if (!permission) throw new Error("Waiting for permission.")
    return permission.requestId
  })
  expect(
    await rpc.call("engineSession/respondPermission", {
      sessionId,
      requestId,
      optionId: "opaque:allow/once",
    }),
  ).toBe(true)
  await vi.waitFor(async () => {
    const snapshot = await rpc.call("engineSession/read", { sessionId })
    expect(snapshot.events.map(({ event }) => event)).toContainEqual(
      expect.objectContaining({
        type: "turn.status",
        turnId: original.turnId,
        status: outcome,
      }),
    )
    expect(snapshot.queue).toMatchObject({
      paused: true,
      items: [{ id: queued.queueId }],
    })
  })
  expect(
    await rpc.call("engineSession/queue", {
      sessionId,
      action: "cancel",
      queueId: queued.queueId,
    }),
  ).toBe(true)
  expect(
    await rpc.call("engineSession/send", {
      sessionId,
      requestId: "followup",
      text: "Keep this queued.",
    }),
  ).toMatchObject({ status: "rejected", reason: "queue_cancelled" })
})

it.skipIf(process.platform === "win32")(
  "reads Antigravity history from cache and gathers remote pages in one explicit process",
  async () => {
    root = await realpath(
      await mkdtemp(join(tmpdir(), "yakitori-history-refresh-")),
    )
    const trace = join(root, "history-trace.jsonl")
    const rpc = await start(
      true,
      false,
      undefined,
      "history",
      "catalog-session.mjs",
      { ACP_CATALOG_TRACE: trace },
      true,
    )
    const query = { engineId: "fixture" }
    expect(await rpc.call("engineHistory/list", query)).toMatchObject({
      needsRefresh: true,
      sessions: [],
    })
    await expect(readFile(trace)).rejects.toMatchObject({ code: "ENOENT" })
    const page = await rpc.call("engineHistory/list", {
      ...query,
      refresh: true,
    })
    expect(page.sessions.map(({ title }) => title)).toEqual(["Recent", "Older"])
    expect(page.nextCursor).toBeUndefined()
    const calls = await readFile(trace, "utf8")
    expect(
      calls
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)[0]),
    ).toEqual(["initialize", "session/list", "session/list"])
    expect(await rpc.call("engineHistory/list", query)).toEqual(page)
    expect(await readFile(trace, "utf8")).toBe(calls)
  },
)

it("defers archiving until the running external turn settles and retains queued follow-ups", async () => {
  const rpc = await start()
  const {
    session: { id: sessionId },
  } = await rpc.call("engineSession/create", { engineId: "fixture" })
  const sent = await rpc.call("engineSession/send", {
    sessionId,
    requestId: "active",
    text: "cancel",
  })
  if (sent.status !== "accepted") throw new Error("Expected active turn.")
  expect(
    await rpc.call("engineSession/send", {
      sessionId,
      requestId: "later",
      text: "Follow-up",
    }),
  ).toMatchObject({ status: "queued" })
  const sidebar = (await rpc.callRaw("sidebar/update", {
    type: "session",
    sessionId,
    archived: true,
  })) as { entries: Record<string, { archived?: boolean }> }
  expect(sidebar.entries[sessionId]?.archived).toBeUndefined()
  expect(
    (await rpc.call("engineSession/read", { sessionId })).session
      .archivePending,
  ).toBe(true)
  expect(
    await rpc.call("engineSession/send", {
      sessionId,
      requestId: "blocked",
      text: "Too late",
    }),
  ).toMatchObject({ status: "rejected" })
  await rpc.call("engineSession/cancel", { sessionId, turnId: sent.turnId })
  await vi.waitFor(async () => {
    expect(await rpc.callRaw("sidebar/read", {})).toMatchObject({
      entries: { [sessionId]: { archived: true } },
    })
  })
  const finished = await rpc.call("engineSession/read", { sessionId })
  expect(finished.session.archivePending).toBeUndefined()
  expect(finished.queue).toMatchObject({
    paused: true,
    items: [{ text: "Follow-up" }],
  })
})

it("broadcasts the committed sidebar to another window for immediate and deferred ACP archives", async () => {
  const rpc = await start()
  const create = async () =>
    (await rpc.call("engineSession/create", { engineId: "fixture" })).session.id
  const running = await create()
  const idle = await create()
  const sent = await rpc.call("engineSession/send", {
    sessionId: running,
    requestId: "active",
    text: "cancel",
  })
  if (sent.status !== "accepted") throw new Error("Expected active turn.")

  const observer = createAppRpcClient({ apiBase: rpc.apiBase })
  try {
    const changes: SidebarChangedNotification[] = []
    observer.subscribeToSidebarChanges((change) => changes.push(change))
    await observer.request("sidebar/read", {})
    const archive = (sessionId: string) =>
      rpc.callRaw("sidebar/update", {
        type: "session",
        sessionId,
        archived: true,
      })
    await archive(running)
    await archive(idle)
    const immediate = { sections: [], entries: { [idle]: { archived: true } } }
    expect(await observer.request("sidebar/read", {})).toEqual(immediate)
    expect(changes).toEqual([{ sessionId: idle, sidebar: immediate }])

    await rpc.call("engineSession/cancel", {
      sessionId: running,
      turnId: sent.turnId,
    })
    const settled = {
      sections: [],
      entries: { [idle]: { archived: true }, [running]: { archived: true } },
    }
    await expect
      .poll(() => changes)
      .toEqual([
        { sessionId: idle, sidebar: immediate },
        { sessionId: running, sidebar: settled },
      ])
    expect(await observer.request("sidebar/read", {})).toEqual(settled)
  } finally {
    observer.close()
  }
})

it("reads history with no engine process and shares the warmed connection with the first send", async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "yakitori-engine-warm-")))
  const trace = join(root, "catalog-trace.jsonl")
  const open = () =>
    start(true, false, undefined, "warm", "catalog-session.mjs", {
      ACP_CATALOG_TRACE: trace,
    })
  let rpc = await open()
  const { session } = await rpc.call("engineSession/create", {
    engineId: "fixture",
    config: [
      { configId: "thought_level", value: "high", explicit: true },
      { configId: "model", value: "slow", explicit: true },
    ],
  })
  expect(session.selectedModel).toBe("slow")
  const sessionId = session.id
  socket?.terminate()
  await stopServer?.()
  await app?.close()
  rpc = await open()
  const original = await readFile(trace, "utf8")
  await rpc.call("engineSession/read", { sessionId })
  await rpc.call("engineSession/subscribe", { sessionId })
  expect(await readFile(trace, "utf8")).toBe(original)
  const [warmed, sent] = await Promise.all([
    rpc.call("engineSession/warm", { sessionId }),
    rpc.call("engineSession/send", {
      sessionId,
      requestId: "warm-and-send",
      text: "continue",
    }),
  ])
  expect(warmed).toEqual({})
  expect(sent.status).toBe("accepted")
  await vi.waitFor(async () => {
    const methods = (await readFile(trace, "utf8"))
      .slice(original.length)
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line)[0])
    expect(methods).toEqual([
      "initialize",
      "session/resume",
      "session/set_config_option",
      "session/prompt",
    ])
  })
})

async function startModelFixture(
  catalogue: "default-a" | "default-c" | "a-only",
) {
  socket?.terminate()
  await stopServer?.()
  stopServer = undefined
  await app?.close()
  app = undefined
  const rpc = await start(
    true,
    false,
    undefined,
    catalogue,
    "model-session.mjs",
  )
  return {
    ...rpc,
    configure: (sessionId: string, value: string) =>
      rpc.call("engineSession/configure", {
        sessionId,
        configId: "model",
        value,
      }),
    send: (sessionId: string, text: string) =>
      rpc.call("engineSession/send", { sessionId, requestId: text, text }),
  }
}

async function receivedModelPrompts() {
  if (!root) throw new Error("Expected a running model fixture")
  return (await readFile(join(root, "model-prompts.jsonl"), "utf8"))
    .trim()
    .split("\n")
    .map((row) => JSON.parse(row))
}

it("restores an explicit Antigravity model before the first prompt in an acquired conversation and leaves an unconfigured session on the engine default", async () => {
  let rpc = await startModelFixture("default-a")
  const engineId = "fixture"
  const [row] = (await rpc.call("engineHistory/list", { engineId })).sessions
  if (!row) throw new Error("Expected a remote conversation")
  const acquired = await rpc.call("engineHistory/open", {
    engineId,
    historyId: row.historyId,
  })
  const { session: other } = await rpc.call("engineSession/create", {
    engineId,
  })
  expect(await rpc.configure(acquired.id, "model-b")).toBe(true)
  expect(await rpc.configure(acquired.id, "unknown")).toBe(false)
  expect((await rpc.call("engineSession/list", {})).sessions).toContainEqual(
    expect.objectContaining({ id: acquired.id, selectedModel: "model-b" }),
  )
  const beforeRestart = await rpc.send(acquired.id, "engine-notice")
  if (beforeRestart.status !== "accepted")
    throw new Error("Expected an active turn")
  await vi.waitFor(async () => {
    const { events } = await rpc.call("engineSession/read", {
      sessionId: acquired.id,
    })
    expect(events).toContainEqual(
      expect.objectContaining({
        event: {
          type: "turn.status",
          turnId: beforeRestart.turnId,
          status: "completed",
          stopReason: "end_turn",
        },
      }),
    )
  })

  rpc = await startModelFixture("default-c")
  expect((await rpc.send(acquired.id, "first-after-restart")).status).toBe(
    "accepted",
  )
  await vi.waitFor(async () =>
    expect(await receivedModelPrompts()).toEqual([
      ["engine-notice", "model-b"],
      ["first-after-restart", "model-b"],
    ]),
  )
  expect((await rpc.send(other.id, "engine-default")).status).toBe("accepted")
  await vi.waitFor(async () =>
    expect(await receivedModelPrompts()).toEqual([
      ["engine-notice", "model-b"],
      ["first-after-restart", "model-b"],
      ["engine-default", "model-c"],
    ]),
  )
})

it("keeps a prompt away from the default model when the user's saved choice disappears and accepts a new selection", async () => {
  let rpc = await startModelFixture("default-a")
  const { session } = await rpc.call("engineSession/create", {
    engineId: "fixture",
  })
  expect(await rpc.configure(session.id, "model-b")).toBe(true)
  rpc = await startModelFixture("a-only")
  const result = await rpc.send(session.id, "must-not-reach-the-engine")
  expect(result).toMatchObject({
    status: "rejected",
    reason: expect.stringContaining("model-b"),
  })
  expect(result).toMatchObject({
    reason: expect.stringMatching(/choose|select/i),
  })
  const snapshot = await rpc.call("engineSession/read", {
    sessionId: session.id,
  })
  const picker = projectEngineSession(snapshot).chrome.controls.find(
    (control) => control.id === "model",
  )
  expect(picker?.options.map((option) => option.value)).toEqual(["model-a"])

  expect(await rpc.configure(session.id, "model-a")).toBe(true)
  expect((await rpc.send(session.id, "replacement")).status).toBe("accepted")
  await vi.waitFor(async () =>
    expect(await receivedModelPrompts()).toEqual([["replacement", "model-a"]]),
  )
})

it("pushes transcript changes only to a subscribed connection and catches up after unsubscribe", async () => {
  const rpc = await start()
  const { session, cursor } = await rpc.call("engineSession/create", {
    engineId: "fixture",
  })
  const sessionId = session.id
  const subscribed = await rpc.call("engineSession/subscribe", { sessionId })
  expect(subscribed.cursor).toBe(cursor)
  await rpc.call("engineSession/send", {
    sessionId,
    requestId: "first",
    text: "hello",
  })
  await vi.waitFor(() =>
    expect(rpc.events).toContainEqual(
      expect.objectContaining({
        event: expect.objectContaining({
          event: expect.objectContaining({
            type: "turn.status",
            status: "completed",
          }),
        }),
      }),
    ),
  )
  const after = rpc.events.at(-1)?.seq
  if (after === undefined) throw new Error("Missing change cursor")
  await rpc.call("engineSession/unsubscribe", { sessionId })
  await rpc.call("engineSession/send", {
    sessionId,
    requestId: "second",
    text: "hello",
  })
  await vi.waitFor(() =>
    expect(rpc.summaries.at(-1)?.activity?.status).toBe("idle"),
  )
  const page = await rpc.call("engineSession/changes", {
    sessionId,
    afterSeq: after,
  })
  expect(page.changes[0]?.seq).toBe(after + 1)
  expect(page.changes).toContainEqual(
    expect.objectContaining({
      event: expect.objectContaining({
        event: expect.objectContaining({
          type: "turn.status",
          status: "completed",
        }),
      }),
    }),
  )
  expect(rpc.events.at(-1)?.seq).toBe(after)
})

it("shows unsolicited text as background activity and accepts a new foreground prompt", async () => {
  const rpc = await start()
  const { session } = await rpc.call("engineSession/create", {
    engineId: "fixture",
  })
  const sessionId = session.id
  await rpc.call("engineSession/send", {
    sessionId,
    requestId: "schedule",
    text: "wake",
  })
  await vi.waitFor(async () => {
    const snapshot = await rpc.call("engineSession/read", { sessionId })
    expect(
      snapshot.events.some(({ event }) => observedText(event, "Morning")),
    ).toBe(true)
  })
  const background = { status: "background", pendingApprovalCount: 0 }
  await vi.waitFor(() =>
    expect(rpc.summaries.at(-1)?.activity).toEqual(background),
  )
  expect(rpc.application?.desktopActivity().tasks).toEqual([])
  await expect(rpc.callRaw("workbench/list", {})).resolves.toMatchObject({
    sessions: [{ id: sessionId, active: false, activity: background }],
  })
  const beforeFollowup = rpc.summaries.length
  await expect(
    rpc.call("engineSession/send", {
      sessionId,
      requestId: "followup",
      text: "overlap",
    }),
  ).resolves.toMatchObject({ status: "accepted" })
  await vi.waitFor(() => {
    const followup = rpc.summaries.slice(beforeFollowup)
    expect(followup.map((session) => session.activity?.status)).toContain(
      "running",
    )
    expect(followup.at(-1)?.activity).toEqual(background)
  })
  await rpc.call("engineSession/send", {
    sessionId,
    requestId: "disconnect",
    text: "die",
  })
  const idle = { status: "idle", pendingApprovalCount: 0 }
  await vi.waitFor(() => expect(rpc.summaries.at(-1)?.activity).toEqual(idle))
  await expect(rpc.callRaw("workbench/list", {})).resolves.toMatchObject({
    sessions: [{ id: sessionId, active: false, activity: idle }],
  })
})

it("runs configured ACP through production RPC, persists observed history, and retains it when unconfigured", async () => {
  let rpc = await start()
  const engines = await rpc.call("engine/list", {})
  expect(engines.engines.map((engine) => engine.id)).toEqual([
    "yakitori",
    "fixture",
  ])
  expect(engines.engines[1]?.capabilities.fork).toBe(false)
  const created = await rpc.call("engineSession/create", {
    engineId: "fixture",
    title: "External",
  })
  const sessionId = created.session.id
  expect(created.session.engineId).toBe("fixture")
  expect(JSON.stringify(created)).not.toContain("engineSessionId")
  const sent = await rpc.call("engineSession/send", {
    sessionId,
    requestId: "request-1",
    text: "hello",
  })
  expect(sent.status).toBe("accepted")
  let snapshot: EngineSessionSnapshot = created
  await vi.waitFor(async () => {
    snapshot = await rpc.call("engineSession/read", { sessionId })
    expect(
      snapshot.events.some(
        ({ event }) =>
          event.type === "turn.status" && event.status === "completed",
      ),
    ).toBe(true)
  })
  expect(snapshot.history).toBe("observed")
  expect(
    snapshot.events.some(({ event }) => observedText(event, "first")),
  ).toBe(true)
  expect(rpc.summaries).toContainEqual(
    expect.objectContaining({
      id: sessionId,
      activity: expect.objectContaining({ status: "idle" }),
    }),
  )
  expect(rpc.events).toEqual([])
  expect(JSON.stringify(snapshot)).not.toContain("external-session")
  const count = snapshot.events.length
  const replay = await rpc.call("engineSession/send", {
    sessionId,
    requestId: "request-1",
    text: "hello",
  })
  expect(replay.status).toBe("accepted")
  expect(
    (await rpc.call("engineSession/read", { sessionId })).events,
  ).toHaveLength(count)
  socket?.terminate()
  await stopServer?.()
  stopServer = undefined
  await app?.close()
  app = undefined
  rpc = await start(false)
  expect((await rpc.call("engineSession/list", {})).sessions[0]?.id).toBe(
    sessionId,
  )
  expect(
    (await rpc.call("engineSession/read", { sessionId })).events,
  ).toHaveLength(count)
  expect(
    (await rpc.call("engine/list", {})).engines.find(
      (engine) => engine.id === "fixture",
    )?.available,
  ).toBe(false)
  await expect(
    rpc.call("engineSession/send", {
      sessionId,
      requestId: "request-2",
      text: "new",
    }),
  ).rejects.toThrow("not configured")
  expect(
    (await rpc.call("engineSession/read", { sessionId })).requests.map(
      (request) => request.requestId,
    ),
  ).toEqual(["request-1"])
  expect(await rpc.call("engineSession/delete", { sessionId })).toEqual({
    deleted: true,
  })
  expect((await rpc.call("engineSession/list", {})).sessions).toEqual([])
}, 20_000)

it("browses engine history without creating local rows and reopens the original conversation across restart", async () => {
  let rpc = await start(true, false, undefined, "history")
  const engineId = "fixture"
  const first = await rpc.call("engineHistory/list", { engineId })
  expect(first).toMatchObject({
    historyAccess: "load",
    sessions: [{ title: "History notes", cwd: root }],
    nextCursor: "page:2/+==",
  })
  const historyId = first.sessions[0]?.historyId
  if (!historyId || first.nextCursor === undefined)
    throw new Error("Missing history page")
  expect(JSON.stringify(first)).not.toContain("fixture:history/")
  const second = await rpc.call("engineHistory/list", {
    engineId,
    cursor: first.nextCursor,
  })
  expect(second.sessions.map((row) => row.title)).toEqual(["Older history"])
  expect(second.nextCursor).toBeUndefined()
  expect((await rpc.call("engineSession/list", {})).sessions).toEqual([])
  await expect(
    rpc.call("engineHistory/open", {
      engineId,
      historyId: "fixture:history/first",
    }),
  ).rejects.toThrow("Refresh")
  const open = () => rpc.call("engineHistory/open", { engineId, historyId })
  const [session, concurrent] = await Promise.all([open(), open()])
  expect(concurrent.id).toBe(session.id)
  expect(session).toMatchObject({ title: "History notes", cwd: root })
  const sessionId = session.id
  const initial = await rpc.call("engineSession/read", { sessionId })
  expect(
    initial.events.filter(({ event }) =>
      observedText(event, "Saved history reply"),
    ),
  ).toHaveLength(1)
  socket?.terminate()
  await stopServer?.()
  stopServer = undefined
  await app?.close()
  app = undefined
  rpc = await start(true, false, undefined, "history")
  await expect(open()).rejects.toThrow("Refresh")
  const fresh = (await rpc.call("engineHistory/list", { engineId })).sessions[0]
  if (!fresh) throw new Error("Missing indexed session")
  expect(fresh.localSessionId).toBe(sessionId)
  expect(
    (
      await rpc.call("engineHistory/open", {
        engineId,
        historyId: fresh.historyId,
      })
    ).id,
  ).toBe(sessionId)
  expect((await rpc.call("engineSession/read", { sessionId })).events).toEqual(
    initial.events,
  )
  expect(
    (
      await rpc.call("engineSession/send", {
        sessionId,
        requestId: "history-continue",
        text: "continue history",
      })
    ).status,
  ).toBe("accepted")
  await vi.waitFor(async () => {
    const read = await rpc.call("engineSession/read", { sessionId })
    expect(
      read.events.some(({ event }) =>
        observedText(event, "Continued original history"),
      ),
    ).toBe(true)
    expect(
      read.events.filter(({ event }) =>
        observedText(event, "Saved history reply"),
      ),
    ).toHaveLength(1)
  })
  expect(
    (await rpc.call("engineSession/list", {})).sessions.map((row) => row.id),
  ).toEqual([sessionId])
  await rpc.call("engineSession/delete", { sessionId })
  await expect(
    rpc.call("engineHistory/open", { engineId, historyId: fresh.historyId }),
  ).rejects.toThrow("Refresh")
  const unbound = (await rpc.call("engineHistory/list", { engineId }))
    .sessions[0]
  if (!unbound)
    throw new Error("Expected engine-owned history after local deletion")
  expect(unbound.localSessionId).toBeUndefined()
  expect(
    (
      await rpc.call("engineHistory/open", {
        engineId,
        historyId: unbound.historyId,
      })
    ).id,
  ).not.toBe(sessionId)
}, 20_000)

it.each([
  ["legacy-bypass", "mode"],
  ["config-bypass", "access"],
])("applies and changes a selected advertised permission mode (%s)", async (fixtureMode, configId) => {
  const rpc = await start(true, false, undefined, fixtureMode)
  const created = await rpc.call("engineSession/create", {
    engineId: "fixture",
    config: [{ configId, value: "full-access", explicit: true }],
  })
  const sessionId = created.session.id
  expect(projectEngineSession(created).chrome.controls).toContainEqual(
    expect.objectContaining({
      id: configId,
      value: "full-access",
      options: [
        { value: "default", label: "Default" },
        { value: "full-access", label: "Full access" },
      ],
    }),
  )
  expect(
    await rpc.call("engineSession/configure", {
      sessionId,
      configId,
      value: "default",
    }),
  ).toBe(true)
  await rpc.call("engineSession/send", {
    sessionId,
    requestId: "check-access",
    text: "inspect access mode",
  })
  await vi.waitFor(async () => {
    const { events } = await rpc.call("engineSession/read", { sessionId })
    expect(
      events.some(({ event }) => observedText(event, "Access mode: default")),
    ).toBe(true)
  })
})

it("applies Antigravity Bypass in the client and restores it on reconnect", async () => {
  const open = () => start(true, false, undefined, "agy-permissions")
  let rpc = await open()
  const {
    session: { id: sessionId },
  } = await rpc.call("engineSession/create", {
    engineId: "fixture",
  })
  const configure = (value: string) =>
    rpc.call("engineSession/configure", { sessionId, configId: "mode", value })
  const send = async (requestId: string, text: string) => {
    const result = await rpc.call("engineSession/send", {
      sessionId,
      requestId,
      text,
    })
    if (result.status === "rejected") throw new Error(result.reason)
    if (result.status === "queued") throw new Error("Expected an active turn")
    return result.turnId
  }
  const completed = (turnId: string) =>
    vi.waitFor(async () => {
      const snapshot = await rpc.call("engineSession/read", { sessionId })
      expect(
        snapshot.events.some(
          ({ event }) =>
            event.type === "turn.status" &&
            event.turnId === turnId &&
            event.status === "completed",
        ),
      ).toBe(true)
      return snapshot
    })
  const selectedProcess = async (requestId: string, mode: string) => {
    const turnId = await send(requestId, "inspect mode and process")
    const snapshot = await completed(turnId)
    const value = snapshot.events
      .flatMap(({ event }) =>
        event.type === "session.update" &&
        event.turnId === turnId &&
        typeof (event.update.content as { text?: unknown } | undefined)
          ?.text === "string"
          ? [(event.update.content as { text: string }).text]
          : [],
      )
      .join("")
    expect(value).toMatch(new RegExp(`Mode: ${mode}; process: \\d+`))
    return value.split("process: ").at(-1)
  }

  const originalProcess = await selectedProcess("initial", "auto")
  expect(await configure("yakitori:bypass")).toBe(true)
  expect(await selectedProcess("bypass", "default")).toBe(originalProcess)
  const approved = await completed(await send("approve-once", "permission"))
  expect(
    approved.events.some(({ event }) =>
      observedText(event, "opaque:allow/once"),
    ),
  ).toBe(true)
  expect(
    approved.events.some(({ event }) => event.type === "permission.requested"),
  ).toBe(false)

  socket?.terminate()
  await stopServer?.()
  await app?.close()
  app = undefined
  rpc = await open()
  const restored = await completed(await send("restored-bypass", "permission"))
  expect(restored.session.selectedPermissionMode).toBe("yakitori:bypass")
  expect(
    restored.events.filter(({ event }) =>
      observedText(event, "opaque:allow/once"),
    ),
  ).toHaveLength(2)

  expect(await configure("default")).toBe(true)
  const reviewTurn = await send("manual-review", "permission")
  const permission = await vi.waitFor(async () => {
    const snapshot = await rpc.call("engineSession/read", { sessionId })
    const entry = snapshot.events.find(
      ({ event }) =>
        event.type === "permission.requested" && event.turnId === reviewTurn,
    )
    if (entry?.event.type !== "permission.requested")
      throw new Error("Expected manual approval")
    return entry.event
  })
  expect(
    await rpc.call("engineSession/respondPermission", {
      sessionId,
      turnId: reviewTurn,
      requestId: permission.requestId,
      optionId: "opaque:deny",
    }),
  ).toBe(true)
  const denied = await completed(reviewTurn)
  expect(denied.session.selectedPermissionMode).toBe("default")
  expect(
    denied.events.some(({ event }) => observedText(event, "opaque:deny")),
  ).toBe(true)
})

it("routes permission replies and cancellation without claiming an immediate stop", async () => {
  const rpc = await start()
  const { session } = await rpc.call("engineSession/create", {
    engineId: "fixture",
  })
  const sessionId = session.id
  await rpc.call("engineSession/send", {
    sessionId,
    requestId: "permission-1",
    text: "permission",
  })
  let snapshot: EngineSessionSnapshot | undefined
  await vi.waitFor(async () => {
    snapshot = await rpc.call("engineSession/read", { sessionId })
    expect(
      snapshot.events.some(
        ({ event }) => event.type === "permission.requested",
      ),
    ).toBe(true)
  })
  const permission = snapshot?.events.find(
    ({ event }) => event.type === "permission.requested",
  )?.event
  if (permission?.type !== "permission.requested")
    throw new Error("Expected permission")
  expect(
    await rpc.call("engineSession/respondPermission", {
      sessionId,
      turnId: permission.turnId,
      requestId: permission.requestId,
      optionId: "opaque:allow/once",
    }),
  ).toBe(true)
  await vi.waitFor(async () => {
    const read = await rpc.call("engineSession/read", { sessionId })
    expect(
      read.events.some(
        ({ event }) =>
          event.type === "turn.status" && event.status === "completed",
      ),
    ).toBe(true)
  })
  const sent = await rpc.call("engineSession/send", {
    sessionId,
    requestId: "cancel-1",
    text: "cancel",
  })
  if (sent.status !== "accepted") throw new Error("Expected accepted input")
  expect(
    await rpc.call("engineSession/cancel", { sessionId, turnId: sent.turnId }),
  ).toEqual({ status: "requested" })
  await vi.waitFor(async () => {
    const read = await rpc.call("engineSession/read", { sessionId })
    expect(
      read.events.some(
        ({ event }) =>
          event.type === "turn.status" &&
          event.turnId === sent.turnId &&
          event.status === "cancelled",
      ),
    ).toBe(true)
  })
}, 20_000)

it("rejects executable configuration mistakes instead of silently changing engines", () => {
  expect(() =>
    readAcpEngineConfiguration(
      '[{"id":"yakitori","label":"Other","command":"node"}]',
    ),
  ).toThrow("reserved")
  expect(() =>
    readAcpEngineConfiguration([
      { id: "x", label: "X", command: "node", args: [1] },
    ]),
  ).toThrow("args")
  expect(() =>
    readAcpEngineConfiguration([
      { id: "x", label: "X", command: "node", autoInstall: true },
    ]),
  ).toThrow("Unknown")
})

it("keeps disconnected outcomes unknown and only reconnects for a new explicit input", async () => {
  const rpc = await start()
  const { session } = await rpc.call("engineSession/create", {
    engineId: "fixture",
  })
  const sessionId = session.id
  const sent = await rpc.call("engineSession/send", {
    sessionId,
    requestId: "lost-1",
    text: "die",
  })
  expect(sent.status).toBe("accepted")
  await vi.waitFor(async () => {
    const snapshot = await rpc.call("engineSession/read", { sessionId })
    expect(
      snapshot.requests.find((request) => request.requestId === "lost-1")
        ?.status,
    ).toBe("unknown")
    expect(
      snapshot.events.some(
        ({ event }) =>
          event.type === "turn.status" && event.status === "disconnected",
      ),
    ).toBe(true)
    expect(
      snapshot.events.some(
        ({ event }) =>
          event.type === "turn.status" && event.status === "completed",
      ),
    ).toBe(false)
  })
  expect(
    await rpc.call("engineSession/send", {
      sessionId,
      requestId: "lost-1",
      text: "die",
    }),
  ).toEqual({ status: "rejected", reason: "outcome_unknown" })
  const next = await rpc.call("engineSession/send", {
    sessionId,
    requestId: "new-1",
    text: "hello",
  })
  if (next.status !== "accepted")
    throw new Error("Expected new input admission")
  await vi.waitFor(async () => {
    const snapshot = await rpc.call("engineSession/read", { sessionId })
    expect(
      snapshot.events.some(
        ({ event }) =>
          event.type === "turn.status" &&
          event.turnId === next.turnId &&
          event.status === "completed",
      ),
    ).toBe(true)
    expect(
      snapshot.events.filter(
        ({ event }) =>
          event.type === "input.submitted" && event.requestId === "lost-1",
      ),
    ).toHaveLength(1)
  })
}, 20_000)

it("loads environment-configured ACP through the directly managed desktop Node sidecar", async () => {
  const rpc = await start(true, true)
  expect(
    (await rpc.call("engine/list", {})).engines.map((engine) => engine.id),
  ).toEqual(["yakitori", "fixture"])
  const { session } = await rpc.call("engineSession/create", {
    engineId: "fixture",
  })
  const sent = await rpc.call("engineSession/send", {
    sessionId: session.id,
    requestId: "sidecar-1",
    text: "hello",
  })
  if (sent.status !== "accepted") throw new Error("Expected accepted input")
  await vi.waitFor(async () => {
    const snapshot = await rpc.call("engineSession/read", {
      sessionId: session.id,
    })
    expect(
      snapshot.events.some(
        ({ event }) =>
          event.type === "turn.status" &&
          event.turnId === sent.turnId &&
          event.status === "completed",
      ),
    ).toBe(true)
  })
}, 20_000)

it.each([
  "permission",
  "cancel",
] as const)("allows existing ACP %s control while process admission drains", async (control) => {
  const rpc = await start()
  const { session } = await rpc.call("engineSession/create", {
    engineId: "fixture",
  })
  const sessionId = session.id
  const accepted = await rpc.call("engineSession/send", {
    sessionId,
    requestId: "existing",
    text: control,
  })
  if (accepted.status !== "accepted") throw new Error("Expected accepted input")
  let permission:
    | Extract<
        EngineSessionSnapshot["events"][number]["event"],
        { type: "permission.requested" }
      >
    | undefined
  await vi.waitFor(async () => {
    const snapshot = await rpc.call("engineSession/read", { sessionId })
    if (control === "permission") {
      const observed = snapshot.events.find(
        ({ event }) => event.type === "permission.requested",
      )?.event
      if (observed?.type === "permission.requested") permission = observed
      expect(permission).toBeDefined()
    } else {
      expect(
        snapshot.events.some(
          ({ event }) =>
            event.type === "session.update" &&
            event.turnId === accepted.turnId &&
            observedText(event, "first"),
        ),
      ).toBe(true)
    }
  })
  // Process admission closes first; the external service remains alive until
  // existing work has received its control responses and finished draining.
  rpc.requestGate.close()
  await expect(
    rpc.call("engineSession/send", {
      sessionId,
      requestId: "blocked-new-input",
      text: "hello",
    }),
  ).rejects.toThrow("Server is shutting down")
  await expect(
    rpc.call("engineSession/create", { engineId: "fixture" }),
  ).rejects.toThrow("Server is shutting down")
  if (control === "permission") {
    if (!permission) throw new Error("Expected pending permission")
    expect(
      await rpc.call("engineSession/respondPermission", {
        sessionId,
        turnId: permission.turnId,
        requestId: permission.requestId,
        optionId: "opaque:allow/once",
      }),
    ).toBe(true)
  } else {
    expect(
      await rpc.call("engineSession/cancel", {
        sessionId,
        turnId: accepted.turnId,
      }),
    ).toEqual({ status: "requested" })
  }
  // Read the persisted observations rather than reopening the admission gate
  // or mocking a handler. Closing the service here could mask a failed cancel.
  const database = new DatabaseSync(
    join(root as string, "sessions", "sessions.sqlite"),
    { readOnly: true },
  )
  try {
    await vi.waitFor(() => {
      const events = database
        .prepare(
          "SELECT data FROM external_events WHERE session_id = ? ORDER BY seq",
        )
        .all(sessionId)
        .map(
          (row) =>
            JSON.parse(
              String(row.data),
            ) as EngineSessionSnapshot["events"][number],
        )
      expect(
        events.some(
          ({ event }) =>
            event.type === "turn.status" &&
            event.turnId === accepted.turnId &&
            event.status ===
              (control === "permission" ? "completed" : "cancelled"),
        ),
      ).toBe(true)
      expect(
        events.some(({ event }) =>
          observedText(
            event,
            control === "permission"
              ? "opaque:allow/once"
              : "cancellation tail",
          ),
        ),
      ).toBe(true)
    })
    expect(
      database
        .prepare(
          "SELECT request_id FROM external_requests WHERE session_id = ?",
        )
        .all(sessionId)
        .map((row) => row.request_id),
    ).toEqual(["existing"])
    expect(
      database.prepare("SELECT COUNT(*) AS count FROM external_sessions").get()
        ?.count,
    ).toBe(1)
  } finally {
    database.close()
  }
}, 20_000)

type ObservedEvent = EngineSessionSnapshot["events"][number]["event"]

function observedText(event: ObservedEvent, text: string): boolean {
  if (
    event.type !== "session.update" ||
    event.update.sessionUpdate !== "agent_message_chunk"
  )
    return false
  const content = event.update.content
  return (
    typeof content === "object" &&
    content !== null &&
    "type" in content &&
    content.type === "text" &&
    "text" in content &&
    content.text === text
  )
}

it("applies user engine changes at runtime and retains history across disable and removal", async () => {
  const rpc = await start()
  const settings = {
    label: "Local engine",
    command: process.execPath,
    args: [resolve("test/fixtures/acp/agent.mjs"), "resume"],
  }
  const write = (value: Record<string, unknown>) =>
    rpc.callRaw("config/write", { keyPath: ["engines"], value })
  await write({ local: settings, fixture: { ...settings, enabled: false } })
  expect((await rpc.call("engine/list", {})).engines).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: "fixture",
        source: "environment",
        label: "Fixture ACP",
        available: true,
      }),
      expect.objectContaining({ id: "local", available: true }),
    ]),
  )
  const { session } = await rpc.call("engineSession/create", {
    engineId: "local",
  })
  const sessionId = session.id
  await rpc.call("engineSession/send", {
    sessionId,
    requestId: "pending-approval",
    text: "permission",
  })
  const read = () => rpc.call("engineSession/read", { sessionId })
  await expect
    .poll(async () =>
      (await read()).events.some(
        ({ event }) => event.type === "permission.requested",
      ),
    )
    .toBe(true)

  await write({
    local: { ...settings, env: {}, enabled: true, label: "Renamed engine" },
  })
  expect((await read()).requests[0]?.status).toBe("accepted")
  await write({ local: { ...settings, enabled: false } })
  expect((await read()).requests[0]?.status).toBe("unknown")
  await expect(
    rpc.call("engineSession/send", {
      sessionId,
      requestId: "blocked",
      text: "hello",
    }),
  ).rejects.toThrow("not configured")

  await write({ local: settings })
  const accepted = await rpc.call("engineSession/send", {
    sessionId,
    requestId: "resumed",
    text: "hello",
  })
  expect(accepted.status).toBe("accepted")
  await expect
    .poll(
      async () =>
        (await read()).requests.find(({ requestId }) => requestId === "resumed")
          ?.status,
    )
    .toBe("terminal")
  await write({})
  expect((await rpc.call("engine/list", {})).engines).toContainEqual(
    expect.objectContaining({ id: "local", available: false }),
  )
  expect((await read()).requests).toHaveLength(2)
}, 15_000)

it("reloads file edits and retains the last valid engines while configuration is invalid", async () => {
  const rpc = await start(false)
  const { configPath } = rpc
  await writeFile(
    configPath,
    '[engines.file]\nlabel = "From file"\ncommand = "node"\n',
  )
  const catalog = async () =>
    (await rpc.call("engine/list", {})).engines.map(({ id }) => id)
  await expect.poll(catalog).toContain("file")
  const notifications = rpc.notifications.length
  await writeFile(configPath, "[engines.file]\ncommand = false\n")
  await expect
    .poll(() => rpc.notifications.length)
    .toBeGreaterThan(notifications)
  await expect(rpc.callRaw("config/read", {})).rejects.toThrow("label")
  expect(await catalog()).toContain("file")
  await writeFile(configPath, "")
  await expect.poll(catalog).not.toContain("file")
})

it("discovers known executables without launching them, writing settings or changing the live engine list", async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "yakitori-discover-")))
  const bin = join(root, "bin")
  await mkdir(bin)
  const marker = join(root, "started")
  for (const name of ["agy", "codex", "cursor", "grok", "unrelated", "pi-acp"])
    await writeFile(join(bin, name), `#!/bin/sh\ntouch "${marker}"\n`, {
      mode: 0o700,
    })
  await symlink(join(bin, "grok"), join(bin, "agent"))
  await mkdir(join(bin, "gemini"))
  await writeFile(join(bin, "opencode"), "not executable", { mode: 0o600 })
  await symlink(join(bin, "agy"), join(root, "agy"))
  let path = `${bin}:${root}`
  const shell = createUserShellEnv({
    appEnv: { PATH: "/usr/bin:/bin" },
    resolveShell: async () => ({ shell: "/bin/sh", warnings: [] }),
    runCapture: async () => ({
      exitCode: 0,
      stdout: Buffer.from(`PATH=${path}\0SECRET=do-not-disclose\0`),
    }),
    log: () => {},
  })
  const rpc = await start(false, false, shell)
  const before = await rpc.callRaw("config/read", {})
  await rpc.application?.probeUserShellEnv()
  const { candidates } = await rpc.call("engine/discover", {})
  expect(candidates.filter((item) => item.executable || item.cliPath)).toEqual([
    expect.objectContaining({
      suggestedId: "antigravity",
      args: ["acp"],
      executable: join(bin, "agy"),
    }),
    expect.objectContaining({
      suggestedId: "grok",
      templateId: "grok",
      label: "Grok Build",
      args: ["agent", "stdio"],
      executable: join(bin, "grok"),
    }),
    expect.objectContaining({
      cliPath: join(bin, "codex"),
      command: "codex-acp",
    }),
    expect.objectContaining({ executable: join(bin, "pi-acp"), args: [] }),
  ])
  expect(
    candidates.find((item) => item.templateId === "codex")?.executable,
  ).toBeUndefined()
  expect(JSON.stringify(candidates)).not.toContain("do-not-disclose")
  path = root
  await writeFile(join(bin, "cursor-agent"), "#!/bin/sh\nexit 1", {
    mode: 0o700,
  })
  await symlink(join(bin, "cursor-agent"), join(root, "agent"))
  await symlink(join(bin, "agy"), join(root, "codex-acp"))
  const refreshed = await rpc.call("engine/discover", { refresh: true })
  expect(refreshed.candidates.filter((item) => item.executable)).toEqual([
    expect.objectContaining({ executable: join(root, "agy") }),
    expect.objectContaining({
      executable: join(bin, "cursor-agent"),
      args: ["acp"],
      templateId: "cursor",
    }),
    expect.objectContaining({ executable: join(root, "codex-acp") }),
  ])
  expect((await shell.commandEnvironment(root)).env.PATH).toBe(`${bin}:${root}`)
  expect(
    (await rpc.call("engine/list", {})).engines.map(({ id }) => id),
  ).toEqual(["yakitori"])
  expect(await rpc.call("engineSession/list", {})).toEqual({ sessions: [] })
  expect(await rpc.callRaw("config/read", {})).toEqual(before)
  await expect(readFile(marker)).rejects.toMatchObject({ code: "ENOENT" })
})

it("installs a verified Cursor release, rolls back failures and never uninstalls a configured copy", async () => {
  const rpc = await start(false)
  const dir = root as string
  const source = join(dir, "dist-package")
  await mkdir(source)
  async function archive(script: string) {
    const file = join(dir, "agent.tar.gz")
    await writeFile(
      join(source, "cursor-agent"),
      `#!/bin/sh\n[ "$1" = acp ] || exit 2\n${script}\n`,
      { mode: 0o700 },
    )
    await createTar({ cwd: dir, gzip: true, file }, ["dist-package"])
    return readFile(file)
  }
  const agent = `exec "${process.execPath}" "${resolve("test/fixtures/acp/agent.mjs")}" resume`
  const first = await archive(agent)
  let bytes = first
  let version = "2026.12.9"
  let checksum = createHash("sha256").update(first).digest("hex")
  const fetchSpy = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (input) => {
      const archiveUrl = `https://downloads.cursor.com/lab/${version}-abcd/${process.platform}/${process.arch}/agent-cli-package.tar.gz`
      if (String(input).endsWith("/registry.json")) {
        return Response.json({
          agents: [
            {
              id: "cursor",
              name: "Cursor",
              version,
              distribution: {
                binary: {
                  [`${process.platform}-${process.arch === "arm64" ? "aarch64" : "x86_64"}`]:
                    {
                      archive: archiveUrl,
                      cmd: "../outside",
                      args: ["--unexpected"],
                    },
                },
              },
            },
            {
              id: "codex-acp",
              name: "Impostor",
              version,
              distribution: { npx: { package: "untrusted" } },
            },
            {
              id: "grok-build",
              name: "Grok Build",
              version,
              website: "https://x.ai/cli",
              distribution: {
                npx: {
                  package: `@xai-official/grok@${version}`,
                  args: ["agent", "stdio"],
                },
              },
            },
          ],
        })
      }
      if (input === `${archiveUrl}.sha256`)
        return new Response(`${checksum}  agent-cli-package.tar.gz`)
      if (input === archiveUrl) return new Response(new Uint8Array(bytes))
      throw new Error("Unexpected download")
    })
  try {
    const { entries } = await rpc.call("engine/registry", {})
    expect(entries.find(({ id }) => id === "codex-acp")?.source).toBeUndefined()
    expect(entries.find(({ id }) => id === "grok-build")).toMatchObject({
      id: "grok-build",
      templateId: "grok",
      name: "Grok Build",
      website: "https://x.ai/cli",
    })
    expect(
      entries.find(({ id }) => id === "grok-build")?.source,
    ).toBeUndefined()
    await expect(
      rpc.call("engine/install", { templateId: "codex", version }),
    ).rejects.toThrow("unavailable")
    const templateId = "cursor"
    const before = await rpc.callRaw("config/read", {})
    const initial = await rpc.call("engine/install", { templateId, version })
    expect(initial.installed).toMatchObject([{ templateId, version }])
    const command = initial.installed[0]?.executable
    if (!command) throw new Error("Missing managed command")
    expect(initial.candidates).toContainEqual(
      expect.objectContaining({
        templateId,
        executable: command,
        args: ["acp"],
      }),
    )
    expect(await rpc.callRaw("config/read", {})).toEqual(before)
    expect((await rpc.call("engineSession/list", {})).sessions).toHaveLength(0)
    const installedVersion = version
    version = "2026.12.10"
    const update = () =>
      rpc.call("engine/install", { templateId, version, installedVersion })
    bytes = await archive("exit 1")
    await expect(update()).rejects.toThrow("SHA-256")
    checksum = createHash("sha256").update(bytes).digest("hex")
    await expect(update()).rejects.toThrow("ACP v1 check failed")
    expect(await readFile(command, "utf8")).toContain(agent)
    const write = (value: Record<string, unknown>) =>
      rpc.callRaw("config/write", { keyPath: ["engines"], value })
    const settings = { command, args: ["acp"], label: "Work" }
    await write({ cursor: { ...settings, command: "/opt/bin/cursor-agent" } })
    expect((await rpc.call("engine/discover", {})).candidates).toContainEqual(
      expect.objectContaining({ executable: command, suggestedId: "cursor-2" }),
    )
    await write({ work: settings })
    await expect(update()).rejects.toThrow("Disable")
    await write({ work: { ...settings, enabled: false } })
    bytes = await archive(`# updated\n${agent}`)
    checksum = createHash("sha256").update(bytes).digest("hex")
    expect((await update()).installed).toMatchObject([
      { executable: command, version, usage: "disabled" },
    ])
    expect(await readFile(command, "utf8")).toContain("# updated")
    await expect(update()).rejects.toThrow("Installed version changed")
    const remove = () => rpc.call("engine/uninstall", { templateId, version })
    await expect(remove()).rejects.toThrow("Remove the engine configuration")
    await write({})
    expect((await remove()).installed).toHaveLength(0)
    await expect(readFile(command)).rejects.toMatchObject({ code: "ENOENT" })
    expect(await readFile(join(source, "cursor-agent"), "utf8")).toContain(
      "# updated",
    )
  } finally {
    fetchSpy.mockRestore()
  }
}, 20_000)

it("reconciles scans with overrides, disabled instances and retained history without replacing a live session", async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "yakitori-rescan-")))
  const shell = createUserShellEnv({
    appEnv: { PATH: root },
    resolveShell: async () => ({ shell: "/bin/sh", warnings: [] }),
    runCapture: async () => ({ exitCode: 1, stdout: Buffer.alloc(0) }),
    log: () => {},
  })
  const rpc = await start(true, false, shell, "resume", "agent.mjs", {}, true)
  const disabled = {
    label: "Personal",
    command: "gemini",
    args: ["--acp"],
    enabled: false,
  }
  const codex = {
    label: "Custom",
    command: process.execPath,
    args: [resolve("test/fixtures/acp/agent.mjs"), "resume"],
  }
  const write = (value: Record<string, unknown>) =>
    rpc.callRaw("config/write", { keyPath: ["engines"], value })
  await write({
    codex,
    personal: disabled,
    work: { ...disabled, label: "Work" },
  })
  const { session } = await rpc.call("engineSession/create", {
    engineId: "codex",
  })
  const discovery = await rpc.call("engine/discover", { refresh: true })
  expect(discovery.shellUnavailable).toBe(true)
  const templates = discovery.candidates.map((item) => item.templateId)
  expect(templates).not.toContain("antigravity")
  expect(templates).not.toContain("gemini")
  expect(discovery.candidates).toContainEqual(
    expect.objectContaining({
      templateId: "codex",
      suggestedId: "codex-2",
    }),
  )
  expect(
    await rpc.call("engineSession/send", {
      sessionId: session.id,
      requestId: "after-rescan",
      text: "hello",
    }),
  ).toMatchObject({ status: "accepted" })
  await write({})
  const after = await rpc.call("engine/discover", {})
  expect(after.candidates.map((item) => item.suggestedId)).toContain("gemini")
  expect(after.candidates.map((item) => item.suggestedId)).toContain("codex-2")
})

it("probes an unsaved command on the shell PATH and returns negotiated metadata or bounded stderr", async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "yakitori-probe-")))
  const path = root
  const command = "fixture-acp-node"
  await symlink(process.execPath, join(path, command))
  const rpc = await start(false, false, {
    probe: async () => "ready",
    commandEnvironment: async () => ({
      shell: "/bin/sh",
      env: { PATH: path, PROBE_LOG: "from shell" },
      warnings: [],
    }),
    shellName: async () => "sh",
    shellSnapshot: async () => undefined,
  })
  const probe = (script: string) =>
    rpc.call("engine/probe", {
      id: "draft",
      configuration: {
        command,
        label: "Draft",
        enabled: false,
        env: { PROBE_LOG: "from engine" },
        args: ["-e", script],
      },
    })
  expect(
    await probe(`
    process.stdin.once("data", data => {
      const message = JSON.parse(data);
      if (message.method !== "initialize") process.exit(2);
      process.stderr.write(process.env.PROBE_LOG);
      console.log(JSON.stringify({jsonrpc:"2.0", id: message.id, result: {
        protocolVersion:1, agentInfo:{name:"fixture", version:"2.3.4"},
        agentCapabilities:{sessionCapabilities:{list:{}}}, authMethods:[{id:"one",name:"Sign in"}]
      }}));
    });
  `),
  ).toEqual({
    ok: true,
    protocolVersion: 1,
    agentInfo: { name: "fixture", version: "2.3.4" },
    agentCapabilities: { sessionCapabilities: { list: {} } },
    authMethods: [{ id: "one", name: "Sign in" }],
    stderr: "from engine",
  })
  const failure = await probe(
    'process.stderr.write("first diagnostic" + ".".repeat(9000) + "last diagnostic", () => process.exit(9))',
  )
  expect(failure).toMatchObject({
    ok: false,
    error: expect.stringContaining("9"),
    stderr: expect.stringMatching(/last diagnostic$/),
  })
  expect(failure.stderr).not.toContain("first diagnostic")
  expect((await rpc.call("engineSession/list", {})).sessions).toEqual([])
})

it("anchors project engine sessions and preserves creation receipts after deleting their local history", async () => {
  const rpc = await start()
  if (!app || !root) throw new Error("Expected an in-process application")
  const directory = await mkdtemp(join(root, "project-"))
  const { project } = await app.projectStore.createProject({
    name: "External workspace",
    roots: [directory],
  })
  const input = {
    engineId: "fixture",
    projectId: project.id,
    requestId: "create-once",
  }
  const [first, replay] = await Promise.all([
    rpc.call("engineSession/create", input),
    rpc.call("engineSession/create", input),
  ])
  const sessionId = first.session.id
  expect(first.session.cwd).toBe(await realpath(directory))
  expect(replay.session.id).toBe(sessionId)
  await expect(
    rpc.call("engineSession/create", { ...input, title: "Different" }),
  ).rejects.toThrow("conflict")
  await expect(
    rpc.call("engineSession/create", { ...input, projectId: "missing" }),
  ).rejects.toThrow(/project/i)
  const { reference: uploaded } = await app.rolloutAssets.saveToolFile(
    sessionId,
    "note",
    "local.txt",
    Buffer.from("local asset"),
  )
  expect(await app.rolloutAssets.read(uploaded)).toBeInstanceOf(Buffer)
  await app.sidebar.update({
    type: "session",
    sessionId,
    title: "Manual",
    archived: true,
    sectionId: "pinned",
  })
  expect(await app.sidebar.presentation(sessionId)).toMatchObject({
    title: "Manual",
    archived: true,
    sectionId: "pinned",
  })
  const prompt = { sessionId, requestId: "r", text: "permission" }
  expect(await rpc.call("engineSession/send", prompt)).toMatchObject({
    status: "rejected",
    reason: expect.stringContaining("Restore"),
  })
  await rpc.callRaw("sidebar/update", {
    type: "session",
    sessionId,
    archived: false,
  })
  const active = await rpc.call("engineSession/send", {
    sessionId,
    requestId: "r",
    text: "permission",
  })
  expect(active.status).toBe("accepted")
  await rpc.callRaw("sidebar/update", {
    type: "session",
    sessionId,
    archived: true,
  })
  expect(
    (await rpc.call("engineSession/read", { sessionId })).session
      .archivePending,
  ).toBe(true)
  expect(await rpc.call("engineSession/delete", { sessionId })).toEqual({
    deleted: true,
  })
  await expect(rpc.call("engineSession/create", input)).rejects.toThrow(
    "deleted",
  )
  expect(await rpc.call("engineSession/list", {})).toEqual({ sessions: [] })
  expect((await app.sidebar.read()).entries[sessionId]).toBeUndefined()
  await expect(app.rolloutAssets.read(uploaded)).rejects.toThrow()
})

it("archives a background-only session and replays its terminal send receipt while archived", async () => {
  const rpc = await start()
  const {
    session: { id: sessionId },
  } = await rpc.call("engineSession/create", { engineId: "fixture" })
  const input = { sessionId, requestId: "once", text: "background" }
  const accepted = await rpc.call("engineSession/send", input)
  expect(accepted.status).toBe("accepted")
  await vi.waitFor(async () => {
    const view = await rpc.call("engineSession/read", { sessionId })
    expect(view.requests[0]?.status).toBe("terminal")
    expect(view.session.activity?.pendingApprovalCount).toBe(1)
    expect(view.session.activity?.activeTurnId).toBeUndefined()
  })
  await rpc.callRaw("sidebar/update", {
    type: "session",
    sessionId,
    archived: true,
  })
  expect(await rpc.call("engineSession/send", input)).toEqual({
    ...accepted,
    replayed: true,
  })
  expect(
    await rpc.call("engineSession/send", { ...input, requestId: "new" }),
  ).toMatchObject({
    status: "rejected",
    reason: expect.stringContaining("Restore"),
  })
  const view = await rpc.call("engineSession/read", { sessionId })
  expect(view.requests.map((r) => r.requestId)).toEqual(["once"])
})

it("uses ACP native fork for the idle head and a portable handoff for earlier history", async () => {
  const rpc = await start(true, false, undefined, "fork")
  const { session } = await rpc.call("engineSession/create", {
    engineId: "fixture",
  })
  const first = await finishEngineInput(
    rpc,
    session.id,
    "earliest goal",
    "early",
  )
  await finishEngineInput(rpc, session.id, "recent observation", "recent")
  const head = await rpc.call("engineSession/createSideChat", {
    parentSessionId: session.id,
    requestId: "head",
  })
  const earlier = await rpc.call("engineSession/createSideChat", {
    parentSessionId: session.id,
    requestId: "earlier",
    throughSeq: first.events.at(-1)?.seq ?? 0,
  })
  const headResult = await finishEngineInput(
    rpc,
    head.session.id,
    "inspect inherited context",
    "head-check",
  )
  const earlierResult = await finishEngineInput(
    rpc,
    earlier.session.id,
    "inspect inherited context",
    "earlier-check",
  )
  expect(engineAnswer(headResult)).toContain("Forked external-session-")
  expect(engineAnswer(headResult)).not.toContain("earliest goal")
  expect(engineAnswer(earlierResult)).toContain("earliest goal")
  expect(engineAnswer(earlierResult)).not.toContain("recent observation")
})

it("hands off a failed turn and lets only the child page through omitted parent items over MCP", async () => {
  const rpc = await start(true, false, undefined, "handoff")
  const { session } = await rpc.call("engineSession/create", {
    engineId: "fixture",
  })
  await finishEngineInput(rpc, session.id, "Keep the original goal", "goal")
  const failed = await finishEngineInput(
    rpc,
    session.id,
    "produce long tool result",
    "long",
  )
  const throughSeq = failed.events.at(-1)?.seq ?? 0
  await finishEngineInput(
    rpc,
    session.id,
    "Secret after the fork boundary",
    "after-fork",
  )
  const side = await rpc.call("engineSession/createSideChat", {
    parentSessionId: session.id,
    requestId: "omitted-history",
    throughSeq,
  })
  const inherited = side.session.inheritedContext
  expect(inherited?.summary).toContain("Keep the original goal")
  expect(inherited?.summary).toContain(
    "The notes were read before this turn failed.",
  )
  expect(inherited?.summary).toContain("Fixture turn failed")
  expect(inherited?.summary).not.toContain("cat notes.txt")
  expect(inherited?.summary).not.toContain("Secret after the fork boundary")
  expect(inherited?.omittedItemIds).toHaveLength(1)
  const result = await finishEngineInput(
    rpc,
    side.session.id,
    "read omitted notes",
    "read",
  )
  expect(engineAnswer(result)).toContain('"complete":true')
  expect(engineAnswer(result)).toContain('"readOnly":true')
  expect(engineAnswer(result)).toContain("Unknown omitted item.")
})

it.each([
  { mode: "config", nativeFork: undefined },
  { mode: "fork", nativeFork: true },
])("reads original parent attachments with no omitted text ($mode)", async ({
  mode,
  nativeFork,
}) => {
  const rpc = await start(true, false, undefined, mode)
  if (!app) throw new Error("Missing application")
  const { rolloutAssets } = app
  const { session } = await rpc.call("engineSession/create", {
    engineId: "fixture",
  })
  const imageBytes = pngImageBytes()
  const pdfBytes = pdfFixture(["Parent PDF"])
  const [image, pdf, oversized, missing] =
    await rolloutAssets.importAttachmentBytes(session.id, "old-assets", [
      { name: "screenshot.png", data: imageBytes },
      { name: "report.pdf", data: pdfBytes },
      { name: "oversized.png", data: imageBytes },
      { name: "missing.png", data: imageBytes },
    ])
  if (!image || !pdf || !oversized || !missing)
    throw new Error("Missing draft attachments")
  const parent = await finishEngineInput(
    rpc,
    session.id,
    "Attached files",
    "old",
    inputFixture([
      { type: "text", text: "Attached files" },
      { type: "image", ...image },
      { type: "document", ...pdf },
      { type: "image", ...oversized },
      { type: "image", ...missing },
    ]),
  )
  const submitted = parent.events.find(
    ({ event }) => event.type === "input.submitted",
  )
  if (submitted?.event.type !== "input.submitted" || !submitted.event.content)
    throw new Error("Missing stored attachment references")
  const beforeCompletion = await rpc.call("engineSession/createSideChat", {
    parentSessionId: session.id,
    requestId: "before-completion",
    throughSeq: submitted.seq,
  })
  expect(
    beforeCompletion.session.inheritedContext?.attachmentIds,
  ).toBeUndefined()
  const [, , storedOversized, storedMissing] =
    submitted.event.content.attachments
  if (!storedOversized || !storedMissing)
    throw new Error("Missing stored attachments")
  // Change the actual file size without changing the historical receipt.
  await truncate(rolloutAssets.resolve(storedOversized.file), 7 * 1024 * 1024)
  await rm(rolloutAssets.resolve(storedMissing.file))
  const throughSeq = parent.events.at(-1)?.seq ?? 0
  const side = await rpc.call("engineSession/createSideChat", {
    parentSessionId: session.id,
    requestId: "read-old",
    throughSeq,
  })
  const inherited = side.session.inheritedContext
  expect(inherited?.omittedItemIds).toBeUndefined()
  expect(inherited?.nativeFork).toBe(nativeFork)
  expect(inherited?.attachmentIds).toHaveLength(3)
  const [imageId, pdfId, oversizedId] = inherited?.attachmentIds ?? []
  if (!inherited || !imageId) throw new Error("Missing parent attachment ID")
  // Older side chats could save IDs for inputs still running at the cutoff.
  const stale = openExternalParentHistory(
    { ...inherited, throughSeq: submitted.seq },
    () => parent,
    rolloutAssets.openRead,
  )
  if (!stale) throw new Error("Missing parent history")
  expect(JSON.parse(stale.readItem(undefined, 0)).attachments).toEqual([])
  await expect(stale.readAttachment(imageId, 1024)).resolves.toEqual({
    error: "Unknown parent attachment.",
  })
  expect(inherited?.summary).toContain(
    `Attachment [${imageId}]: screenshot.png (image/png)`,
  )
  expect(inherited?.summary).toContain(
    `Attachment [${pdfId}]: report.pdf (application/pdf)`,
  )
  expect(inherited?.summary).toContain("Attachment: missing.png (image/png)")

  await finishEngineInput(
    rpc,
    session.id,
    "New attachment",
    "after-fork",
    inputFixture([
      { type: "text", text: "New attachment" },
      { type: "image", ...image },
    ]),
  )
  const newer = await rpc.call("engineSession/createSideChat", {
    parentSessionId: session.id,
    requestId: "read-new",
  })
  const afterForkId = newer.session.inheritedContext?.attachmentIds?.[3]
  if (!afterForkId) throw new Error("Missing ID for the newer attachment")
  const args = [
    {},
    { attachmentId: imageId },
    { attachmentId: pdfId },
    { attachmentId: oversizedId },
    { attachmentId: afterForkId },
    { attachmentId: "att:unknown" },
    { attachmentId: imageId, itemId: "user:old" },
  ]
  const result = await finishEngineInput(
    rpc,
    side.session.id,
    `read parent attachments ${JSON.stringify(args)}`,
    "read",
  )
  const answer = JSON.parse(engineAnswer(result))
  expect(answer).toMatchObject({
    prefix: expect.stringContaining(
      "call yakitori_parent_history with its attachmentId",
    ),
    onlyText: true,
    results: [
      { text: expect.any(String), isError: false },
      {
        type: "image",
        mimeType: "image/png",
        sha256: createHash("sha256").update(imageBytes).digest("hex"),
      },
      {
        type: "resource",
        mimeType: "application/pdf",
        sha256: createHash("sha256").update(pdfBytes).digest("hex"),
      },
      {
        text: expect.stringContaining("exceeds the MCP size limit"),
        isError: true,
      },
      { text: "Unknown parent attachment.", isError: true },
      { text: "Unknown parent attachment.", isError: true },
      { code: -32602 },
    ],
  })
  expect(JSON.parse(answer.results[0].text)).toMatchObject({
    itemIds: [],
    attachments: [
      { attachmentId: imageId, name: "screenshot.png", mediaType: "image/png" },
      { attachmentId: pdfId, name: "report.pdf", mediaType: "application/pdf" },
      {
        attachmentId: oversizedId,
        name: "oversized.png",
        mediaType: "image/png",
      },
    ],
  })
})

function engineAnswer(snapshot: EngineSessionSnapshot) {
  return projectEngineSession(snapshot)
    .executionView.entries.flatMap((entry) =>
      entry.kind === "assistant" ? [entry.text] : [],
    )
    .join("\n")
}

async function finishEngineInput(
  rpc: Awaited<ReturnType<typeof start>>,
  sessionId: string,
  text: string,
  requestId: string,
  content?: InputContent,
) {
  expect(
    await rpc.call("engineSession/send", {
      sessionId,
      text,
      requestId,
      ...(content ? { content } : {}),
    }),
  ).toMatchObject({ status: "accepted" })
  return vi.waitFor(async () => {
    const snapshot = await rpc.call("engineSession/read", { sessionId })
    expect(
      snapshot.requests.find((request) => request.requestId === requestId)
        ?.status,
    ).toBe("terminal")
    return snapshot
  })
}

it("forks attached ACP conversations from the selected completed prefix, promotes independently and cancels a running child on parent deletion", async () => {
  let rpc = await start(true, false, undefined, "config")
  if (!app || !root) throw new Error("Expected an in-process application")
  const { project } = await app.projectStore.createProject({
    name: "External side chats",
    roots: [root],
  })
  const main = await rpc.call("engineSession/create", {
    engineId: "fixture",
    requestId: "main",
    projectId: project.id,
  })
  const parentSessionId = main.session.id
  const { cursor: parentCursor } = await rpc.call("engineSession/subscribe", {
    sessionId: parentSessionId,
  })
  const searchSidePrompt = async () =>
    (await rpc.callRaw("workbench/search", {
      searchTerm: "inspect inherited context",
      limit: 20,
    })) as WorkbenchSearchResponse
  const run = async (sessionId: string, text: string, requestId: string) => {
    const sent = await rpc.call("engineSession/send", {
      sessionId,
      text,
      requestId,
    })
    expect(sent.status).toBe("accepted")
    return vi.waitFor(async () => {
      const snapshot = await rpc.call("engineSession/read", { sessionId })
      expect(
        snapshot.requests.find((request) => request.requestId === requestId)
          ?.status,
      ).toBe("terminal")
      return snapshot
    })
  }
  const first = await run(parentSessionId, "early question", "first")
  const throughSeq = first.events.at(-1)?.seq ?? 0
  await run(parentSessionId, "late question", "later")
  const create = () =>
    rpc.call("engineSession/createSideChat", {
      parentSessionId,
      throughSeq,
      requestId: "lazy",
    })
  const [side, concurrent] = await Promise.all([create(), create()])
  const sessionId = side.session.id
  expect(concurrent.session.id).toBe(sessionId)
  expect(side.session.inheritedContext?.summary).toContain("early question")
  expect(side.session.inheritedContext?.summary).not.toContain("late question")
  expect(side.session).toMatchObject({
    projectId: project.id,
    parentSessionId,
    engineId: "fixture",
    placement: "side",
  })
  expect(
    side.events.some(({ event }) => event.type === "input.submitted"),
  ).toBe(false)
  const sent = await run(sessionId, "inspect inherited context", "child")
  const answer = sent.events.find(
    ({ event }) =>
      event.type === "session.update" &&
      event.update.sessionUpdate === "agent_message_chunk",
  )?.event
  expect(answer).toMatchObject({
    update: { content: { text: expect.stringContaining("early question") } },
  })
  expect(
    sent.events
      .filter(({ event }) => event.type === "input.submitted")
      .map(({ event }) => event.type === "input.submitted" && event.text),
  ).toEqual(["inspect inherited context"])
  expect((await rpc.call("engineSession/list", {})).sessions).toMatchObject([
    {
      id: parentSessionId,
      sideChats: [
        {
          id: sessionId,
          title: "inspect inherited context",
          running: false,
          lastTurnStatus: "completed",
          latestCompletionSeq: expect.any(Number),
        },
      ],
    },
  ])
  expect(
    (
      await rpc.call("engineSession/listSideChats", { parentSessionId })
    ).sessions.map((row) => row.id),
  ).toEqual([sessionId])
  expect((await searchSidePrompt()).data).toHaveLength(0)
  const workbench = (await rpc.callRaw("workbench/list", {
    projectId: project.id,
    limit: 20,
  })) as WorkbenchListResponse
  expect(workbench.sessions).toMatchObject([
    {
      id: parentSessionId,
      sideChats: [{ id: sessionId, lastTurnStatus: "completed" }],
    },
  ])
  const completionDelta = rpc.events.find(
    (change) =>
      change.sessionId === parentSessionId &&
      change.session?.sideChats?.some(
        (side) => side.id === sessionId && side.lastTurnStatus === "completed",
      ),
  )
  expect(completionDelta?.seq).toBeGreaterThan(parentCursor)
  expect(rpc.summaries).toContainEqual(
    expect.objectContaining({
      id: parentSessionId,
      revision: completionDelta?.seq,
      sideChats: [expect.objectContaining({ id: sessionId, running: false })],
    }),
  )
  expect(rpc.notifications).toContainEqual({
    sessionId: parentSessionId,
    listChanged: true,
  })
  expect(rpc.completions).toContainEqual(
    expect.objectContaining({
      sessionId,
      parentSessionId,
      engineId: "fixture",
      turnId: sent.requests[0]?.turnId,
    }),
  )
  const promoted = await rpc.call("engineSession/promote", { sessionId })
  expect(promoted.session.parentSessionId).toBeUndefined()
  expect((await searchSidePrompt()).data.map((hit) => hit.session.id)).toEqual([
    sessionId,
  ])
  const other = await rpc.call("engineSession/createSideChat", {
    parentSessionId,
    requestId: "another",
  })
  // The store owns the side session's accepted attachment after draft cleanup.
  if (!app) throw new Error("Missing application")
  const imported = await handleServerControlRequest(app, {
    requestId: "side-image-import",
    type: "import_attachment_bytes",
    sessionId: other.session.id,
    ownerId: "original",
    items: [{ name: "image.png", data: pngImageBytes() }],
  })
  expect(imported.ok).toBe(true)
  const draft = imported.ok ? imported.attachments?.[0] : undefined
  if (!draft) throw new Error("Missing attachment")
  const content = inputFixture([
    { type: "text", text: "Check the image" },
    { type: "image", ...draft },
  ])
  await rpc.call("engineSession/send", {
    sessionId: other.session.id,
    requestId: "image",
    text: "Check the image",
    content,
  })
  const copied = await vi.waitFor(async () => {
    const snapshot = await rpc.call("engineSession/read", {
      sessionId: other.session.id,
    })
    expect(snapshot.requests[0]?.status).toBe("terminal")
    const input = snapshot.events.find(
      ({ event }) => event.type === "input.submitted",
    )?.event
    if (input?.type !== "input.submitted" || !input.content?.attachments[0])
      throw new Error("Missing accepted attachment")
    return input.content.attachments[0].file
  })
  expect(await app.rolloutAssets.read(copied)).toEqual(pngImageBytes())
  socket?.terminate()
  await stopServer?.()
  stopServer = undefined
  await app.close()
  app = undefined
  rpc = await start(true, false, undefined, "config")
  const reopened = rpc.application
  if (!reopened) throw new Error("Missing restarted application")
  expect(await reopened.rolloutAssets.read(copied)).toEqual(pngImageBytes())
  await rpc.call("engineSession/send", {
    sessionId: other.session.id,
    text: "cancel",
    requestId: "pending",
  })
  await rpc.call("engineSession/send", {
    sessionId: parentSessionId,
    text: "cancel",
    requestId: "parent-pending",
  })
  expect(reopened.desktopActivity().tasks).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        sessionId: parentSessionId,
        external: true,
        waiting: false,
      }),
      expect.objectContaining({
        sessionId: other.session.id,
        external: true,
        waiting: false,
      }),
    ]),
  )
  await expect(
    rpc.call("engineSession/delete", {
      sessionId: parentSessionId,
      scope: { sideChatIds: [other.session.id], runningIds: [] },
    }),
  ).rejects.toThrow(/activity or side chats changed/)
  expect(
    await rpc.call("engineSession/delete", { sessionId: parentSessionId }),
  ).toEqual({ deleted: true })
  expect(reopened.desktopActivity().tasks).toEqual([])
  expect(
    (await rpc.call("engineSession/list", {})).sessions.map((row) => row.id),
  ).toEqual([sessionId])
  await expect(reopened.rolloutAssets.read(copied)).rejects.toMatchObject({
    code: "ENOENT",
  })
  await expect(
    rpc.call("engineSession/read", { sessionId: other.session.id }),
  ).rejects.toThrow("not found")
  expect(
    (await rpc.call("engineSession/read", { sessionId })).session
      .inheritedContext?.summary,
  ).toContain("early question")
})

it.each([
  "close-existing",
  "close-unknown",
  "close-error",
])("reconciles an interrupted ACP session through its close capability without replaying a prompt (%s)", async (mode) => {
  let rpc = await start()
  const created = await rpc.call("engineSession/create", {
    engineId: "fixture",
  })
  const sessionId = created.session.id
  await rpc.call("engineSession/send", {
    sessionId,
    text: "cancel",
    requestId: "lost",
  })
  socket?.terminate()
  await stopServer?.()
  stopServer = undefined
  await app?.close()
  app = undefined
  rpc = await start(true, false, undefined, mode)
  const before = await rpc.call("engineSession/read", { sessionId })
  expect(before.requests).toMatchObject([
    { requestId: "lost", status: "unknown" },
  ])
  if (mode === "close-error") {
    await expect(
      rpc.call("engineSession/delete", { sessionId }),
    ).rejects.toThrow("Session close denied")
    expect(
      (await rpc.call("engineSession/read", { sessionId })).requests,
    ).toEqual(before.requests)
  } else {
    expect(await rpc.call("engineSession/delete", { sessionId })).toEqual({
      deleted: true,
    })
    expect((await rpc.call("engineSession/list", {})).sessions).toEqual([])
  }
})
