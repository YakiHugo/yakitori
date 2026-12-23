import { randomUUID } from "node:crypto"
import { AcpChildProcess } from "../acp/child-process.ts"
import { row, type Row } from "../direct.ts"
import type { EngineCommand } from "../stdio.ts"

// Claude and Pi both reserve stdout for JSON lines. Neither uses JSON-RPC.
// Correlate control replies separately from the unnumbered turn stream.
export class CliPipe {
  readonly #child: AcpChildProcess
  readonly #pending = new Map<string, PromiseWithResolvers<Row>>()
  readonly #claude: boolean
  #failure?: Error
  #stderr = ""
  onEvent?: (event: Row) => void
  onEnd?: (error: Error) => void

  constructor(command: EngineCommand, claude: boolean) {
    this.#claude = claude
    this.#child = new AcpChildProcess(command)
    const child = this.#child.process
    let buffer = ""
    child.stderr.setEncoding("utf8").on("data", (text: string) => {
      this.#stderr = (this.#stderr + text).slice(-8192)
    })
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      if (this.#failure) return
      try {
        const lines = (buffer + chunk).split("\n")
        buffer = lines.pop() ?? ""
        // Match the existing stdio frame limit. Split on LF only, since a
        // JSON string can contain unescaped Unicode paragraph separators.
        if (
          [buffer, ...lines].some(
            (line) => Buffer.byteLength(line) > 16 * 1024 * 1024,
          )
        )
          throw new Error("CLI frame exceeds 16 MiB.")
        for (const line of lines) {
          if (line.trim()) this.#receive(row(JSON.parse(line)))
        }
      } catch (error) {
        this.fail(error)
      }
    })
    child.on("error", (error) => this.fail(error))
    child.stdin.on("error", (error) => this.fail(error))
    child.once("exit", () => {
      if (this.#child.hasGroup()) this.fail(new Error("CLI exited."))
    })
    child.once("close", () =>
      this.fail(new Error(this.#stderr.trim() || "CLI disconnected.")),
    )
  }

  get connected() {
    return !this.#failure
  }

  write(message: Row) {
    if (this.#failure) throw this.#failure
    this.#child.process.stdin.write(`${JSON.stringify(message)}\n`)
  }

  async request(type: string, params: Row = {}) {
    const id = randomUUID()
    const reply = Promise.withResolvers<Row>()
    this.#pending.set(id, reply)
    // This is an acknowledgement budget, never a limit on model generation.
    const timeout = setTimeout(
      () => this.fail(new Error(`CLI ${type} timed out.`)),
      15_000,
    )
    try {
      this.write(
        this.#claude
          ? {
              type: "control_request",
              request_id: id,
              request: { subtype: type, ...params },
            }
          : { type, id, ...params },
      )
      return await reply.promise
    } finally {
      clearTimeout(timeout)
      this.#pending.delete(id)
    }
  }

  #receive(event: Row) {
    if (event.type !== (this.#claude ? "control_response" : "response")) {
      this.onEvent?.(event)
      return
    }
    const payload = this.#claude ? row(event.response) : event
    const pending = this.#pending.get(
      String(this.#claude ? payload.request_id : payload.id),
    )
    if (!pending) return
    const data = this.#claude ? payload.response : payload.data
    if (this.#claude ? payload.subtype === "success" : payload.success === true)
      pending.resolve(data == null ? {} : row(data))
    else
      pending.reject(
        new Error(String(payload.error ?? "CLI request rejected.")),
      )
  }

  fail(cause: unknown) {
    if (this.#failure) return
    const error = cause instanceof Error ? cause : new Error(String(cause))
    this.#failure = error
    for (const reply of this.#pending.values()) reply.reject(error)
    void this.#child.close()
    this.onEnd?.(error)
  }

  async close() {
    this.fail(new Error("CLI connection closed."))
    await this.#child.close()
  }
}
