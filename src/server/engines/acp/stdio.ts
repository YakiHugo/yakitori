import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process"

export type AcpCommand = {
  command: string
  args?: string[]
  cwd?: string
  env?: NodeJS.ProcessEnv
}

export class AcpRpcError extends Error {
  code: number
  constructor(code: number, message: string) {
    super(message)
    this.code = code
    this.name = "AcpRpcError"
  }
}

export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Expected an ACP object")
  }
  return value as Record<string, unknown>
}

// ACP v1 stdio is newline-delimited JSON-RPC, not LSP Content-Length framing.
export class AcpStdioConnection {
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
  private completion = Promise.withResolvers<void>()
  private termination: Promise<void> | undefined
  private groupReleased = false
  private closed = false
  private handlers: {
    notification: (method: string, params: unknown) => void
    request: (method: string, params: unknown) => Promise<unknown>
    disconnected: (error: Error) => void
    stderr?: (text: string) => void
  }

  constructor(command: AcpCommand, handlers: AcpStdioConnection["handlers"]) {
    this.handlers = handlers
    this.process = spawn(command.command, command.args ?? [], {
      ...(command.cwd ? { cwd: command.cwd } : {}),
      ...(command.env ? { env: command.env } : {}),
      stdio: "pipe",
      shell: false,
      detached: process.platform !== "win32",
    })
    this.process.once("close", () => {
      this.closed = true
      this.completion.resolve()
    })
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
      this.exitReason = new Error(`ACP process exited (${signal ?? code})`)
      // A surviving process group may hold pipes indefinitely. Signal the
      // disconnect immediately in that case; otherwise drain final diagnostics.
      if (this.signal(0)) this.fail(this.exitReason)
    })
    this.process.on("close", (code, signal) => {
      this.exitReason ??= new Error(`ACP process closed (${signal ?? code})`)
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
            "ACP frame exceeds the 16 MiB transport safety boundary",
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
          "ACP frame exceeds the 16 MiB transport safety boundary",
        )
      if (this.closed && this.exitReason) this.fail(this.exitReason)
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error(String(error)))
    }
  }

  request(method: string, params: unknown): Promise<unknown> {
    if (this.failure) return Promise.reject(this.failure)
    const id = ++this.nextId
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.write({ jsonrpc: "2.0", id, method, params })
    })
  }

  notify(method: string, params: unknown): void {
    if (this.failure) throw this.failure
    this.write({ jsonrpc: "2.0", method, params })
  }

  async close(reason = new Error("ACP connection closed")): Promise<void> {
    this.fail(reason)
    await Promise.all([this.completion.promise, this.termination])
  }

  private write(message: unknown): void {
    if (this.failure) return
    this.process.stdin.write(`${JSON.stringify(message)}\n`, (error) => {
      if (error) this.fail(error)
    })
  }

  private receive(message: Record<string, unknown>): void {
    if (message.jsonrpc !== "2.0")
      throw new Error("Invalid ACP JSON-RPC version")
    if (typeof message.method === "string") {
      if (message.id === undefined) {
        this.handlers.notification(message.method, message.params)
        return
      }
      if (typeof message.id !== "string" && typeof message.id !== "number") {
        throw new Error("Invalid ACP request ID")
      }
      const id = message.id
      void this.handlers.request(message.method, message.params).then(
        (result) => this.write({ jsonrpc: "2.0", id, result }),
        (error: unknown) =>
          this.write({
            jsonrpc: "2.0",
            id,
            error: {
              code: error instanceof AcpRpcError ? error.code : -32603,
              message: error instanceof Error ? error.message : String(error),
            },
          }),
      )
      return
    }
    if (typeof message.id !== "number")
      throw new Error("Invalid ACP response ID")
    const pending = this.pending.get(message.id)
    if (!pending) return
    if (message.error !== undefined) {
      const error = object(message.error)
      this.pending.delete(message.id)
      pending.reject(
        new AcpRpcError(
          typeof error.code === "number" ? error.code : -32603,
          typeof error.message === "string"
            ? error.message
            : "ACP request failed",
        ),
      )
    } else if ("result" in message) {
      this.pending.delete(message.id)
      pending.resolve(message.result)
    } else {
      this.pending.delete(message.id)
      pending.reject(new Error("ACP response has neither result nor error"))
    }
  }

  private signal(signal: NodeJS.Signals | 0): boolean {
    const pid = this.process.pid
    if (!pid || pid <= 1 || this.groupReleased) return false
    if (process.platform === "win32") {
      if (signal === 0)
        return (
          this.process.exitCode === null && this.process.signalCode === null
        )
      return this.process.kill(signal)
    }
    if (this.exitReason) {
      // libuv reaped the original leader. An orphaned group retains its ID
      // while descendants exist, but a live leader with that PID is new.
      try {
        process.kill(pid, 0)
        this.groupReleased = true
        return false
      } catch (error) {
        if (!(error instanceof Error && "code" in error)) throw error
        if (error.code === "EPERM") {
          this.groupReleased = true
          return false
        }
        if (error.code !== "ESRCH") throw error
      }
    }
    try {
      process.kill(-pid, signal)
      return true
    } catch (error) {
      if (!(error instanceof Error && "code" in error)) throw error
      // A denied probe can still denote an owned group. A denied delivery
      // means no member is signalable (e.g. a zombie-only group on Darwin).
      if (error.code === "EPERM" && signal === 0) return true
      if (error.code !== "ESRCH" && error.code !== "EPERM") throw error
      this.groupReleased = true
      return false
    }
  }

  private releasePipes(): void {
    // A process we can no longer signal may still hold inherited pipes open.
    this.process.stdout.destroy()
    this.process.stderr.destroy()
    this.process.unref()
    this.completion.resolve()
  }

  private terminateGroup(): Promise<void> {
    // The leader can exit while descendants retain pipes, or descendants can
    // close their pipes and keep running. Neither exitCode nor pipe closure is
    // proof that the owned process group has finished.
    if (!this.signal("SIGTERM") || !this.signal(0)) {
      this.releasePipes()
      return Promise.resolve()
    }
    return new Promise((resolve) => {
      const kill = setTimeout(() => {
        if (!this.signal("SIGKILL")) this.releasePipes()
        resolve()
      }, 1000)
      const finishIfEmpty = () => {
        if (this.signal(0)) return
        clearTimeout(kill)
        resolve()
      }
      if (this.closed) finishIfEmpty()
      else this.process.once("close", finishIfEmpty)
    })
  }

  private fail(error: Error): void {
    if (this.failure) return
    const detail = this.stderr.trim()
    this.failure = detail
      ? new Error(`${error.message}\n${detail}`, { cause: error })
      : error
    for (const pending of this.pending.values()) pending.reject(this.failure)
    this.pending.clear()
    this.process.stdin.destroy()
    this.termination ??= this.terminateGroup()
    this.handlers.disconnected(this.failure)
  }
}
