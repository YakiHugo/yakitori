import { execFile } from "node:child_process"
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { UserAttachment } from "../../src/protocol/asset-types.ts"
import { createUserInput } from "../../src/protocol/user-input.ts"
import { formatInputContext } from "../../src/shared/input-context.ts"
import { createAcpEngine } from "../../src/server/engines/acp/adapter.ts"
import { AcpStdioConnection } from "../../src/server/engines/acp/stdio.ts"
import {
  type EngineAdapter,
  type EngineCatalogObservation,
  type EngineEvent,
  EngineTimeoutError,
} from "../../src/server/engines/engine.ts"
import {
  jpegImageBase64,
  pngImageBase64,
  secondPngImageBase64,
} from "../fixtures/images.ts"

const engines: EngineAdapter[] = []
const fixture = fileURLToPath(
  new URL("../fixtures/acp/agent.mjs", import.meta.url),
)
function engine(mode = "resume", env?: NodeJS.ProcessEnv) {
  const adapter = createAcpEngine({
    id: "fixture",
    command: process.execPath,
    args: [fixture, mode],
    ...(env === undefined ? {} : { env }),
  })
  engines.push(adapter)
  return adapter
}
async function setup(mode?: string) {
  const adapter = engine(mode)
  const binding = await adapter.bind({ appSessionId: "app", cwd: "/tmp" })
  const events: EngineEvent[] = []
  adapter.subscribe(binding, (event) => events.push(event))
  return { adapter, binding, events }
}
afterEach(async () => {
  await Promise.all(engines.splice(0).map((adapter) => adapter.close()))
})

describe("external ACP v1 process boundary", () => {
  it("keeps the binding available when a session close is not acknowledged", async () => {
    const { adapter, binding } = await setup("close-stall")
    await expect(adapter.tryCloseSession(binding, 20)).rejects.toThrow(
      "timed out",
    )
    expect(
      (await adapter.send(binding, { requestId: "continue", text: "hello" }))
        .status,
    ).toBe("accepted")
  })

  it("closes only the target session and leaves a sibling able to complete", async () => {
    const { adapter, binding, events } = await setup("close-ok")
    const sibling = await adapter.bind({ appSessionId: "sibling", cwd: "/tmp" })
    const siblingEvents: EngineEvent[] = []
    adapter.subscribe(sibling, (event) => siblingEvents.push(event))
    const running = await adapter.send(binding, {
      requestId: "running",
      text: "cancel",
    })
    if (running.status !== "accepted") throw new Error(running.reason)
    await expect(adapter.tryCloseSession(binding, 1000)).resolves.toBe(true)
    expect(events).toContainEqual({
      type: "turn.status",
      status: "cancelled",
      turnId: running.turnId,
    })
    expect(() => adapter.subscribe(binding, () => {})).toThrow(
      "Unknown ACP session binding",
    )
    await adapter.send(sibling, { requestId: "continue", text: "hello" })
    await expect
      .poll(() => siblingEvents)
      .toContainEqual(
        expect.objectContaining({ type: "turn.status", status: "completed" }),
      )
  })

  it("acknowledges an already-closed persisted session after restart without resuming it", async () => {
    const { adapter, binding } = await setup("close-unknown")
    await adapter.close()
    const restarted = engine("close-unknown", {
      ACP_CLOSE_SESSION_ID: binding.engineSessionId,
    })
    await expect(restarted.tryCloseSession(binding, 1000)).resolves.toBe(true)
  })

  it("reserves a creation only after initialize is ready to send session/new", async () => {
    const adapter = createAcpEngine({
      id: "fixture",
      command: process.execPath,
      args: [fixture, "rejected-new"],
      resolveEnvironment: async (cwd) => {
        if (cwd === "/missing") throw new Error("Cannot resolve environment")
        return process.env
      },
    })
    engines.push(adapter)
    const recorded: string[] = []
    await expect(
      adapter.bind({
        appSessionId: "before",
        cwd: "/missing",
        recordIntent: () => recorded.push("before"),
      }),
    ).rejects.toThrow("Cannot resolve environment")
    expect(recorded).toEqual([])
    await expect(
      adapter.bind({
        appSessionId: "attempted",
        cwd: "/tmp",
        recordIntent: () => recorded.push("attempted"),
      }),
    ).rejects.toThrow("ACP session/new returned no session ID")
    expect(recorded).toEqual(["attempted"])
  })

  it("negotiates capabilities, streams rich updates, and completes only on terminal response", async () => {
    const { adapter, binding, events } = await setup()
    expect(binding.engineSessionId).toMatch(/^external-session-\d+$/)
    expect(
      events.find((event) => event.type === "session.update")?.update,
    ).not.toHaveProperty("sessionId")
    expect(adapter.capabilities).toEqual({
      resume: true,
      load: false,
      list: true,
      fork: false,
      steer: false,
      queue: false,
      subagents: false,
    })
    const accepted = await adapter.send(binding, {
      requestId: "r1",
      text: "hello",
    })
    expect(accepted.status).toBe("accepted")
    expect(
      await adapter.send(binding, { requestId: "r1", text: "hello" }),
    ).toEqual({ ...accepted, replayed: true })
    await expect
      .poll(() =>
        events.some(
          (event) =>
            event.type === "turn.status" && event.status === "completed",
        ),
      )
      .toBe(true)
    expect(
      events
        .filter((event) => event.type === "turn.status")
        .map((event) => event.status),
    ).toEqual(["accepted", "running", "completed"])
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "session.update",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "first" },
        },
      }),
    )
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "session.update",
        update: expect.objectContaining({ sessionUpdate: "tool_call" }),
      }),
    )
    expect(events.some((event) => event.type === "message.delta")).toBe(false)
  })

  describe("attachment prompts", () => {
    const files = new Map<string, Buffer>()
    function attachment(
      name: string,
      mediaType: Exclude<UserAttachment["mediaType"], `video/${string}`>,
      base64: string,
    ): UserAttachment {
      const bytes = Buffer.from(base64, "base64")
      files.set(name, bytes)
      return {
        name,
        mediaType,
        sizeBytes: bytes.length,
        file: { rolloutId: "app", path: name },
      }
    }
    const red = attachment("red.png", "image/png", pngImageBase64)
    const blue = attachment("blue.png", "image/png", secondPngImageBase64)
    const inline = attachment("old.jpg", "image/jpeg", jpegImageBase64)
    const pdf = attachment("design notes.pdf", "application/pdf", "JVBERg==")

    async function bind(mode: string) {
      const adapter = createAcpEngine({
        id: "fixture",
        command: process.execPath,
        args: [fixture, mode],
        readAttachment: async (file) => {
          const bytes = "path" in file && files.get(file.path)
          if (!bytes) throw new Error("Missing fixture attachment")
          return bytes
        },
      })
      engines.push(adapter)
      const binding = await adapter.bind({ appSessionId: "app", cwd: "/tmp" })
      return { adapter, binding }
    }

    it.each([
      {
        draft: "image-only",
        text: "",
        content: createUserInput("", [red]),
        prompt: [
          { type: "image", mimeType: "image/png", data: pngImageBase64 },
        ],
      },
      {
        draft: "video with only its sampled sheet exposed to the engine",
        text: "",
        content: createUserInput("", [
          {
            name: "clip.mov",
            mediaType: "video/quicktime",
            sizeBytes: 8000,
            file: { rolloutId: "app", path: "clip.mov" },
            durationMs: 4000,
            storyboard: { ...inline, mediaType: "image/jpeg" },
          },
        ]),
        prompt: [
          { type: "text", text: expect.stringMatching(/clip\.mov.*4s.*timestamps/) },
          { type: "image", mimeType: "image/jpeg", data: jpegImageBase64 },
        ],
      },
      {
        draft: "captioned marker-free",
        text: "Compare [Image 1] with these.",
        content: createUserInput("Compare [Image 1] with these.", [blue, red]),
        prompt: [
          { type: "text", text: "Compare [Image 1] with these." },
          { type: "image", mimeType: "image/png", data: secondPngImageBase64 },
          { type: "image", mimeType: "image/png", data: pngImageBase64 },
        ],
      },
      {
        draft: "mixed inline and marker-free",
        text: "Use  and  together.",
        content: createUserInput(
          "Use [Document 3] and [Image 2] together.",
          [red, inline, pdf, blue],
          [
            { startOffset: 4, endOffset: 16, attachmentIndex: 2 },
            { startOffset: 21, endOffset: 30, attachmentIndex: 1 },
          ],
        ),
        prompt: [
          { type: "text", text: "Use " },
          {
            type: "resource",
            resource: {
              uri: "yakitori://attachment/design%20notes.pdf",
              mimeType: "application/pdf",
              blob: "JVBERg==",
            },
          },
          { type: "text", text: " and " },
          { type: "image", mimeType: "image/jpeg", data: jpegImageBase64 },
          { type: "text", text: " together." },
          { type: "image", mimeType: "image/png", data: pngImageBase64 },
          { type: "image", mimeType: "image/png", data: secondPngImageBase64 },
        ],
      },
    ])("sends ordered ACP blocks for a $draft draft", async ({
      text,
      content,
      prompt,
    }) => {
      const { adapter, binding } = await bind("config")
      const request = vi.spyOn(AcpStdioConnection.prototype, "request")
      const events: EngineEvent[] = []
      adapter.subscribe(binding, (event) => events.push(event))
      const sent = await adapter.send(binding, {
        requestId: "pictures",
        text,
        content,
      })
      expect(sent.status).toBe("accepted")
      expect(request).toHaveBeenCalledWith("session/prompt", {
        sessionId: binding.engineSessionId,
        prompt,
      })
      await expect
        .poll(() => events)
        .toContainEqual(
          expect.objectContaining({ type: "turn.status", status: "completed" }),
        )
    })

    it("sends quoted excerpts and annotations as structured text blocks even without embeddedContext", async () => {
      const { adapter, binding } = await bind("resume")
      const request = vi.spyOn(AcpStdioConnection.prototype, "request")
      const events: EngineEvent[] = []
      adapter.subscribe(binding, (event) => events.push(event))
      const references = [
        {
          id: "excerpt_1",
          text: "quoted snippet",
          comment: "Is this necessary?",
          source: { kind: "file" as const, label: "README.md", path: "README.md" },
        },
      ]
      const sent = await adapter.send(binding, {
        requestId: "quoted",
        text: "Check this",
        content: createUserInput("Check this", [], [], references),
      })
      expect(sent.status).toBe("accepted")
      expect(request).toHaveBeenCalledWith("session/prompt", {
        sessionId: binding.engineSessionId,
        prompt: [
          { type: "text", text: "Check this" },
          { type: "text", text: formatInputContext(references) },
        ],
      })
      await expect
        .poll(() => events)
        .toContainEqual(
          expect.objectContaining({ type: "turn.status", status: "completed" }),
        )
    })

    it.each([
      {
        item: "unsupported picture",
        mode: "resume",
        file: red,
        reason: "This engine does not accept images.",
      },
      {
        item: "unsupported PDF",
        mode: "resume",
        file: pdf,
        reason: "This engine does not accept attached documents.",
      },
      {
        item: "remote picture",
        mode: "config",
        file: { ...red, file: { url: "https://example.test/red.png" } },
        reason: "The attached file is unavailable to the external engine.",
      },
    ])("rejects an unbound $item with accompanying text", async ({
      mode,
      file,
      reason,
    }) => {
      const { adapter, binding } = await bind(mode)
      const text = "Review this"
      await expect(
        adapter.send(binding, {
          requestId: "file",
          text,
          content: createUserInput(text, [file]),
        }),
      ).resolves.toEqual({ status: "rejected", reason })
    })
  })

  it("preserves opaque permission choices and sends the selected option back", async () => {
    const { adapter, binding, events } = await setup()
    await adapter.send(binding, { requestId: "r1", text: "permission" })
    await expect
      .poll(() => events.some((event) => event.type === "permission.requested"))
      .toBe(true)
    const permission = events.find(
      (event) => event.type === "permission.requested",
    )
    expect(permission?.type).toBe("permission.requested")
    if (permission?.type !== "permission.requested")
      throw new Error("Missing permission")
    expect(permission.toolCall).toMatchObject({
      rawInput: { command: "echo fixture" },
    })
    expect(permission.options[0]).toEqual({
      id: "opaque:allow/once",
      label: "Allow this",
      kind: "allow_once",
    })
    expect(
      await adapter.respondPermission(binding, {
        requestId: permission.requestId,
        optionId: "allow",
      }),
    ).toBe(false)
    expect(
      await adapter.respondPermission(binding, {
        requestId: permission.requestId,
        optionId: "opaque:allow/once",
      }),
    ).toBe(true)
    await expect
      .poll(() =>
        events.some(
          (event) =>
            event.type === "turn.status" && event.status === "completed",
        ),
      )
      .toBe(true)
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "session.update",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "opaque:allow/once" },
        },
      }),
    )
  })

  it("keeps sessions in their own project processes when a peer disconnects", async () => {
    const adapter = engine("isolated")
    const dirs = await Promise.all(
      ["one", "two"].map((suffix) =>
        mkdtemp(join(tmpdir(), `yakitori-acp-${suffix}-`)),
      ),
    )
    try {
      const [a, b] = await Promise.all(
        dirs.map((cwd, i) => adapter.bind({ appSessionId: String(i), cwd })),
      )
      if (!a || !b) throw new Error("Missing isolated session")
      const first: EngineEvent[] = []
      const second: EngineEvent[] = []
      adapter.subscribe(a, (event) => first.push(event))
      adapter.subscribe(b, (event) => second.push(event))
      await adapter.send(b, { requestId: "permission", text: "permission" })
      await expect
        .poll(() =>
          second.some((event) => event.type === "permission.requested"),
        )
        .toBe(true)
      await adapter.send(a, { requestId: "a", text: "die" })
      await expect
        .poll(() =>
          first.some(
            (event) =>
              event.type === "turn.status" && event.status === "disconnected",
          ),
        )
        .toBe(true)
      const permission = second.find(
        (event) => event.type === "permission.requested",
      )
      if (!permission) throw new Error("Lost second session permission")
      expect(
        await adapter.respondPermission(b, {
          requestId: permission.requestId,
          optionId: "opaque:allow/once",
        }),
      ).toBe(true)
      await expect
        .poll(() =>
          second.some(
            (event) =>
              event.type === "turn.status" && event.status === "completed",
          ),
        )
        .toBe(true)
      await adapter.send(b, { requestId: "cwd", text: "who" })
      const cwd = await realpath(b.cwd)
      await expect
        .poll(() => second)
        .toContainEqual(
          expect.objectContaining({
            type: "session.update",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: cwd },
            },
          }),
        )
    } finally {
      await adapter.close()
      await Promise.all(
        dirs.map((dir) => rm(dir, { recursive: true, force: true })),
      )
    }
  })

  it("keeps unsolicited permissions actionable during a later foreground prompt", async () => {
    const { adapter, binding, events } = await setup()
    const original = await adapter.send(binding, {
      requestId: "original",
      text: "background",
    })
    if (original.status !== "accepted") throw new Error("Missing original turn")
    await expect
      .poll(() => events.some((event) => event.type === "permission.requested"))
      .toBe(true)
    const permission = events.find(
      (event) => event.type === "permission.requested",
    )
    if (!permission) throw new Error("Missing background permission")
    expect(permission.turnId).not.toBe(original.turnId)
    const terminal = events.findIndex(
      (event) => event.type === "turn.status" && event.status === "completed",
    )
    expect(terminal).toBeGreaterThan(-1)
    expect(events.slice(terminal + 1)).toEqual([
      { type: "turn.background", turnId: permission.turnId },
      expect.objectContaining({
        type: "session.update",
        turnId: permission.turnId,
        update: expect.objectContaining({
          sessionUpdate: "agent_message_chunk",
        }),
      }),
      expect.objectContaining({
        type: "session.update",
        turnId: permission.turnId,
        update: expect.objectContaining({ sessionUpdate: "tool_call" }),
      }),
      permission,
    ])
    const active = await adapter.send(binding, {
      requestId: "new",
      text: "cancel",
    })
    if (active.status !== "accepted")
      throw new Error("Background activity blocked the foreground")
    await adapter.cancel(binding, active.turnId)
    expect(
      await adapter.respondPermission(binding, {
        requestId: permission.requestId,
        turnId: active.turnId,
        optionId: "allow-late",
      }),
    ).toBe(false)
    expect(
      await adapter.respondPermission(binding, {
        requestId: permission.requestId,
        turnId: permission.turnId,
        optionId: "allow-late",
      }),
    ).toBe(true)
    await expect
      .poll(() => events)
      .toContainEqual({
        type: "session.update",
        turnId: permission.turnId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "late",
          status: "completed",
        },
      })
    await expect
      .poll(() =>
        events.some(
          (event) =>
            event.type === "turn.status" &&
            event.turnId === active.turnId &&
            event.status === "cancelled",
        ),
      )
      .toBe(true)
  })

  it("routes identified background chunks across a foreground response", async () => {
    const { adapter, binding, events } = await setup()
    await adapter.send(binding, { requestId: "wake", text: "wake" })
    await expect
      .poll(() =>
        events.some(
          (event) =>
            event.type === "session.update" &&
            event.update.messageId === "scheduled-thought",
        ),
      )
      .toBe(true)
    const background = events.find((event) => event.type === "turn.background")
    if (!background) throw new Error("Missing background turn")
    const next = await adapter.send(binding, {
      requestId: "overlap",
      text: "overlap",
    })
    if (next.status !== "accepted") throw new Error("Missing foreground turn")
    await expect
      .poll(() =>
        events.some(
          (event) =>
            event.type === "turn.status" &&
            event.turnId === next.turnId &&
            event.status === "completed",
        ),
      )
      .toBe(true)
    const chunks = events.flatMap((event) =>
      event.type === "session.update" &&
      (event.update.sessionUpdate === "agent_message_chunk" ||
        event.update.sessionUpdate === "agent_thought_chunk")
        ? [[event.turnId, event.update.content]]
        : [],
    )
    expect(chunks).toEqual([
      [background.turnId, { type: "text", text: "Morning" }],
      [background.turnId, { type: "text", text: "Considering" }],
      [next.turnId, { type: "text", text: "Here" }],
      [background.turnId, { type: "text", text: " update" }],
      [background.turnId, { type: "text", text: " details" }],
      [next.turnId, { type: "text", text: " you go" }],
    ])
  })

  it("reaps a failed session/new and releases its app binding for a retry", async () => {
    let stderr = ""
    const adapter = createAcpEngine({
      id: "fixture",
      command: process.execPath,
      args: [fixture, "rejected-new"],
      onStderr: (chunk) => {
        stderr += chunk
      },
    })
    engines.push(adapter)
    await expect(
      adapter.bind({ appSessionId: "retry", cwd: "/tmp" }),
    ).rejects.toThrow("no session ID")
    const child = /child (\d+)\n/.exec(stderr)
    if (!child) throw new Error("Missing failed process ID")
    expect(() => process.kill(Number(child[1]), 0)).toThrow(
      expect.objectContaining({ code: "ESRCH" }),
    )
    await expect(
      adapter.bind({
        appSessionId: "retry",
        engineSessionId: "existing",
        cwd: "/tmp",
      }),
    ).resolves.toMatchObject({
      appSessionId: "retry",
      engineSessionId: "existing",
    })
  })

  it("times out a stalled session/new, reaps its child process, and releases the binding", async () => {
    let stderr = ""
    const adapter = createAcpEngine({
      id: "fixture",
      command: process.execPath,
      args: [fixture, "stall-new"],
      sessionTimeoutMs: 100,
      onStderr: (chunk) => {
        stderr += chunk
      },
    })
    engines.push(adapter)
    await expect(
      adapter.bind({ appSessionId: "stalled-new", cwd: "/tmp" }),
    ).rejects.toThrow(EngineTimeoutError)
    const child = /child (\d+)\n/.exec(stderr)
    if (!child) throw new Error("Missing stalled process ID")
    expect(() => process.kill(Number(child[1]), 0)).toThrow(
      expect.objectContaining({ code: "ESRCH" }),
    )
    await expect(
      adapter.bind({
        appSessionId: "stalled-new",
        engineSessionId: "existing",
        cwd: "/tmp",
      }),
    ).resolves.toMatchObject({
      appSessionId: "stalled-new",
      engineSessionId: "existing",
    })
  })

  it("times out a stalled configure request and closes the wedged connection", async () => {
    let stderr = ""
    const adapter = createAcpEngine({
      id: "fixture",
      command: process.execPath,
      args: [fixture, "stall-config"],
      configureTimeoutMs: 100,
      onStderr: (chunk) => {
        stderr += chunk
      },
    })
    engines.push(adapter)
    const binding = await adapter.bind({
      appSessionId: "stalled-config",
      cwd: "/tmp",
    })
    await expect(
      adapter.configure(binding, "thought_level", "deep"),
    ).rejects.toThrow(EngineTimeoutError)
    const child = /child (\d+)\n/.exec(stderr)
    if (!child) throw new Error("Missing stalled configure process ID")
    expect(() => process.kill(Number(child[1]), 0)).toThrow(
      expect.objectContaining({ code: "ESRCH" }),
    )
    expect(adapter.isConnected(binding)).toBe(false)
  })

  it("closes pending background permissions when their connection disappears", async () => {
    const { adapter, binding, events } = await setup()
    await adapter.send(binding, { requestId: "original", text: "background" })
    await expect
      .poll(() => events.some((event) => event.type === "permission.requested"))
      .toBe(true)
    const permission = events.find(
      (event) => event.type === "permission.requested",
    )
    if (!permission) throw new Error("Missing background permission")
    await adapter.send(binding, { requestId: "disconnect", text: "die" })
    await expect
      .poll(() => events)
      .toContainEqual(
        expect.objectContaining({
          type: "turn.status",
          turnId: permission.turnId,
          status: "disconnected",
        }),
      )
    expect(
      await adapter.respondPermission(binding, {
        requestId: permission.requestId,
        optionId: "allow-late",
      }),
    ).toBe(false)
  })

  it.each([
    "cancel",
    "cancel-permission",
  ])("keeps %s active through tail updates and cancels pending permissions", async (text) => {
    const { adapter, binding, events } = await setup()
    const accepted = await adapter.send(binding, { requestId: "r1", text })
    if (accepted.status !== "accepted") throw new Error("Not accepted")
    await expect
      .poll(() =>
        events.some(
          (event) =>
            event.type === "session.update" &&
            event.update.sessionUpdate === "agent_message_chunk",
        ),
      )
      .toBe(true)
    expect(await adapter.cancel(binding, accepted.turnId)).toEqual({
      status: "requested",
    })
    expect(
      await adapter.send(binding, { requestId: "r2", text: "too early" }),
    ).toMatchObject({ status: "rejected" })
    expect(
      events.some(
        (event) => event.type === "turn.status" && event.status === "cancelled",
      ),
    ).toBe(false)
    await expect
      .poll(() =>
        events.some(
          (event) =>
            event.type === "turn.status" && event.status === "cancelled",
        ),
      )
      .toBe(true)
    const tail = events.findIndex(
      (event) =>
        event.type === "session.update" &&
        event.update.sessionUpdate === "agent_message_chunk" &&
        JSON.stringify(event.update.content) ===
          JSON.stringify({ type: "text", text: "cancellation tail" }),
    )
    const terminal = events.findIndex(
      (event) => event.type === "turn.status" && event.status === "cancelled",
    )
    expect(tail).toBeGreaterThan(-1)
    expect(terminal).toBeGreaterThan(tail)
    expect(await adapter.cancel(binding, accepted.turnId)).toEqual({
      status: "not_running",
    })
  })

  it("publishes only completed history loads across reconnect failures and retries", async () => {
    const failures = ["", "error", "eof", ""]
    const adapter = createAcpEngine({
      id: "fixture",
      command: process.execPath,
      args: [fixture, "load"],
      resolveEnvironment: async () => ({ ACP_LOAD_FAILURE: failures.shift() }),
    })
    engines.push(adapter)
    const input = {
      appSessionId: "app",
      engineSessionId: "history",
      cwd: "/tmp",
    }
    const binding = await adapter.attachSession(input)
    const events: EngineEvent[] = []
    adapter.subscribe(binding, (event) => events.push(event))
    await adapter.send(binding, { requestId: "disconnect", text: "die" })
    await expect
      .poll(() => events)
      .toContainEqual(expect.objectContaining({ status: "disconnected" }))
    await expect(adapter.bind(input)).rejects.toThrow("Load failed")
    await expect(adapter.bind(input)).rejects.toThrow("ACP process")
    await adapter.bind(input)
    expect(
      events.flatMap((event) =>
        event.type === "session.update" && event.replayed
          ? [event.update.content]
          : [],
      ),
    ).toEqual([
      { type: "text", text: "replayed history" },
      { type: "text", text: "replayed history" },
    ])
  })

  it.each([
    "resume",
    "load",
  ])("reconnects using only negotiated %s capability without resending unknown prompts", async (mode) => {
    const { adapter, binding, events } = await setup(mode)
    const accepted = await adapter.send(binding, {
      requestId: "r1",
      text: "die",
    })
    await expect
      .poll(() =>
        events.some(
          (event) =>
            event.type === "turn.status" && event.status === "disconnected",
        ),
      )
      .toBe(true)
    expect(
      await adapter.bind({
        appSessionId: "app",
        engineSessionId: binding.engineSessionId,
        cwd: "/tmp",
      }),
    ).toEqual(binding)
    expect(
      await adapter.send(binding, { requestId: "r1", text: "die" }),
    ).toEqual({ ...accepted, replayed: true })
    if (mode === "load")
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "session.update",
          update: expect.objectContaining({
            content: { type: "text", text: "replayed history" },
          }),
        }),
      )
    expect(
      await adapter.send(binding, { requestId: "r2", text: "new turn" }),
    ).toMatchObject({ status: "accepted" })
    await expect
      .poll(() =>
        events.some(
          (event) =>
            event.type === "turn.status" && event.status === "completed",
        ),
      )
      .toBe(true)
  })

  it("browses engine-owned history by cwd and opaque continuation without opening a conversation", async () => {
    const adapter = engine("history")
    const cwd = await realpath(process.cwd())
    const first = await adapter.listSessions({ cwd })
    expect(first).toEqual({
      historyAccess: "load",
      sessions: [
        {
          engineSessionId: "fixture:history/first",
          cwd,
          title: "History notes",
          updatedAt: "2026-11-29T10:00:00Z",
        },
      ],
      nextCursor: "page:2/+==",
    })
    const cursor = first.nextCursor
    if (cursor === undefined) throw new Error("Expected another history page")
    expect(await adapter.listSessions({ cwd, cursor })).toEqual({
      historyAccess: "load",
      sessions: [
        {
          engineSessionId: "fixture:history/second",
          cwd,
          title: "Older history",
        },
      ],
    })
    expect(await adapter.listSessions({ cwd: join(cwd, "another") })).toEqual({
      historyAccess: "load",
      sessions: [],
    })
    await expect(adapter.listSessions({ cursor: "expired" })).rejects.toThrow(
      "Unknown history cursor",
    )
  })

  it.each([
    "history",
    "resume",
  ])("takes over an existing %s conversation and sends to its original remote identity", async (mode) => {
    const adapter = engine(mode)
    const input = {
      appSessionId: "imported",
      engineSessionId: "fixture:history/first",
      cwd: "/tmp",
    }
    const binding = await adapter.attachSession(input)
    expect(binding).toEqual({ ...input, engineId: "fixture" })
    const events: EngineEvent[] = []
    adapter.subscribe(binding, (event) => events.push(event))
    const replayed = events.filter(
      (event) => event.type === "session.update" && event.replayed,
    )
    if (mode === "history") {
      expect(replayed).toMatchObject([
        {
          update: {
            sessionUpdate: "user_message_chunk",
            content: { text: "Earlier historical question" },
          },
        },
        {
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { text: "Saved history reply" },
          },
        },
      ])
    } else expect(replayed).toEqual([])
    expect(
      await adapter.send(binding, {
        requestId: "followup",
        text: "continue history",
      }),
    ).toMatchObject({ status: "accepted" })
    await expect
      .poll(() => events)
      .toContainEqual(
        expect.objectContaining({
          type: "session.update",
          update: expect.objectContaining({
            content: { type: "text", text: "Continued original history" },
          }),
        }),
      )
    // Once local observation exists, reconnection prefers a lightweight resume.
    await adapter.releaseBinding(binding)
    const reopened = await adapter.bind(input)
    const reconnect: EngineEvent[] = []
    adapter.subscribe(reopened, (event) => reconnect.push(event))
    expect(
      reconnect.filter(
        (event) => event.type === "session.update" && event.replayed,
      ),
    ).toEqual([])
  })

  it("rejects missing and unknown remote identities without creating a replacement conversation", async () => {
    const adapter = engine("history")
    const input = { appSessionId: "local", cwd: "/tmp" }
    await expect(
      adapter.attachSession({ ...input, engineSessionId: "" }),
    ).rejects.toThrow("Missing external session ID")
    await expect(
      adapter.attachSession({ ...input, engineSessionId: "missing" }),
    ).rejects.toThrow("Unknown historical session")
    const valid = await adapter.attachSession({
      ...input,
      engineSessionId: "fixture:history/first",
    })
    expect(valid.engineSessionId).toBe("fixture:history/first")
  })

  it("settles a pending catalog read and releases its child during shutdown", async () => {
    const pending = Promise.withResolvers<number>()
    const adapter = createAcpEngine({
      id: "fixture",
      command: process.execPath,
      args: [fixture, "catalog-hang"],
      onStderr: (text) => {
        const match = /catalog pending (\d+)/u.exec(text)
        if (match) pending.resolve(Number(match[1]))
      },
    })
    engines.push(adapter)
    const rejected = expect(adapter.listSessions({})).rejects.toThrow(
      "ACP connection closed",
    )
    const pid = await pending.promise
    await adapter.close()
    await rejected
    expect(() => process.kill(pid, 0)).toThrow()
  })

  it("rejects unsupported reconnection and incompatible protocol versions", async () => {
    const adapter = engine("none")
    await expect(
      adapter.bind({
        appSessionId: "app",
        engineSessionId: "previous",
        cwd: "/tmp",
      }),
    ).rejects.toThrow("no session resume/load")
    await expect(engine("v2").connect()).rejects.toThrow(
      "does not support ACP v1",
    )
  })

  it("rejects callbacks it did not advertise", async () => {
    const { adapter, binding, events } = await setup()
    await adapter.send(binding, { requestId: "r1", text: "callbacks" })
    await expect
      .poll(() =>
        events.some(
          (event) =>
            event.type === "turn.status" && event.status === "completed",
        ),
      )
      .toBe(true)
  })

  it("malformed agent output fails the transport and ends the active turn as disconnected", async () => {
    const { adapter, binding, events } = await setup()
    await adapter.send(binding, { requestId: "r1", text: "malformed" })
    await expect
      .poll(() =>
        events.some(
          (event) =>
            event.type === "turn.status" && event.status === "disconnected",
        ),
      )
      .toBe(true)
    expect(
      events.some(
        (event) => event.type === "turn.status" && event.status === "completed",
      ),
    ).toBe(false)
  })
  it("shares concurrent binding and retains metadata delivered before session/new returns", async () => {
    const adapter = engine()
    const bindings = await Promise.all([
      adapter.bind({ appSessionId: "app", cwd: "/tmp" }),
      adapter.bind({ appSessionId: "app", cwd: "/tmp" }),
    ])
    expect(bindings[0]).toEqual(bindings[1])
    const events: EngineEvent[] = []
    if (!bindings[0]) throw new Error("Missing binding")
    adapter.subscribe(bindings[0], (event) => events.push(event))
    expect(events).toContainEqual({
      type: "session.update",
      update: {
        sessionUpdate: "available_commands_update",
        availableCommands: [],
      },
    })
  })

  it("shuts down an active child without declaring cancellation or success", async () => {
    const { adapter, binding, events } = await setup()
    await adapter.send(binding, { requestId: "r1", text: "cancel" })
    await adapter.close()
    expect(
      events
        .filter((event) => event.type === "turn.status")
        .map((event) => event.status),
    ).toEqual(["accepted", "running", "disconnected"])
    expect(
      await adapter.send(binding, { requestId: "r2", text: "hello" }),
    ).toMatchObject({ status: "rejected" })
  })

  it.skipIf(process.platform === "win32")(
    "waits for the owned process group after a permission-denied liveness probe",
    async () => {
      let stderr = ""
      let childPid: number | undefined
      const adapter = createAcpEngine({
        id: "fixture",
        command: process.execPath,
        args: [
          "--input-type=module",
          "-e",
          `process.on("SIGTERM", () => {}); setInterval(() => {}, 1000); process.stderr.write(String(process.pid) + "\\n"); await import(${JSON.stringify(fixture)});`,
        ],
        onStderr: (text) => {
          stderr += text
          const match = /^(\d+)\n/.exec(stderr)
          if (match) childPid = Number(match[1])
        },
      })
      engines.push(adapter)
      await adapter.bind({ appSessionId: "owned-group", cwd: "/tmp" })
      await expect.poll(() => childPid).toBeTypeOf("number")
      if (childPid === undefined) throw new Error("Missing child process ID")
      const pid = childPid
      const kill = process.kill
      let injected = false
      const probe = vi
        .spyOn(process, "kill")
        .mockImplementation((target, signal) => {
          if (target === -pid && signal === 0 && !injected) {
            injected = true
            throw Object.assign(new Error("kill EPERM"), { code: "EPERM" })
          }
          return kill(target, signal)
        })
      try {
        await expect(adapter.close()).resolves.toBeUndefined()
        expect(injected).toBe(true)
        for (const target of [pid, -pid])
          await expect
            .poll(() => {
              try {
                kill(target, 0)
              } catch (error) {
                return error
              }
            })
            .toMatchObject({ code: "ESRCH" })
      } finally {
        probe.mockRestore()
        try {
          kill(-pid, "SIGKILL")
        } catch (error) {
          expect(error).toMatchObject({ code: "ESRCH" })
        }
        await adapter.close()
      }
    },
  )

  it.skipIf(process.platform === "win32").each(["SIGTERM", "SIGKILL"])(
    "releases inherited pipes and stops signaling when delivery of %s is denied",
    async (denied) => {
      const ready = Promise.withResolvers<number>()
      const connection = new AcpStdioConnection(
        {
          command: process.execPath,
          args: [
            "-e",
            'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000); process.stderr.write(String(process.pid));',
          ],
        },
        {
          notification() {},
          request: async () => ({}),
          disconnected() {},
          stderr: (text) => ready.resolve(Number(text)),
        },
      )
      const pid = await ready.promise
      const kill = process.kill
      let deniedSignals = 0
      const mock = vi
        .spyOn(process, "kill")
        .mockImplementation((target, signal) => {
          if (target === -pid && signal === denied) {
            deniedSignals++
            throw Object.assign(new Error("kill EPERM"), { code: "EPERM" })
          }
          return kill(target, signal)
        })
      try {
        await Promise.all([connection.close(), connection.close()])
        expect(deniedSignals).toBe(1)
      } finally {
        mock.mockRestore()
        kill(pid, "SIGKILL")
      }
    },
  )

  it("does not treat an empty prompt response as a completed turn", async () => {
    const { adapter, binding, events } = await setup()
    await adapter.send(binding, { requestId: "r1", text: "invalid-stop" })
    await expect
      .poll(() =>
        events.some(
          (event) => event.type === "turn.status" && event.status === "failed",
        ),
      )
      .toBe(true)
    expect(
      events.some(
        (event) => event.type === "turn.status" && event.status === "completed",
      ),
    ).toBe(false)
  })
  it("reassembles partial UTF-8 frames before interpreting notifications", async () => {
    const { adapter, binding, events } = await setup()
    await adapter.send(binding, { requestId: "r1", text: "partial" })
    await expect
      .poll(() =>
        events.some(
          (event) =>
            event.type === "turn.status" && event.status === "completed",
        ),
      )
      .toBe(true)
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "session.update",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "partial: 焼き鳥" },
        },
      }),
    )
  })
  it("loads through Node's production strip-only TypeScript runtime", async () => {
    const source = fileURLToPath(
      new URL("../../src/server/engines/acp/adapter.ts", import.meta.url),
    )
    await expect(
      promisify(execFile)(process.execPath, [
        "-e",
        `import(${JSON.stringify(source)})`,
      ]),
    ).resolves.toMatchObject({ stderr: "" })
  })

  it("rejects duplicate external session ownership including concurrent binds", async () => {
    const adapter = engine()
    const settled = await Promise.allSettled([
      adapter.bind({
        appSessionId: "a",
        engineSessionId: "shared",
        cwd: "/tmp",
      }),
      adapter.bind({
        appSessionId: "b",
        engineSessionId: "shared",
        cwd: "/tmp",
      }),
    ])
    expect(
      settled.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1)
    expect(
      settled.filter((result) => result.status === "rejected"),
    ).toHaveLength(1)
    const existing = await adapter.bind({
      appSessionId: "a",
      engineSessionId: "shared",
      cwd: "/tmp",
    })
    expect(existing.appSessionId).toBe("a")
    await expect(
      adapter.bind({
        appSessionId: "c",
        engineSessionId: "shared",
        cwd: "/tmp",
      }),
    ).rejects.toThrow("already bound")
  })

  it.skipIf(process.platform === "win32").each(["inherit", "ignore"])(
    "disconnects on leader exit and kills TERM-resistant descendants with %s pipes",
    async (pipes) => {
      const directory = await mkdtemp(
        join(tmpdir(), "yakitori-acp-descendant-"),
      )
      const heartbeat = join(directory, "heartbeat")
      const { adapter, binding, events } = await setup()
      try {
        await adapter.send(binding, {
          requestId: "r1",
          text: `descendant:${pipes}:${heartbeat}`,
        })
        await expect
          .poll(
            () =>
              events.some(
                (event) =>
                  event.type === "turn.status" &&
                  event.status === "disconnected",
              ),
            { timeout: 800 },
          )
          .toBe(true)
        await Promise.race([
          adapter.close(),
          new Promise((_, reject) =>
            setTimeout(
              () => reject(new Error("Owned group cleanup stalled")),
              2500,
            ),
          ),
        ])
        const stopped = await readFile(heartbeat, "utf8")
        await new Promise((resolve) => setTimeout(resolve, 150))
        expect(await readFile(heartbeat, "utf8")).toBe(stopped)
      } finally {
        await adapter.close()
        await rm(directory, { recursive: true, force: true })
      }
    },
  )
  it("rejects unready Antigravity bind, probe, and reconnect without models and preserves observed catalog", async () => {
    const root = await mkdtemp(join(tmpdir(), "yakitori-acp-unready-"))
    const trace = join(root, "trace.jsonl")
    const modeOnlyFile = join(root, "mode-only")
    await writeFile(modeOnlyFile, "1")
    const observed: EngineCatalogObservation[] = []
    const adapter = createAcpEngine({
      id: "antigravity",
      command: process.execPath,
      args: [
        fileURLToPath(
          new URL("../fixtures/acp/catalog-session.mjs", import.meta.url),
        ),
      ],
      env: {
        ACP_CATALOG_TRACE: trace,
        ACP_CATALOG_MODE_ONLY_FILE: modeOnlyFile,
      },
      observeCatalog: () => (catalog) => {
        observed.push(catalog)
      },
    })
    engines.push(adapter)
    try {
      await expect(adapter.probeCatalog({ sweepModels: true })).rejects.toThrow(
        "initializing its model list",
      )
      await expect(
        adapter.bind({ appSessionId: "app-unready", cwd: root }),
      ).rejects.toThrow("initializing its model list")
      expect(observed).toEqual([])
      const frames = (await readFile(trace, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)[0])
      expect(frames).toEqual([
        "initialize",
        "session/new",
        "session/close",
        "session/delete",
        "initialize",
        "session/new",
        "session/close",
        "session/delete",
      ])

      // Once ready, binding succeeds. A same-adapter reconnect whose resume
      // sends a mode-only update fails without overwriting [model] controls or
      // leaking events into the subscribed journal.
      await rm(modeOnlyFile)
      const binding = await adapter.bind({
        appSessionId: "app-ready",
        cwd: root,
      })
      const events: EngineEvent[] = []
      adapter.subscribe(binding, (event) => events.push(event))
      expect(observed.at(-1)?.controls?.some((c) => c.id === "model")).toBe(
        true,
      )
      await adapter.send(binding, {
        requestId: "disconnect-first",
        text: "disconnect",
      })
      await expect.poll(() => !adapter.isConnected(binding)).toBe(true)
      const beforeReconnectEvents = events.length
      const controlsBeforeReconnect = adapter.configControls(binding)
      expect(controlsBeforeReconnect.some((c) => c.id === "model")).toBe(true)
      await writeFile(modeOnlyFile, "1")
      await expect(
        adapter.bind({
          appSessionId: "app-ready",
          engineSessionId: binding.engineSessionId,
          cwd: root,
        }),
      ).rejects.toThrow("initializing its model list")
      expect(adapter.isConnected(binding)).toBe(false)
      expect(events).toHaveLength(beforeReconnectEvents)
      expect(adapter.configControls(binding)).toEqual(controlsBeforeReconnect)
      await rm(modeOnlyFile)
      const resumed = await adapter.bind({
        appSessionId: "app-ready",
        engineSessionId: binding.engineSessionId,
        cwd: root,
      })
      expect(adapter.isConnected(resumed)).toBe(true)
      expect(adapter.configControls(resumed).some((c) => c.id === "model")).toBe(
        true,
      )

      // A mid-session partial update without a model control does not publish
      // degraded controls to the global catalog.
      const beforeDrop = observed.length
      await adapter.send(resumed, {
        requestId: "drop",
        text: "drop-model",
      })
      await expect
        .poll(() =>
          events.some(
            (event) =>
              event.type === "turn.status" && event.status === "completed",
          ),
        )
        .toBe(true)
      expect(observed.length).toBeGreaterThan(beforeDrop)
      expect(observed.at(-1)?.controls).toBeUndefined()

      // session/load advertising models exclusively through a pre-response
      // config_option_update notification preserves the model control.
      const loaded = await adapter.attachSession({
        appSessionId: "app-loaded",
        engineSessionId: "loaded-remote",
        cwd: root,
      })
      expect(adapter.configControls(loaded).some((c) => c.id === "model")).toBe(
        true,
      )
      const loadedEvents: EngineEvent[] = []
      adapter.subscribe(loaded, (event) => loadedEvents.push(event))
      expect(loadedEvents).toContainEqual(
        expect.objectContaining({
          type: "session.update",
          update: expect.objectContaining({
            sessionUpdate: "session_initialized",
            configOptions: expect.arrayContaining([
              expect.objectContaining({ id: "model" }),
            ]),
          }),
        }),
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("fences in-flight binding and never reopens after explicit shutdown", async () => {
    const adapter = engine()
    const binding = adapter.bind({ appSessionId: "app", cwd: "/tmp" })
    const rejected = expect(binding).rejects.toThrow(/closed/)
    await adapter.close()
    await rejected
    await expect(adapter.connect()).rejects.toThrow("closed")
    await expect(
      adapter.bind({ appSessionId: "new", cwd: "/tmp" }),
    ).rejects.toThrow("closed")
  })
})
