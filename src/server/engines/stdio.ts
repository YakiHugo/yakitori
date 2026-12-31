import type { ChildProcessWithoutNullStreams } from "node:child_process"
import { AcpChildProcess, type AcpCommand } from "./acp/child-process.ts"

export type EngineCommand = AcpCommand

export class EngineRpcError extends Error {
  code: number
  constructor(code: number, message: string) {
    super(message)
    this.code = code
    this.name = new.target.name
  }
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Expected a JSON-RPC object")
  }
  return value as Record<string, unknown>
}

// Both transports use newline-delimited frames. Codex omits the version
// member, while ACP strictly requires JSON-RPC 2.0 in both directions.
export class EngineStdioConnection {
  private process: ChildProcessWithoutNullStreams
  private pending = new Map<
    number,
    {
      resolve: (value: unknown) => void
      reject: (error: Error) => void
    }
  >()
  private nextId = 0
  private buffer = ""
  private settlingResponse = false
  private stderrTail = ""
  private failure: Error | undefined
  private exitReason: Error | undefined
  private child: AcpChildProcess
  private termination: Promise<void> | undefined
  private handlers: {
    notification: (method: string, params: unknown) => void
    request: (
      method: string,
      params: unknown,
      id: string | number,
    ) => Promise<unknown>
    disconnected: (error: Error) => void
    stderr?: (text: string) => void
  }

  protected readonly protocol: "acp" | "codex-app-server"

  private get label() {
    return this.protocol === "codex-app-server" ? "Codex" : "ACP"
  }

  protected rpcError(code: number, message: string) {
    return new EngineRpcError(code, message)
  }

  constructor(
    command: EngineCommand,
    handlers: EngineStdioConnection["handlers"],
    protocol: "acp" | "codex-app-server",
  ) {
    this.protocol = protocol
    this.handlers = handlers
    this.child = new AcpChildProcess(command)
    this.process = this.child.process
    this.process.stdout.setEncoding("utf8")
    this.process.stderr.setEncoding("utf8")
    this.process.stderr.on("data", (text: string) => {
      // Keep just the latest 8 Ki characters per child for diagnostic messages.
      this.stderrTail = (this.stderrTail + text).slice(-8192)
      handlers.stderr?.(text)
    })
    this.process.stdout.on("data", (chunk: string) => {
      if (this.failure) return
      this.buffer += chunk
      if (!this.settlingResponse) this.drain()
    })
    this.process.on("error", (error) => this.fail(error))
    this.process.stdin.on("error", (error) => this.fail(error))
    this.process.on("exit", (code, signal) => {
      this.exitReason = new Error(
        `${this.label} process exited (${signal ?? code})`,
      )
      // A surviving process group may hold pipes indefinitely. Signal the
      // disconnect immediately in that case; otherwise drain final diagnostics.
      if (this.child.hasGroup()) this.fail(this.exitReason)
    })
    this.process.on("close", (code, signal) => {
      this.exitReason ??= new Error(
        `${this.label} process closed (${signal ?? code})`,
      )
      if (!this.settlingResponse) this.fail(this.exitReason)
    })
  }

  get stderr(): string {
    return this.stderrTail
  }

  private drain(): void {
    if (this.failure) return
    try {
      // Bound incomplete frames while accepting any number of small frames.
      let end = this.buffer.indexOf("\n")
      while (end !== -1) {
        const line = this.buffer.slice(0, end)
        this.buffer = this.buffer.slice(end + 1)
        if (Buffer.byteLength(line) > 16 * 1024 * 1024)
          throw new Error(
            `${this.label} frame exceeds the 16 MiB transport safety boundary`,
          )
        if (line.trim()) {
          const frame = object(JSON.parse(line))
          this.receive(frame)
          if (frame.method === undefined) {
            // A prompt/load response ends a phase. Its awaiting handler must
            // settle before attributing subsequent notifications in this chunk.
            this.settlingResponse = true
            this.process.stdout.pause()
            setImmediate(() => {
              this.settlingResponse = false
              this.drain()
              if (!this.settlingResponse) this.process.stdout.resume()
            })
            return
          }
        }
        end = this.buffer.indexOf("\n")
      }
      if (Buffer.byteLength(this.buffer) > 16 * 1024 * 1024)
        throw new Error(
          `${this.label} frame exceeds the 16 MiB transport safety boundary`,
        )
      if (this.child.closed && this.exitReason) this.fail(this.exitReason)
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error(String(error)))
    }
  }

  request(
    method: string,
    params: unknown,
    timeoutMs?: number,
  ): Promise<unknown> {
    if (this.failure) return Promise.reject(this.failure)
    const id = ++this.nextId
    return new Promise((resolve, reject) => {
      const timer =
        timeoutMs === undefined
          ? undefined
          : setTimeout(() => {
              this.pending.delete(id)
              reject(
                new DOMException(
                  `${this.label} ${method} timed out. Its outcome is unknown.`,
                  "TimeoutError",
                ),
              )
            }, timeoutMs)
      this.pending.set(id, {
        resolve(value) {
          clearTimeout(timer)
          resolve(value)
        },
        reject(error) {
          clearTimeout(timer)
          reject(error)
        },
      })
      this.write({ id, method, params })
    })
  }

  notify(method: string, params: unknown): void {
    if (this.failure) throw this.failure
    this.write({ method, params })
  }

  async close(
    reason = new Error(`${this.label} connection closed`),
  ): Promise<void> {
    this.fail(reason)
    await this.termination
  }

  private write(message: object): void {
    if (this.failure) return
    const frame =
      this.protocol === "acp" ? { jsonrpc: "2.0", ...message } : message
    this.process.stdin.write(`${JSON.stringify(frame)}\n`, (error) => {
      if (error) this.fail(error)
    })
  }

  private receive(message: Record<string, unknown>): void {
    if (
      message.jsonrpc !== "2.0" &&
      !(this.protocol === "codex-app-server" && message.jsonrpc === undefined)
    )
      throw new Error(`Invalid ${this.label} JSON-RPC version`)
    if (typeof message.method === "string") {
      if (message.id === undefined) {
        this.handlers.notification(message.method, message.params)
        return
      }
      if (typeof message.id !== "string" && typeof message.id !== "number") {
        throw new Error(`Invalid ${this.label} request ID`)
      }
      const id = message.id
      void this.handlers.request(message.method, message.params, id).then(
        (result) => this.write({ id, result }),
        (error: unknown) =>
          this.write({
            id,
            error: {
              code: error instanceof EngineRpcError ? error.code : -32603,
              message: error instanceof Error ? error.message : String(error),
            },
          }),
      )
      return
    }
    if (typeof message.id !== "number")
      throw new Error(`Invalid ${this.label} response ID`)
    const pending = this.pending.get(message.id)
    if (!pending) return
    if (message.error !== undefined) {
      const error = object(message.error)
      this.pending.delete(message.id)
      const code = typeof error.code === "number" ? error.code : -32603
      const detail =
        typeof error.message === "string"
          ? error.message
          : `${this.label} request failed`
      pending.reject(this.rpcError(code, detail))
    } else if ("result" in message) {
      this.pending.delete(message.id)
      pending.resolve(message.result)
    } else {
      this.pending.delete(message.id)
      pending.reject(
        new Error(`${this.label} response has neither result nor error`),
      )
    }
  }

  private fail(error: Error): void {
    if (this.failure) return
    const detail = this.stderr.trim()
    this.failure = detail
      ? new Error(`${error.message}\n${detail}`, { cause: error })
      : error
    for (const pending of this.pending.values()) pending.reject(this.failure)
    this.pending.clear()
    this.termination = this.child.close()
    this.handlers.disconnected(this.failure)
  }
}
