import { EventEmitter } from "node:events"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { app, type BrowserWindow } from "electron"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { registerVoiceDictation } from "../../src/desktop/voice-dictation.ts"
import type { VoiceDictationEvent } from "../../src/protocol/voice-dictation.ts"

type Request = { sender: unknown; senderFrame: unknown }
const electron = vi.hoisted(() => ({
  handlers: new Map<string, (event: Request, input: unknown) => unknown>(),
  open: vi.fn(),
}))
vi.mock("electron", async () => {
  const { EventEmitter } = await import("node:events")
  return {
    app: new EventEmitter(),
    shell: { openExternal: electron.open },
    ipcMain: {
      handle: electron.handlers.set.bind(electron.handlers),
      removeHandler: electron.handlers.delete.bind(electron.handlers),
    },
  }
})

let directory: string
let window: EventEmitter
// These assertions wait for an actual child process to start and flush its pipes.
const helperWait = { timeout: 4_000 }
beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "yakitori-dictation-"))
  window = new EventEmitter()
})
afterEach(async () => {
  vi.useRealTimers()
  window.emit("closed")
  await rm(directory, { force: true, recursive: true })
  electron.open.mockClear()
})

async function setup() {
  const executable = path.join(directory, "speech")
  await writeFile(
    executable,
    `#!/usr/bin/env node
const { createInterface } = require("node:readline")
const { writeFileSync } = require("node:fs")
let request
const send = value => console.log(JSON.stringify(value))
createInterface({input:process.stdin}).on("line", line => {
  const command = JSON.parse(line)
  if (command.type === "start") {
    request = command
    send({type:"state", state:"recording"})
    if (command.contextualStrings?.includes("malformed")) console.log('{"type":"level","level":2}')
    if (command.contextualStrings?.includes("crash")) process.exit(7)
  } else if (command.type === "stop") {
    if (request.contextualStrings.includes("stalled")) return
    send({type:"transcript", finalText:(request.locale ?? "system") + " " + request.contextualStrings.join(" "), volatileText:""})
    send({type:"state", state:"idle"})
  } else if (command.type === "cancel") {
    send({type:"transcript", finalText:"late transcript", volatileText:""})
  }
}).on("close", () => writeFileSync(__dirname + "/" + request.contextualStrings[0] + ".closed", "EOF"))
`,
    { mode: 0o700 },
  )
  const events: VoiceDictationEvent[] = []
  const origin = "http://127.0.0.1:4142"
  const mainFrame = { url: origin }
  const webContents = Object.assign(new EventEmitter(), {
    mainFrame,
    send: (channel: string, value: VoiceDictationEvent) => {
      if (channel === "yakitori:voice-event") events.push(value)
    },
  })
  registerVoiceDictation(
    Object.assign(window, {
      isDestroyed: () => false,
      webContents,
    }) as unknown as BrowserWindow,
    executable,
    origin,
  )
  const event = { sender: webContents, senderFrame: mainFrame }
  const invoke = (name: string, input: unknown, source: Request = event) => {
    const handler = electron.handlers.get(`yakitori:voice-${name}`)
    if (!handler) throw new Error("No handler")
    return handler(source, input)
  }
  const start = (id: string) =>
    invoke("start", {
      sessionId: id,
      locale: "system",
      contextualStrings: [id],
    })
  const closed = async (id: string) =>
    vi.waitFor(
      async () =>
        expect(
          await readFile(path.join(directory, `${id}.closed`), "utf8"),
        ).toBe("EOF"),
      helperWait,
    )
  return { events, invoke, start, closed, event, mainFrame, webContents }
}

it("delivers the final transcript before idle and closes the helper input", async () => {
  const { events, invoke, closed } = await setup()
  invoke("start", {
    sessionId: "draft",
    locale: "zh-CN",
    contextualStrings: ["Swift", "烤鸡"],
  })
  invoke("stop", "draft")
  await closed("Swift")
  expect(events).toEqual([
    { sessionId: "draft", type: "state", state: "recording" },
    {
      sessionId: "draft",
      type: "transcript",
      finalText: "zh-CN Swift 烤鸡",
      volatileText: "",
    },
    { sessionId: "draft", type: "state", state: "idle" },
  ])
})

it("drops late events and stale cancel requests after an editor starts a new recording", async () => {
  const { events, invoke, start, closed } = await setup()
  start("first")
  invoke("cancel", "first")
  start("second")
  invoke("cancel", "first")
  invoke("stop", "second")
  await Promise.all([closed("first"), closed("second")])
  expect(events).toEqual([
    { sessionId: "second", type: "state", state: "recording" },
    {
      sessionId: "second",
      type: "transcript",
      finalText: "system second",
      volatileText: "",
    },
    { sessionId: "second", type: "state", state: "idle" },
  ])
})

it.each([
  "navigation",
  "crash",
  "quit",
  "close",
])("releases the microphone owner's pipe on %s", async (reason) => {
  const { events, start, closed, webContents } = await setup()
  start("capture")
  await vi.waitFor(() => expect(events).toHaveLength(1), helperWait)
  if (reason === "navigation")
    webContents.emit("did-start-navigation", {
      isMainFrame: true,
      isSameDocument: false,
    })
  if (reason === "crash") webContents.emit("render-process-gone")
  if (reason === "quit") app.emit("will-quit", { preventDefault: vi.fn() })
  if (reason === "close") window.emit("closed")
  await closed("capture")
  expect(events.some((event) => event.type === "transcript")).toBe(false)
})

it.each([
  "crash",
  "malformed",
])("reports a %s helper and allows the next recording", async (reason) => {
  const { events, invoke, start, closed } = await setup()
  start(reason)
  await vi.waitFor(
    () =>
      expect(events.at(-1)).toMatchObject({
        sessionId: reason,
        type: "error",
        code: "helper_unavailable",
      }),
    helperWait,
  )
  start("next")
  invoke("stop", "next")
  await closed("next")
  expect(events.at(-1)).toEqual({
    sessionId: "next",
    type: "state",
    state: "idle",
  })
})

it("unlocks the editor and closes a helper that never sends its final result", async () => {
  const { events, invoke, start, closed } = await setup()
  start("stalled")
  await vi.waitFor(
    () => expect(events.at(-1)).toMatchObject({ state: "recording" }),
    helperWait,
  )
  vi.useFakeTimers()
  invoke("stop", "stalled")
  vi.advanceTimersByTime(60_000)
  vi.useRealTimers()
  expect(events.at(-1)).toMatchObject({
    sessionId: "stalled",
    type: "error",
    code: "recognition_failed",
  })
  await closed("stalled")
  start("next")
  invoke("stop", "next")
  await closed("next")
})

it("accepts only the expected GUI document and fixed privacy panes", async () => {
  const { invoke, event, mainFrame } = await setup()
  expect(() => invoke("start", {}, { ...event, senderFrame: {} })).toThrow(
    "untrusted frame",
  )
  mainFrame.url = "https://untrusted.example/"
  expect(() => invoke("start", {})).toThrow("untrusted origin")
  mainFrame.url = "http://127.0.0.1:4142"
  expect(() => invoke("privacy", "https://untrusted.example")).toThrow(
    "Unknown dictation permission",
  )
  expect(electron.open).not.toHaveBeenCalled()
  invoke("privacy", "speech")
  expect(electron.open).toHaveBeenCalledWith(
    "x-apple.systempreferences:com.apple.preference.security?Privacy_SpeechRecognition",
  )
})
