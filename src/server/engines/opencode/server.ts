import { randomBytes } from "node:crypto"
import { AcpChildProcess } from "../acp/child-process.ts"
import { required, row, type Row } from "../direct.ts"
import type { EngineCommand } from "../stdio.ts"

// OpenCode 1.x reports its bound port on stdout. Never attach to an existing
// daemon or forward the per-process credential to a redirected URL.
export class OpenCodeServer {
  readonly #child: AcpChildProcess
  readonly #auth: string
  readonly #lifetime = new AbortController()
  readonly #listening = Promise.withResolvers<string>()
  readonly ready: Promise<string>

  constructor(command: EngineCommand) {
    const password = randomBytes(32).toString("hex")
    this.#auth = `Basic ${Buffer.from(`yakitori:${password}`).toString("base64")}`
    this.#child = new AcpChildProcess({
      ...command,
      env: {
        ...command.env,
        OPENCODE_SERVER_USERNAME: "yakitori",
        OPENCODE_SERVER_PASSWORD: password,
      },
    })
    const child = this.#child.process
    let output = ""
    child.stderr.resume()
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      output = (output + chunk).slice(-8192)
      const match =
        /^opencode server listening on http:\/\/127\.0\.0\.1:(\d{1,5})\/?\r?\n/m.exec(
          output,
        )
      if (match) this.#listening.resolve(`http://127.0.0.1:${match[1]}`)
    })
    child.once("error", (error) => this.stop(error))
    child.once("exit", () => this.stop(new Error("OpenCode server exited.")))
    const timeout = setTimeout(
      () => this.stop(new Error("OpenCode startup timed out.")),
      15_000,
    )
    this.ready = this.#verify().finally(() => clearTimeout(timeout))
  }

  get connected() {
    return !this.#lifetime.signal.aborted
  }

  async #verify() {
    const address = await this.#listening.promise
    const check = await fetch(`${address}/global/health`, {
      signal: this.#lifetime.signal,
      redirect: "error",
    })
    await check.body?.cancel()
    if (check.status !== 401)
      throw new Error("OpenCode server authentication is required.")
    const info = row(await this.json("", "/global/health"))
    if (info.healthy !== true) throw new Error("OpenCode is not ready.")
    const paths = row(row(await this.json("", "/doc")).paths)
    for (const route of [
      "/event",
      "/session",
      "/session/{sessionID}/message",
      "/session/{sessionID}/abort",
      "/permission/{requestID}/reply",
      "/provider",
    ])
      if (!Object.hasOwn(paths, route))
        throw new Error(`OpenCode lacks ${route}.`)
    return required(info.version)
  }

  async request(cwd: string, path: string, signal: AbortSignal, body?: Row) {
    const url = new URL(path, await this.#listening.promise)
    if (cwd) url.searchParams.set("directory", cwd)
    const response = await fetch(url, {
      redirect: "error",
      signal: AbortSignal.any([this.#lifetime.signal, signal]),
      method: body ? "POST" : "GET",
      headers: {
        Authorization: this.#auth,
        ...(body && { "Content-Type": "application/json" }),
        ...(path === "/event" && { Accept: "text/event-stream" }),
      },
      ...(body && { body: JSON.stringify(body) }),
    })
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error(`OpenCode returned HTTP ${response.status}.`)
    }
    return response
  }

  async json(cwd: string, path: string, body?: Row) {
    const response = await this.request(
      cwd,
      path,
      AbortSignal.timeout(15_000),
      body,
    )
    return response.status === 204 ? undefined : response.json()
  }

  private stop(error: Error) {
    this.#listening.reject(error)
    this.#lifetime.abort(error)
    return this.#child.close()
  }

  close() {
    return this.stop(new Error("OpenCode closed."))
  }
}
