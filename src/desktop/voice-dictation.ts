import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import { app, type BrowserWindow, ipcMain, shell } from "electron"
import type {
  VoiceDictationEvent,
  VoiceDictationStart,
  VoiceHelperEvent,
} from "../protocol/voice-dictation.ts"
import { requireTrustedSender } from "./resource-opener.ts"

// Once capture has ended, a recognizer that never delivers its terminal
// callback would keep the editor locked. Allow time to decode the buffered tail.
const finalizationTimeoutMs = 15_000

export function registerVoiceDictation(
  window: BrowserWindow,
  executable: string,
  origin: string,
): void {
  let active: { id: string; stop(): void; cancel(): void } | undefined
  const cancel = () => active?.cancel()
  const trusted = (event: Electron.IpcMainInvokeEvent) => {
    requireTrustedSender(event.sender, event.senderFrame, window)
    if (!event.senderFrame || new URL(event.senderFrame.url).origin !== origin)
      throw new Error("Refusing a dictation request from an untrusted origin.")
  }

  ipcMain.handle("yakitori:voice-start", (event, input: unknown) => {
    trusted(event)
    const { sessionId, locale, contextualStrings } = readStart(input)
    if (active) throw new Error("Dictation is already active.")

    const child = spawn(executable, ["--stdio"], {
      stdio: ["pipe", "pipe", "inherit"],
    })
    let deadline: NodeJS.Timeout | undefined
    const release = (lastCommand?: string) => {
      active = undefined
      clearTimeout(deadline)
      // EOF releases the LaunchServices application even if Electron exits
      // before the helper can acknowledge cancellation.
      child.stdin.end(lastCommand)
    }
    const session = {
      id: sessionId,
      stop() {
        if (deadline) return
        child.stdin.write('{"type":"stop"}\n')
        deadline = setTimeout(
          () =>
            publish({
              type: "error",
              code: "recognition_failed",
              message:
                "The speech recognizer timed out while finishing dictation.",
            }),
          finalizationTimeoutMs,
        ).unref()
      },
      cancel: () => release('{"type":"cancel"}\n'),
    }
    active = session
    const publish = (value: VoiceHelperEvent) => {
      // A queued pipe event from a cancelled or crashed helper belongs only
      // to the editor that started it, even after a new recording starts.
      if (active !== session) return
      window.webContents.send("yakitori:voice-event", {
        ...value,
        sessionId,
      } satisfies VoiceDictationEvent)
      if (
        value.type === "error" ||
        (value.type === "state" && value.state === "idle")
      ) {
        release()
      }
    }
    const failed = (message: string) =>
      publish({ type: "error", code: "helper_unavailable", message })

    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
    lines.on("line", (line) => {
      if (active !== session) return
      let value: unknown
      try {
        value = JSON.parse(line)
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error
        failed("The speech helper returned invalid JSON.")
        return
      }
      if (isHelperEvent(value)) publish(value)
      else failed("The speech helper returned an invalid event.")
    })
    lines.on("error", (error) => failed(error.message))
    child.on("error", (error) => failed(error.message))
    child.stdin.on("error", (error) => failed(error.message))
    // 'close' follows the last stdout chunk, including a final transcript
    // written just before the helper exited.
    child.once("close", () => failed("The speech helper closed unexpectedly."))
    child.stdin.write(
      `${JSON.stringify({
        type: "start",
        ...(locale === "system" ? {} : { locale }),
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
    if (active && active.id === sessionId) cancel()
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
    if (active && details.isMainFrame && !details.isSameDocument) {
      // A beforeunload handler can keep this document alive after navigation
      // begins. Let its editor roll back as soon as ownership ends.
      window.webContents.send("yakitori:voice-event", {
        sessionId: active.id,
        type: "error",
        code: "recognition_failed",
        message: "Navigation interrupted dictation.",
      } satisfies VoiceDictationEvent)
      cancel()
    }
  })
  window.webContents.on("render-process-gone", cancel)
  app.on("will-quit", cancel)
  window.once("closed", () => {
    cancel()
    app.off("will-quit", cancel)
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
  if (!("contextualStrings" in input))
    return { sessionId: input.sessionId, locale: input.locale }
  if (
    !Array.isArray(input.contextualStrings) ||
    !input.contextualStrings.every((word: unknown) => typeof word === "string")
  )
    throw new TypeError("Dictation context must be a list of strings.")
  return {
    sessionId: input.sessionId,
    locale: input.locale,
    contextualStrings: input.contextualStrings,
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
