import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"

export type AcpCommand = {
  command: string
  args?: string[]
  cwd?: string
  env?: NodeJS.ProcessEnv
}

// Both JSON-RPC sessions and interactive CLI sign-in own a child and its process group.
export class AcpChildProcess {
  readonly process: ChildProcessWithoutNullStreams
  closed = false
  private completion = Promise.withResolvers<void>()
  private termination: Promise<void> | undefined
  private groupReleased = false

  constructor(command: AcpCommand) {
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
  }

  hasGroup(): boolean {
    return this.signal(0)
  }

  async close(): Promise<void> {
    this.process.stdin.destroy()
    this.termination ??= this.terminateGroup()
    await Promise.all([this.completion.promise, this.termination])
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
    if (this.process.exitCode !== null || this.process.signalCode !== null) {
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
}
