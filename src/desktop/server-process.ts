import { type ChildProcess, spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import type { DesktopBrowser } from "../protocol/desktop-browser.ts"
import {
  type DesktopActivity,
  isDesktopActivity,
} from "../protocol/desktop-activity.ts"
import { bindDesktopBrowserRequests } from "./browser-control-handler.ts"
import {
  isServerControlResponse,
  type ServerControlCommand,
  type ServerControlResponse,
} from "../protocol/server-control.ts"

export type ServerProcess = {
  readonly child: ChildProcess
  readonly url: string
  request(command: ServerControlCommand): Promise<ServerControlResponse>
  stop(confirmed?: DesktopActivity | "drain"): Promise<void>
  forceStop(): Promise<void>
}

export type SpawnServerProcessInput = {
  readonly onActivity?: (activity: DesktopActivity) => void
  readonly desktopBrowser?: DesktopBrowser
  readonly command: string
  readonly args: readonly string[]
  readonly cwd?: string
  readonly env?: NodeJS.ProcessEnv
  readonly timeoutMs?: number
  readonly onStdout?: (line: string) => void
  readonly onStderr?: (line: string) => void
}

const LISTENING_PREFIX = "yakitori-listening "
const PROJECTION_PROGRESS = /^yakitori-projection-progress (\d+)$/
const DEFAULT_LISTEN_TIMEOUT_MS = 15_000

// Spawns the sidecar server and resolves once it prints its bound URL. The
// parent never guesses ports: the child owns the bind and reports the URL on
// one machine-readable stdout line, surrounded by arbitrary log noise.
export function spawnServerProcess(
  input: SpawnServerProcessInput,
): Promise<ServerProcess> {
  const timeoutMs = input.timeoutMs ?? DEFAULT_LISTEN_TIMEOUT_MS
  const onStdout = input.onStdout ?? ((line: string) => console.log(line))
  const onStderr = input.onStderr ?? ((line: string) => console.error(line))

  const child = spawn(input.command, [...input.args], {
    ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
    env: {
      ...(input.env ?? process.env),
      // This flag describes this parent's bridge, never an ancestor's host.
      YAKITORI_DESKTOP_BROWSER: input.desktopBrowser ? "1" : "0",
    },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    // Attachment byte commands must preserve Uint8Array across the sidecar IPC.
    serialization: "advanced",
  })

  const pending = new Map<
    string,
    {
      readonly resolve: (response: ServerControlResponse) => void
      readonly reject: (error: Error) => void
    }
  >()
  bindDesktopBrowserRequests(child, input.desktopBrowser, (cause) =>
    onStderr(
      `desktop-browser: ${cause instanceof Error ? (cause.stack ?? cause.message) : String(cause)}`,
    ),
  )
  child.on("message", (message) => {
    if (isDesktopActivity(message)) {
      input.onActivity?.(message)
      return
    }
    if (!isServerControlResponse(message)) return
    const request = pending.get(message.requestId)
    if (request === undefined) return
    pending.delete(message.requestId)
    request.resolve(message)
  })

  let exited:
    | { readonly code: number | null; readonly signal: string | null }
    | undefined
  let resolveExit: (() => void) | undefined
  const exit = new Promise<void>((resolve) => {
    resolveExit = resolve
  })
  child.once("exit", (code, signal) => {
    exited = { code, signal }
    resolveExit?.()
    for (const request of pending.values()) {
      request.reject(
        new Error("Sidecar server exited during a control request."),
      )
    }
    pending.clear()
  })

  // stderr is forwarded line-wise so child errors reach the desktop log.
  let stderrTail: string[] = []
  readLines(child.stderr, (line) => {
    stderrTail = [...stderrTail.slice(-19), line]
    onStderr(line)
  })

  return new Promise<ServerProcess>((resolve, reject) => {
    const timeout = setTimeout(() => {
      child.kill("SIGKILL")
      reject(
        new Error(
          `Sidecar server did not report a listening URL or make indexing progress for ${timeoutMs}ms.`,
        ),
      )
    }, timeoutMs)

    child.once("error", (error) => {
      clearTimeout(timeout)
      reject(new Error(`Sidecar server failed to spawn: ${error.message}`))
    })
    child.once("exit", () => {
      clearTimeout(timeout)
      reject(
        new Error(
          `Sidecar server exited before listening (code ${exited?.code}, signal ${exited?.signal}).${stderrTail.length > 0 ? `\n${stderrTail.join("\n")}` : ""}`,
        ),
      )
    })

    // Replaying a 4 GiB journal took 34s. Bound silence during startup,
    // allowing only advancing replay counts to renew the listening deadline.
    let processed = -1
    let listening = false
    readLines(child.stdout, (line) => {
      const progress = !listening && PROJECTION_PROGRESS.exec(line)
      if (progress) {
        const count = Number(progress[1])
        if (Number.isSafeInteger(count) && count > processed) {
          processed = count
          timeout.refresh()
        }
        input.onStdout?.(line)
        return
      }
      if (line.startsWith(LISTENING_PREFIX)) {
        listening = true
        clearTimeout(timeout)
        let stopPromise: Promise<void> | undefined
        resolve({
          child,
          url: line.slice(LISTENING_PREFIX.length).trim(),
          request: (command) => requestChild(child, pending, command),
          stop(confirmed) {
            if (exited !== undefined) return Promise.resolve()
            if (stopPromise) return stopPromise
            if (confirmed && input.desktopBrowser && child.connected) {
              child.send({ type: "desktop_stop", confirmed }, (error) => {
                if (error && !exited) child.kill("SIGTERM")
              })
              stopPromise = exit
            } else stopPromise = signalAndWaitForExit(child, exit, "SIGTERM")
            return stopPromise
          },
          forceStop() {
            if (exited !== undefined) return Promise.resolve()
            return signalAndWaitForExit(child, exit, "SIGKILL")
          },
        })
        return
      }
      onStdout(line)
    })
  })
}

function requestChild(
  child: ChildProcess,
  pending: Map<
    string,
    {
      readonly resolve: (response: ServerControlResponse) => void
      readonly reject: (error: Error) => void
    }
  >,
  command: ServerControlCommand,
): Promise<ServerControlResponse> {
  const requestId = randomUUID()
  let timer: NodeJS.Timeout | undefined
  return new Promise<ServerControlResponse>((resolve, reject) => {
    // Don't leave Quit blocked longer than we allow a cold start. Attachment
    // imports have their own lifetime and must not be timed out here.
    if (command.type === "read_desktop_activity") {
      timer = setTimeout(() => {
        pending.delete(requestId)
        reject(new Error("Timed out reading desktop activity."))
      }, DEFAULT_LISTEN_TIMEOUT_MS)
    }
    pending.set(requestId, { resolve, reject })
    child.send({ ...command, requestId }, (error) => {
      if (error === null) return
      pending.delete(requestId)
      reject(error)
    })
  }).finally(() => clearTimeout(timer))
}

async function signalAndWaitForExit(
  child: ChildProcess,
  exit: Promise<void>,
  signal: NodeJS.Signals,
): Promise<void> {
  child.kill(signal)
  await exit
}

function readLines(
  stream: NodeJS.ReadableStream | null,
  onLine: (line: string) => void,
): void {
  if (stream === null) return
  let buffer = ""
  stream.on("data", (chunk: Buffer | string) => {
    buffer += chunk.toString()
    const lines = buffer.split("\n")
    buffer = lines.pop() ?? ""
    for (const line of lines) onLine(line)
  })
}
