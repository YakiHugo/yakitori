import { type ChildProcessByStdio, spawn } from "node:child_process"
import { createInterface, type Interface } from "node:readline"
import type { Readable, Writable } from "node:stream"
import { app, type BrowserWindow, ipcMain, shell } from "electron"
import type {
  VoiceDictationEvent,
  VoiceDictationMode,
  VoiceDictationStart,
  VoiceHelperEvent,
} from "../protocol/voice-dictation.ts"
import { requireTrustedSender } from "./resource-opener.ts"

// Once capture has ended, a recognizer that never delivers its terminal
// callback would keep the editor locked. Allow time to decode the buffered tail.
const finalizationTimeoutMs = 15_000
// Keep a warm speech helper alive across short gaps between dictations to avoid
// paying LaunchServices relaunch latency on every recording.
const defaultIdleTimeoutMs = 5 * 60 * 1000

export type VoiceDictationOptions = Readonly<{
  idleTimeoutMs?: number
}>

type HelperProcess = {
  child: ChildProcessByStdio<Writable, Readable, null>
  lines: Interface
  idleTimer: NodeJS.Timeout | undefined
  disposed: boolean
}

type ActiveSession = {
  id: string
  helper: HelperProcess
  deadline: NodeJS.Timeout | undefined
  publish(value: VoiceHelperEvent): void
  stop(): void
  cancel(): void
}

export function registerVoiceDictation(
  window: BrowserWindow,
  executable: string,
  origin: string,
  options?: VoiceDictationOptions,
): void {
  const idleTimeoutMs = options?.idleTimeoutMs ?? defaultIdleTimeoutMs
  let active: ActiveSession | undefined
  let warm: HelperProcess | undefined

  const isReusable = (helper: HelperProcess) =>
    !helper.disposed &&
    helper.child.exitCode === null &&
    helper.child.signalCode === null &&
    !helper.child.stdin.destroyed &&
    !helper.child.stdin.writableEnded

  const disposeHelper = (
    helper: HelperProcess | undefined,
    lastCommand?: string,
  ) => {
    if (!helper || helper.disposed) return
    helper.disposed = true
    clearTimeout(helper.idleTimer)
    helper.idleTimer = undefined
    if (warm === helper) warm = undefined
    if (active?.helper === helper) {
      clearTimeout(active.deadline)
      active = undefined
    }
    helper.lines.close()
    // EOF releases the LaunchServices application even if Electron exits
    // before the helper can acknowledge cancellation.
    if (!helper.child.stdin.destroyed && !helper.child.stdin.writableEnded)
      helper.child.stdin.end(lastCommand)
  }

  const parkHelper = (helper: HelperProcess) => {
    if (active?.helper === helper) {
      clearTimeout(active.deadline)
      active = undefined
    }
    if (helper.disposed) return
    if (idleTimeoutMs <= 0) {
      disposeHelper(helper)
      return
    }
    clearTimeout(helper.idleTimer)
    helper.idleTimer = setTimeout(() => {
      if (active?.helper !== helper) disposeHelper(helper)
    }, idleTimeoutMs).unref()
  }

  const failHelper = (helper: HelperProcess, message: string) => {
    if (helper.disposed) return
    if (active?.helper === helper) {
      active.publish({
        type: "error",
        code: "helper_unavailable",
        message,
      })
    } else {
      disposeHelper(helper)
    }
  }

  const acquireHelper = (): HelperProcess => {
    if (warm && isReusable(warm)) {
      clearTimeout(warm.idleTimer)
      warm.idleTimer = undefined
      return warm
    }
    disposeHelper(warm)
    const child = spawn(executable, ["--stdio"], {
      stdio: ["pipe", "pipe", "inherit"],
    })
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
    const helper: HelperProcess = {
      child,
      lines,
      idleTimer: undefined,
      disposed: false,
    }
    lines.on("line", (line) => {
      if (helper.disposed || active?.helper !== helper) return
      let value: unknown
      try {
        value = JSON.parse(line)
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error
        failHelper(helper, "The speech helper returned invalid JSON.")
        return
      }
      if (isHelperEvent(value)) active.publish(value)
      else failHelper(helper, "The speech helper returned an invalid event.")
    })
    lines.on("error", (error) => failHelper(helper, error.message))
    child.on("error", (error) => failHelper(helper, error.message))
    child.stdin.on("error", (error) => failHelper(helper, error.message))
    // 'close' follows the last stdout chunk, including a final transcript
    // written just before the helper exited.
    child.once("close", () =>
      failHelper(helper, "The speech helper closed unexpectedly."),
    )
    warm = helper
    return helper
  }

  const shutdown = () => {
    active?.cancel()
    disposeHelper(warm)
  }

  const trusted = (event: Electron.IpcMainInvokeEvent) => {
    requireTrustedSender(event.sender, event.senderFrame, window)
    if (!event.senderFrame || new URL(event.senderFrame.url).origin !== origin)
      throw new Error("Refusing a dictation request from an untrusted origin.")
  }

  ipcMain.handle("yakitori:voice-start", (event, input: unknown) => {
    trusted(event)
    const { sessionId, locale, mode, contextualStrings } = readStart(input)
    if (active) throw new Error("Dictation is already active.")

    const helper = acquireHelper()
    const session: ActiveSession = {
      id: sessionId,
      helper,
      deadline: undefined,
      publish(value) {
        // A queued pipe event from a cancelled or crashed helper belongs only
        // to the editor that started it, even after a new recording starts.
        if (active !== session) return
        window.webContents.send("yakitori:voice-event", {
          ...value,
          sessionId,
        } satisfies VoiceDictationEvent)
        if (value.type === "error") {
          disposeHelper(helper)
        } else if (value.type === "state" && value.state === "idle") {
          parkHelper(helper)
        }
      },
      stop() {
        if (session.deadline) return
        helper.child.stdin.write('{"type":"stop"}\n')
        session.deadline = setTimeout(
          () =>
            session.publish({
              type: "error",
              code: "recognition_failed",
              message:
                "The speech recognizer timed out while finishing dictation.",
            }),
          finalizationTimeoutMs,
        ).unref()
      },
      cancel() {
        disposeHelper(helper, '{"type":"cancel"}\n')
      },
    }
    active = session
    helper.child.stdin.write(
      `${JSON.stringify({
        type: "start",
        ...(locale === "system" ? {} : { locale }),
        ...(mode ? { mode } : {}),
        contextualStrings,
      })}\n`,
    )
  })
  ipcMain.handle("yakitori:voice-stop", (event, sessionId: unknown) => {
    trusted(event)
    if (active && active.id === sessionId) active.stop()
  })
  ipcMain.handle("yakitori:voice-cancel", (event, sessionId: unknown) => {
    trusted(event)
    if (active && active.id === sessionId) active.cancel()
  })
  ipcMain.handle("yakitori:voice-privacy", (event, permission: unknown) => {
    trusted(event)
    if (permission !== "microphone" && permission !== "speech")
      throw new TypeError("Unknown dictation permission.")
    const pane =
      permission === "microphone"
        ? "Privacy_Microphone"
        : "Privacy_SpeechRecognition"
    return shell.openExternal(
      `x-apple.systempreferences:com.apple.preference.security?${pane}`,
    )
  })

  window.webContents.on("did-start-navigation", (details) => {
    if (!details.isMainFrame || details.isSameDocument) return
    if (active) {
      // A beforeunload handler can keep this document alive after navigation
      // begins. Let its editor roll back as soon as ownership ends.
      window.webContents.send("yakitori:voice-event", {
        sessionId: active.id,
        type: "error",
        code: "recognition_failed",
        message: "Navigation interrupted dictation.",
      } satisfies VoiceDictationEvent)
      active.cancel()
    } else {
      disposeHelper(warm)
    }
  })
  window.webContents.on("render-process-gone", shutdown)
  app.on("will-quit", shutdown)
  window.once("closed", () => {
    shutdown()
    app.off("will-quit", shutdown)
    for (const command of ["start", "stop", "cancel", "privacy"])
      ipcMain.removeHandler(`yakitori:voice-${command}`)
  })
}

function readStart(input: unknown): VoiceDictationStart {
  if (
    !input ||
    typeof input !== "object" ||
    !("sessionId" in input) ||
    typeof input.sessionId !== "string" ||
    input.sessionId === "" ||
    !("locale" in input) ||
    (input.locale !== "system" &&
      input.locale !== "zh-CN" &&
      input.locale !== "en-US")
  )
    throw new TypeError(
      "Dictation requires a session ID and a supported locale.",
    )
  let mode: VoiceDictationMode | undefined
  if ("mode" in input && input.mode !== undefined) {
    if (input.mode !== "apple" && input.mode !== "capture")
      throw new TypeError("Dictation mode must be apple or capture.")
    mode = input.mode
  }
  let contextualStrings: readonly string[] | undefined
  if ("contextualStrings" in input && input.contextualStrings !== undefined) {
    if (
      !Array.isArray(input.contextualStrings) ||
      !input.contextualStrings.every(
        (word: unknown) => typeof word === "string",
      )
    )
      throw new TypeError("Dictation context must be a list of strings.")
    contextualStrings = input.contextualStrings
  }
  return {
    sessionId: input.sessionId,
    locale: input.locale,
    ...(mode ? { mode } : {}),
    ...(contextualStrings ? { contextualStrings } : {}),
  }
}

function isHelperEvent(value: unknown): value is VoiceHelperEvent {
  if (!value || typeof value !== "object" || !("type" in value)) return false
  switch (value.type) {
    case "level":
      return (
        "level" in value &&
        typeof value.level === "number" &&
        value.level >= 0 &&
        value.level <= 1
      )
    case "state":
      return (
        "state" in value &&
        (value.state === "idle" ||
          value.state === "starting" ||
          value.state === "recording" ||
          value.state === "stopping")
      )
    case "transcript":
      return (
        "finalText" in value &&
        typeof value.finalText === "string" &&
        "volatileText" in value &&
        typeof value.volatileText === "string"
      )
    case "audio":
      return (
        "wavBase64" in value &&
        typeof value.wavBase64 === "string" &&
        "durationMs" in value &&
        typeof value.durationMs === "number" &&
        Number.isFinite(value.durationMs) &&
        value.durationMs >= 0
      )
    case "error":
      return (
        "message" in value &&
        typeof value.message === "string" &&
        "code" in value &&
        (value.code === "microphone_denied" ||
          value.code === "speech_denied" ||
          value.code === "locale_unavailable" ||
          value.code === "recognition_failed" ||
          value.code === "microphone_unavailable" ||
          value.code === "invalid_command")
      )
    default:
      return false
  }
}
