import { basename } from "node:path"
import type {
  AcpEngineSettings,
  EngineLoginState,
} from "../../../protocol/engine.ts"
import { EngineSessionStateError } from "../engine.ts"
import { AcpChildProcess, type AcpCommand } from "./child-process.ts"

// agy provides this interactive command independently of ACP v1's authMethods metadata.
export function supportsAntigravityLogin(
  settings?: AcpEngineSettings,
): boolean {
  return (
    !!settings &&
    settings.enabled !== false &&
    /^(agy|agy\.exe)$/i.test(basename(settings.command)) &&
    settings.args?.includes("acp") === true &&
    !settings.args.includes("--login")
  )
}

const redirectUri = "https://antigravity.google/oauth-callback"
// Bound a stalled interactive child and its partial stdout line while the user is away.
const loginDeadlineMs = 10 * 60_000
const maxLineLength = 32 * 1024

export class AntigravityLogin {
  state: EngineLoginState = { phase: "starting" }
  #child?: AcpChildProcess
  #controller = new AbortController()
  #setup: Promise<void>
  #timer: NodeJS.Timeout
  #onSignedIn: (() => void) | undefined

  constructor(
    readCommand: (signal: AbortSignal) => Promise<AcpCommand>,
    onSignedIn?: () => void,
  ) {
    this.#onSignedIn = onSignedIn
    this.#timer = setTimeout(
      () =>
        this.#finish({
          phase: "failed",
          message: "Sign-in expired. Start sign-in again.",
        }),
      loginDeadlineMs,
    )
    this.#timer.unref()
    this.#setup = this.#start(readCommand).catch((error: unknown) => {
      this.#finish({
        phase: "failed",
        message:
          error instanceof EngineSessionStateError
            ? error.message
            : "Could not start Antigravity sign-in. Test the engine connection in Settings.",
      })
    })
  }

  get active(): boolean {
    return ["starting", "waiting", "verifying"].includes(this.state.phase)
  }

  async #start(
    readCommand: (signal: AbortSignal) => Promise<AcpCommand>,
  ): Promise<void> {
    const command = await readCommand(this.#controller.signal)
    if (!this.active) return
    // With no desktop display agy prints its Google URL for this client to open.
    const {
      DISPLAY: _display,
      WAYLAND_DISPLAY: _wayland,
      ...env
    } = command.env ?? process.env
    const child = new AcpChildProcess({
      ...command,
      env,
      args: [...(command.args ?? []), "--login"],
    })
    this.#child = child
    const proc = child.process
    proc.stderr.resume() // OAuth diagnostics can contain credentials.
    proc.once("error", () =>
      this.#finish({
        phase: "failed",
        message: "Could not run Antigravity sign-in.",
      }),
    )
    proc.stdin.on("error", () =>
      this.#finish({
        phase: "failed",
        message: "Antigravity closed its sign-in input.",
      }),
    )
    let pending = ""
    proc.stdout.setEncoding("utf8")
    proc.stdout.on("data", (chunk: string) => {
      if (this.state.phase !== "starting") return
      pending += chunk
      let end = pending.indexOf("\n")
      while (end !== -1) {
        const line = pending.slice(0, end).trim()
        pending = pending.slice(end + 1)
        if (line.startsWith("https://")) {
          const url = URL.parse(line)
          if (
            !url ||
            line.length > maxLineLength ||
            url.origin !== "https://accounts.google.com" ||
            url.username ||
            url.password ||
            url.hash ||
            !["/o/oauth2/auth", "/o/oauth2/v2/auth"].includes(url.pathname) ||
            url.searchParams.get("redirect_uri") !== redirectUri ||
            !url.searchParams.get("state") ||
            url.searchParams.get("response_type") !== "code"
          ) {
            this.#finish({
              phase: "failed",
              message: "Antigravity returned an invalid Google sign-in link.",
            })
            return
          }
          this.state = { phase: "waiting", authorizationUrl: url.href }
          return
        }
        end = pending.indexOf("\n")
      }
      if (pending.length > maxLineLength)
        this.#finish({
          phase: "failed",
          message: "Invalid output from Antigravity sign-in.",
        })
    })
    proc.once("exit", (code) => {
      if (code === 0 && this.state.phase === "verifying")
        this.#finish({ phase: "signed_in" })
      else
        this.#finish({
          phase: "failed",
          message: "Antigravity could not complete Google sign-in.",
        })
    })
  }

  submit(response: string): EngineLoginState {
    if (this.state.phase !== "waiting" || !this.#child)
      throw new EngineSessionStateError("No Google sign-in code is expected.")
    const value = response.trim()
    const validCode = /^[\w./~-]+$/.test(value)
    const callback = URL.parse(value)
    if (
      value.length > maxLineLength ||
      /\s/.test(value) ||
      (!validCode &&
        (!callback ||
          callback.origin + callback.pathname !== redirectUri ||
          callback.username ||
          callback.password ||
          callback.hash ||
          callback.searchParams.getAll("state").length !== 1 ||
          callback.searchParams.get("state") !==
            new URL(this.state.authorizationUrl).searchParams.get("state") ||
          callback.searchParams.getAll("code").length !== 1 ||
          !callback.searchParams.get("code")))
    ) {
      throw new EngineSessionStateError(
        "Paste the code or the matching Antigravity callback URL.",
      )
    }
    this.state = { phase: "verifying" }
    this.#child.process.stdin.end(`${value}\n`)
    return this.state
  }

  #finish(state: EngineLoginState): void {
    if (!this.active) return
    this.state = state
    clearTimeout(this.#timer)
    this.#controller.abort()
    void this.#child?.close()
    if (state.phase === "signed_in") this.#onSignedIn?.()
  }

  async cancel(): Promise<void> {
    this.#finish({ phase: "cancelled" })
    await this.#setup
    await this.#child?.close()
  }
}
