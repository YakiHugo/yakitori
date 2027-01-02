import { type ChildProcess, spawn } from "node:child_process"
import { randomInt } from "node:crypto"
import { createWriteStream, type WriteStream } from "node:fs"
import { finished } from "node:stream/promises"
import { basename } from "node:path"
import { StringDecoder } from "node:string_decoder"
import { type IPty, spawn as spawnPty } from "node-pty"
import type { JsonValue } from "../../kernel/index.ts"
import type { RolloutAssetReference } from "../../protocol/asset-types.ts"
import { ToolLimitDefaults } from "../limits.ts"
import { signalProcessGroup } from "../process-signal.ts"
import {
  createUserShellEnv,
  type UserShellEnv,
  wrapWithShellSnapshot,
} from "../user-shell-env.ts"
import { commandApprovalRequirement } from "./approval-requirements.ts"
import { matchBlockedCommand } from "./command-fuse.ts"
import { commandExecution } from "./execution-descriptors.ts"
import { resolveCommandCwd, type ResolvedFileTarget } from "./path-policy.ts"
import { fitText, headTailPreview } from "./result-output.ts"
import { plainToolName } from "./tool-name.ts"
import type { RuntimeTool, ToolExecutionResult } from "./types.ts"

const DEFAULT_EXEC_YIELD_MS = 10_000
const MIN_YIELD_MS = 250
const MAX_YIELD_MS = 30_000
const DEFAULT_EMPTY_POLL_MS = 5_000
const MAX_EMPTY_POLL_MS = 300_000
const DEFAULT_MAX_OUTPUT_TOKENS = 10_000
// Bound resident interval buffers independently of model previews and disk logs.
const MAX_OUTPUT_BYTES = 1024 * 1024
// Stop runaway writers before an individual command consumes unbounded disk.
const COMMAND_LOG_SAFETY_BYTES = 32 * 1024 * 1024
const MAX_PROCESSES = 64
const PROTECTED_RECENT_PROCESSES = 8
const OUTPUT_HEAD_RATIO = 0.3

export type UnifiedExecOutput = Readonly<{
  chunk_id: string
  wall_time_seconds: number
  output: string
  output_file?: string
  output_error?: string
  original_token_count: number
  input_sent?: false
  exit_code?: number
  session_id?: number
}>

type ExecInput = Readonly<{
  cmd: string
  workdir?: string
  tty: boolean
  yieldTimeMs: number
  maxOutputTokens: number
}>

type WriteInput = Readonly<{
  sessionId: number
  chars: string
  yieldTimeMs: number
  maxOutputTokens: number
}>

type ProcessExit = Readonly<{ exitCode: number }>

type CommandLog = Readonly<{ path: string; reference?: RolloutAssetReference }>
type ProcessResult = UnifiedExecOutput &
  Readonly<{ logReference?: RolloutAssetReference }>

type ProcessHandle = Readonly<{
  write(chars: string): void
  terminate(signal: NodeJS.Signals): void
}>

type ProcessEntry = {
  readonly id: number
  readonly handle: ProcessHandle
  readonly output: IntervalOutputBuffer
  readonly exit: Promise<ProcessExit>
  readonly tty: boolean
  interaction: Promise<void>
  interactionCount: number
  lastUsedAt: number
  stopping?: boolean
  exited?: ProcessExit
}

type UnifiedExecProcessManager = Readonly<{
  exec(input: {
    readonly command: string
    readonly cwd: string
    readonly shell: string
    readonly env: NodeJS.ProcessEnv
    readonly tty: boolean
    readonly yieldTimeMs: number
    readonly maxOutputTokens: number
    readonly logFile?: CommandLog
    readonly signal?: AbortSignal
    readonly onOutput?: (delta: string) => void
  }): Promise<ProcessResult>
  write(
    input: WriteInput,
    signal?: AbortSignal,
    onOutput?: (delta: string) => void,
  ): Promise<ProcessResult>
  close(): Promise<void>
}>

export function createUnifiedExecTools(
  options: {
    readonly userShellEnv?: UserShellEnv
    readonly maxCommandBytes?: number
    readonly killGraceMs?: number
    readonly log?: (message: string) => void
  } = {},
): ReadonlyArray<RuntimeTool> {
  const userShellEnv =
    options.userShellEnv ?? createUserShellEnv({ log: () => {} })
  const maxCommandBytes =
    options.maxCommandBytes ?? ToolLimitDefaults.commandTextBytes
  const manager = createUnifiedExecProcessManager({
    killGraceMs: options.killGraceMs ?? ToolLimitDefaults.commandKillGraceMs,
  })
  const log = options.log ?? (() => {})
  const commandTargets = new WeakMap<
    object,
    { command: string; cwd: ResolvedFileTarget }
  >()

  const execCommand: RuntimeTool = {
    toolName: plainToolName("exec_command"),
    description:
      "Run a shell command. Set tty: true for interactive input. Plain pipes receive EOF on stdin. Commands that finish within the yield interval return their exit code; longer commands return a session_id for write_stdin. Runs with the host user's full filesystem, process, environment, and network authority and is not sandboxed.",
    async approvalRequirement(rawInput, context) {
      const parsed = parseExecInput(rawInput, maxCommandBytes)
      if (!parsed.ok || matchBlockedCommand(parsed.value.cmd)) {
        return { kind: "none" }
      }
      const cwd = await resolveCommandCwd(
        context.workspaceRoot,
        parsed.value.workdir,
      )
      // Pin failed lookups too. The directory may appear while the call queues.
      const key = context.invocationKey ?? rawInput
      if (key && typeof key === "object")
        commandTargets.set(key, { command: parsed.value.cmd, cwd })
      return cwd.ok
        ? commandApprovalRequirement({
            command: parsed.value.cmd,
            cwd: cwd.absolutePath,
          })
        : { kind: "none" }
    },
    effect: "opaque",
    supportsParallelToolCalls: true,
    describeExecution(input) {
      const cmd =
        typeof input === "object" &&
        input !== null &&
        !Array.isArray(input) &&
        typeof Reflect.get(input, "cmd") === "string"
          ? (Reflect.get(input, "cmd") as string)
          : ""
      return commandExecution({ command: cmd })
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        cmd: { type: "string", description: "Shell command to execute." },
        workdir: {
          type: "string",
          description:
            "Working directory. Relative paths resolve from the workspace; absolute paths may point anywhere.",
        },
        tty: {
          type: "boolean",
          description:
            "True allocates a PTY; false or omitted uses plain pipes.",
        },
        yield_time_ms: {
          type: "integer",
          minimum: MIN_YIELD_MS,
          maximum: MAX_YIELD_MS,
          description: `Omit to wait up to ${DEFAULT_EXEC_YIELD_MS} ms for completion. Use ${MIN_YIELD_MS} ms for background work. If a plain pipe is still silent after a ${MIN_YIELD_MS + 1}–${DEFAULT_EMPTY_POLL_MS - 1} ms wait, it can wait up to ${DEFAULT_EMPTY_POLL_MS} ms total or ${MIN_YIELD_MS} ms after new output, whichever comes first. PTYs use the requested wait.`,
        },
        max_output_tokens: {
          type: "integer",
          minimum: 1,
          description: `Output budget. Defaults to ${DEFAULT_MAX_OUTPUT_TOKENS} approximate tokens.`,
        },
      },
      required: ["cmd"],
    },
    async execute(rawInput, context) {
      const parsed = parseExecInput(rawInput, maxCommandBytes)
      if (!parsed.ok) return parsed.result
      if (context.signal?.aborted) return abortedBeforeStart()
      const blocked = blockedCommandFailure(
        parsed.value.cmd,
        "No process was started.",
      )
      if (blocked) return blocked
      const key = context.invocationKey ?? rawInput
      const target =
        key && typeof key === "object" ? commandTargets.get(key) : undefined
      if (key && typeof key === "object") commandTargets.delete(key)
      if (
        (context.invocationKey && !target) ||
        (target && target.command !== parsed.value.cmd)
      )
        return failure(
          "command_changed",
          "Command does not match its preflight. Submit a new call.",
        )
      if (target && !target.cwd.ok)
        return failure("invalid_cwd", target.cwd.error.message)
      const cwd = await resolveCommandCwd(
        context.workspaceRoot,
        parsed.value.workdir,
      )
      if (!cwd.ok) return failure("invalid_cwd", cwd.error.message)
      if (target?.cwd.ok && target.cwd.absolutePath !== cwd.absolutePath)
        return failure(
          "cwd_changed",
          "Command directory changed after preflight. Submit a new call.",
        )
      const environment = await userShellEnv.commandEnvironment(
        cwd.absolutePath,
      )
      const snapshot = await userShellEnv.shellSnapshot(cwd.absolutePath)
      const prepared =
        snapshot === undefined
          ? { command: parsed.value.cmd, env: environment.env }
          : wrapWithShellSnapshot(snapshot, parsed.value.cmd, environment.env)
      try {
        const logFile =
          context.rolloutAssets !== undefined &&
          context.rolloutId !== undefined &&
          context.toolCallId !== undefined
            ? await context.rolloutAssets.saveToolFile(
                context.rolloutId,
                context.toolCallId,
                "output.log",
                new Uint8Array(),
              )
            : undefined
        if (target) {
          const current = await resolveCommandCwd(
            context.workspaceRoot,
            parsed.value.workdir,
          )
          if (!current.ok || current.absolutePath !== cwd.absolutePath)
            return failure(
              "cwd_changed",
              "Command directory changed before launch. Submit a new call.",
            )
        }
        log(
          `exec_command start token=${firstCommandToken(parsed.value.cmd)} bytes=${Buffer.byteLength(parsed.value.cmd, "utf8")}`,
        )
        const output = await manager.exec({
          ...(logFile === undefined ? {} : { logFile }),
          command: prepared.command,
          cwd: cwd.absolutePath,
          shell: environment.shell,
          env: prepared.env,
          tty: parsed.value.tty,
          yieldTimeMs: parsed.value.yieldTimeMs,
          maxOutputTokens: parsed.value.maxOutputTokens,
          ...(context.signal === undefined ? {} : { signal: context.signal }),
          ...(context.onOutput === undefined
            ? {}
            : { onOutput: context.onOutput }),
        })
        return processResult(output)
      } catch (error) {
        return failure(
          "exec_command_failed",
          error instanceof Error ? error.message : "Command failed to start.",
        )
      }
    },
    dispose: () => manager.close(),
  }

  const writeStdin: RuntimeTool = {
    toolName: plainToolName("write_stdin"),
    description:
      "Poll an exec_command session with empty chars, or write to an interactive PTY. Non-empty input follows the command approval policy. Plain pipes accept only polling or Ctrl+C. Returns new output since the preceding interaction.",
    approvalRequirement(input) {
      const parsed = parseWriteInput(input)
      if (!parsed.ok || !parsed.value.chars) return { kind: "none" }
      const { sessionId, chars } = parsed.value
      return {
        kind: "approval",
        action: "command_execution",
        // Even a bare Enter can execute a command. Make control keys visible.
        subject: `write_stdin(${sessionId}, ${JSON.stringify(chars)})`,
      }
    },
    effect: "opaque",
    supportsParallelToolCalls: true,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        session_id: {
          type: "integer",
          description: "Session identifier returned by exec_command.",
        },
        chars: {
          type: "string",
          description:
            "Characters to write. Defaults to empty, which polls without writing.",
        },
        yield_time_ms: {
          type: "integer",
          minimum: MIN_YIELD_MS,
          maximum: MAX_EMPTY_POLL_MS,
          description:
            "Wait before yielding. Non-empty writes accept 250–30000 ms (default 250); empty polls accept 250–300000 ms (default 5000). Silent plain-pipe polls wait at least 5000 ms unless output arrives or the process exits.",
        },
        max_output_tokens: {
          type: "integer",
          minimum: 1,
          description: `Output budget. Defaults to ${DEFAULT_MAX_OUTPUT_TOKENS} approximate tokens.`,
        },
      },
      required: ["session_id"],
    },
    async execute(rawInput, context) {
      const parsed = parseWriteInput(rawInput)
      if (!parsed.ok) return parsed.result
      try {
        return processResult(
          await manager.write(parsed.value, context.signal, context.onOutput),
        )
      } catch (error) {
        return failure(
          "write_stdin_failed",
          error instanceof Error ? error.message : "write_stdin failed.",
        )
      }
    },
  }

  return [execCommand, writeStdin]
}

export function createUnifiedExecProcessManager(
  options: {
    readonly killGraceMs?: number
    readonly nextSessionId?: () => number
  } = {},
): UnifiedExecProcessManager {
  const killGraceMs = options.killGraceMs ?? 2_000
  const entries = new Map<number, ProcessEntry>()
  const ownedProcesses = new Set<ProcessEntry>()
  let closed = false
  let closing: Promise<void> | undefined
  const terminateEntry = (entry: ProcessEntry, signal: NodeJS.Signals) => {
    if (entry.stopping || entry.exited !== undefined) return
    entry.stopping = true
    entry.handle.terminate(signal)
    const force = setTimeout(
      () => entry.handle.terminate("SIGKILL"),
      killGraceMs,
    )
    force.unref()
    void entry.exit.finally(() => clearTimeout(force))
  }

  const pruneIfNeeded = () => {
    if (entries.size < MAX_PROCESSES) return
    const byRecency = [...entries.values()].sort(
      (left, right) => right.lastUsedAt - left.lastUsedAt,
    )
    const protectedIds = new Set(
      byRecency.slice(0, PROTECTED_RECENT_PROCESSES).map((entry) => entry.id),
    )
    const candidates = [...byRecency].reverse()
    const candidate =
      candidates.find(
        (entry) =>
          !protectedIds.has(entry.id) &&
          entry.exited !== undefined &&
          entry.interactionCount === 0,
      ) ??
      candidates.find(
        (entry) => !protectedIds.has(entry.id) && entry.interactionCount === 0,
      )
    if (candidate === undefined) return
    entries.delete(candidate.id)
    if (candidate.exited === undefined) terminateEntry(candidate, "SIGTERM")
  }

  const allocateId = () => {
    pruneIfNeeded()
    for (let attempt = 0; attempt < 128; attempt += 1) {
      const id = options.nextSessionId?.() ?? randomInt(1_000, 100_000)
      if (!Number.isInteger(id) || id <= 0) {
        throw new Error("Unified exec session IDs must be positive integers.")
      }
      if (!entries.has(id)) return id
    }
    throw new Error("Unable to allocate a unique unified exec session ID.")
  }

  const manager: UnifiedExecProcessManager = {
    async exec(input) {
      if (closed) throw new Error("Unified exec manager is closed.")
      if (input.signal?.aborted) throw abortError()
      const id = allocateId()
      const output = new IntervalOutputBuffer(
        MAX_OUTPUT_BYTES,
        input.logFile,
        () => {
          const entry = entries.get(id)
          if (entry !== undefined) terminateEntry(entry, "SIGTERM")
        },
      )
      let spawned: ReturnType<typeof launchPipe>
      try {
        spawned = input.tty
          ? launchPty(input, output)
          : launchPipe(input, output)
      } catch (error) {
        await output.finish()
        throw error
      }
      const entry: ProcessEntry = {
        id,
        handle: spawned.handle,
        output,
        exit: spawned.exit.then(async (exit) => {
          // No more input can be delivered while the final log is flushing.
          entry.exited = exit
          await output.finish()
          return exit
        }),
        tty: input.tty,
        interaction: Promise.resolve(),
        interactionCount: 1,
        lastUsedAt: Date.now(),
      }
      entries.set(id, entry)
      ownedProcesses.add(entry)
      void entry.exit.then(() => {
        ownedProcesses.delete(entry)
      })

      const onAbort = () => terminateEntry(entry, "SIGTERM")
      input.signal?.addEventListener("abort", onAbort, { once: true })
      if (input.signal?.aborted) onAbort()
      const startedAt = Date.now()
      const stopWatching =
        input.onOutput === undefined ? undefined : output.watch(input.onOutput)
      try {
        await waitForExitOrYield(
          entry,
          clamp(input.yieldTimeMs, MIN_YIELD_MS, MAX_YIELD_MS),
          "exec",
        )
        // A cancelled foreground interaction retains ownership until actual
        // process exit. Yielding a session id transfers it to this manager.
        if (input.signal?.aborted) await entry.exit
        return await observe(
          entry,
          startedAt,
          input.maxOutputTokens,
          entries,
          input.signal,
        )
      } finally {
        stopWatching?.()
        entry.interactionCount -= 1
        input.signal?.removeEventListener("abort", onAbort)
      }
    },
    async write(input, signal, onOutput) {
      if (closed) throw new Error("Unified exec manager is closed.")
      const entry = entries.get(input.sessionId)
      if (entry === undefined) {
        throw new Error(`Unknown unified exec session_id: ${input.sessionId}`)
      }
      entry.interactionCount += 1
      entry.lastUsedAt = Date.now()
      const interaction = entry.interaction.then(async () => {
        let stopWatching: (() => void) | undefined
        try {
          if (entries.get(input.sessionId) !== entry) {
            throw new Error(
              `Unknown unified exec session_id: ${input.sessionId}`,
            )
          }
          if (signal?.aborted) throw abortError()
          if (onOutput !== undefined)
            stopWatching = entry.output.watch(onOutput)
          const inputSkipped =
            input.chars.length > 0 && entry.exited !== undefined
          if (input.chars.length > 0 && !inputSkipped) {
            if (!entry.tty && input.chars !== "\u0003") {
              throw new Error(
                "stdin is closed for plain-pipe sessions; use tty: true for interactive input.",
              )
            }
            entry.handle.write(input.chars)
          }
          const startedAt = Date.now()
          await waitForExitOrYield(
            entry,
            input.yieldTimeMs,
            input.chars ? "write" : "poll",
            signal,
          )
          const result = await observe(
            entry,
            startedAt,
            input.maxOutputTokens,
            entries,
          )
          return inputSkipped
            ? { ...result, input_sent: false as const }
            : result
        } finally {
          stopWatching?.()
          entry.interactionCount -= 1
        }
      })
      entry.interaction = interaction.then(
        () => undefined,
        () => undefined,
      )
      return interaction
    },
    close() {
      if (closing !== undefined) return closing
      closed = true
      // Pruning withdraws a public session ID, not ownership of its process.
      const active = [...ownedProcesses]
      for (const entry of active) terminateEntry(entry, "SIGTERM")
      closing = Promise.allSettled(active.map((entry) => entry.exit)).then(
        () => {
          entries.clear()
        },
      )
      return closing
    },
  }
  return manager
}

function launchPipe(
  input: {
    readonly command: string
    readonly cwd: string
    readonly shell: string
    readonly env: NodeJS.ProcessEnv
  },
  output: IntervalOutputBuffer,
): { readonly handle: ProcessHandle; readonly exit: Promise<ProcessExit> } {
  const child =
    process.platform === "win32"
      ? spawn(input.command, {
          cwd: input.cwd,
          shell: input.shell,
          env: input.env,
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        })
      : spawn(input.shell, shellArguments(input.shell, input.command), {
          cwd: input.cwd,
          detached: true,
          env: input.env,
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        })
  child.stdout?.on("data", (chunk: Buffer | string) => output.append(chunk))
  child.stderr?.on("data", (chunk: Buffer | string) => output.append(chunk))
  const exit = observeChildExit(child, output)
  return {
    handle: {
      write(chars) {
        if (chars === "\u0003") {
          signalProcessGroup(child, "SIGINT")
        } else {
          throw new Error("stdin is closed for plain-pipe sessions.")
        }
      },
      terminate(signal) {
        signalProcessGroup(child, signal)
      },
    },
    exit,
  }
}

function launchPty(
  input: {
    readonly command: string
    readonly cwd: string
    readonly shell: string
    readonly env: NodeJS.ProcessEnv
  },
  output: IntervalOutputBuffer,
): { readonly handle: ProcessHandle; readonly exit: Promise<ProcessExit> } {
  let terminal: IPty
  try {
    terminal = spawnPty(
      input.shell,
      shellArguments(input.shell, input.command),
      {
        cwd: input.cwd,
        env: definedEnvironment(input.env),
        name: "xterm-256color",
        cols: 120,
        rows: 40,
      },
    )
  } catch (error) {
    throw new Error(
      `Failed to spawn PTY: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  terminal.onData((data) => output.append(data))
  const exit = new Promise<ProcessExit>((resolve) => {
    terminal.onExit(({ exitCode, signal }) => {
      const terminatedBySignal = signal !== undefined && signal !== 0
      resolve({
        exitCode: terminatedBySignal ? 128 + signal : exitCode,
      })
    })
  })
  return {
    handle: {
      write: (chars) => terminal.write(chars),
      terminate: (signal) => terminal.kill(signal),
    },
    exit,
  }
}

function observeChildExit(
  child: ChildProcess,
  output: IntervalOutputBuffer,
): Promise<ProcessExit> {
  return new Promise((resolve) => {
    child.once("error", (error) => {
      output.append(`Failed to spawn command: ${error.message}`)
      resolve({ exitCode: -1 })
    })
    child.once("close", (code) =>
      resolve({
        exitCode: code ?? -1,
      }),
    )
  })
}

async function waitForExitOrYield(
  entry: ProcessEntry,
  yieldTimeMs: number,
  interaction: "exec" | "poll" | "write",
  signal?: AbortSignal,
): Promise<void> {
  if (entry.exited !== undefined) return
  // The minimum launch wait explicitly requests an early background session.
  const extendSilentPipe =
    !entry.tty &&
    (interaction === "poll" ||
      (interaction === "exec" && yieldTimeMs > MIN_YIELD_MS))
  let timer: NodeJS.Timeout | undefined
  let outputTimer: NodeJS.Timeout | undefined
  let onAbort: (() => void) | undefined
  let stopWatching: (() => void) | undefined
  const yielded = new Promise<void>((resolve, reject) => {
    timer = setTimeout(() => {
      if (
        !extendSilentPipe ||
        yieldTimeMs >= DEFAULT_EMPTY_POLL_MS ||
        entry.output.hasOutput
      )
        return resolve()
      stopWatching = entry.output.watch(() => {
        if (interaction === "poll") return resolve()
        // Final stdout often precedes close. Allow one minimum wait for it,
        // without resetting the deadline on each chunk of a streaming command.
        outputTimer ??= setTimeout(resolve, MIN_YIELD_MS)
      })
      timer = setTimeout(resolve, DEFAULT_EMPTY_POLL_MS - yieldTimeMs)
    }, yieldTimeMs)
    if (signal !== undefined) {
      // Once input has been dispatched, cancellation only shortens the wait.
      // Return the terminal observation so callers don't retry a completed write.
      onAbort = () => (interaction === "write" ? resolve() : reject(abortError()))
      signal.addEventListener("abort", onAbort, { once: true })
    }
  })
  try {
    await Promise.race([entry.exit.then(() => undefined), yielded])
  } finally {
    stopWatching?.()
    clearTimeout(outputTimer)
    if (timer !== undefined) clearTimeout(timer)
    if (signal !== undefined && onAbort !== undefined) {
      signal.removeEventListener("abort", onAbort)
    }
  }
}

async function observe(
  entry: ProcessEntry,
  startedAt: number,
  maxOutputTokens: number,
  entries: Map<number, ProcessEntry>,
  foregroundSignal?: AbortSignal,
): Promise<ProcessResult> {
  const maxBytes = Math.min(MAX_OUTPUT_BYTES, maxOutputTokens * 4)
  let exit = entry.exited
  let captured = entry.output.drain(maxBytes, exit !== undefined)
  await entry.output.flush()
  // An interactive poll observes an already-owned session. Only the initial
  // foreground call must join a cancellation that arrived during the log write.
  if (!exit && foregroundSignal?.aborted) {
    exit = await entry.exit
    const final = entry.output.drain(maxBytes, true)
    captured = {
      text: headTailPreview(captured.text + final.text, {
        maxBytes,
        maxLines: Number.MAX_SAFE_INTEGER,
      }),
      originalBytes: captured.originalBytes + final.originalBytes,
    }
  }
  if (exit !== undefined) {
    entries.delete(entry.id)
  }
  return {
    chunk_id: globalThis.crypto.randomUUID().slice(0, 6),
    wall_time_seconds: (Date.now() - startedAt) / 1_000,
    output: captured.text,
    ...(entry.output.logFile === undefined
      ? {}
      : { output_file: entry.output.logFile.path }),
    ...(entry.output.logFile?.reference
      ? { logReference: entry.output.logFile.reference }
      : {}),
    ...(entry.output.error === undefined
      ? {}
      : { output_error: entry.output.error }),
    original_token_count: Math.ceil(captured.originalBytes / 4),
    ...(exit === undefined
      ? { session_id: entry.id }
      : { exit_code: exit.exitCode }),
  }
}

class IntervalOutputBuffer {
  readonly #headLimit: number
  readonly #tailLimit: number
  #head = Buffer.alloc(0)
  #tail = Buffer.alloc(0)
  #totalBytes = 0
  readonly #decoder = new StringDecoder("utf8")
  readonly #observers = new Set<(text: string) => void>()

  readonly logFile: CommandLog | undefined
  error: string | undefined
  readonly #log: WriteStream | undefined
  readonly #logClosed: Promise<void> | undefined
  #loggedBytes = 0
  readonly #onLogFailure: (() => void) | undefined

  constructor(maxBytes: number, logFile?: CommandLog, onLogFailure?: () => void) {
    this.logFile = logFile
    this.#onLogFailure = onLogFailure
    if (logFile !== undefined) {
      this.#log = createWriteStream(logFile.path, { flags: "a", flush: true })
      this.#logClosed = finished(this.#log).catch((error: Error) => {
        this.error = `Command log incomplete: ${error.message}`
        this.#onLogFailure?.()
      })
    }
    this.#headLimit = Math.floor(maxBytes * OUTPUT_HEAD_RATIO)
    this.#tailLimit = maxBytes - this.#headLimit
  }

  append(value: Buffer | string): void {
    const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value)
    const delta = this.#decoder.write(bytes)
    if (delta) for (const observer of this.#observers) observer(delta)
    if (this.#log && this.error === undefined) {
      if (this.#loggedBytes + bytes.length > COMMAND_LOG_SAFETY_BYTES) {
        this.error =
          "Command log reached the disk safety boundary; process terminated, log incomplete."
        this.#onLogFailure?.()
      } else {
        this.#loggedBytes += bytes.length
        this.#log.write(bytes)
      }
    }
    this.#totalBytes += bytes.byteLength
    let remaining = bytes
    if (this.#head.byteLength < this.#headLimit) {
      const take = Math.min(
        remaining.byteLength,
        this.#headLimit - this.#head.byteLength,
      )
      this.#head = Buffer.concat([this.#head, remaining.subarray(0, take)])
      remaining = remaining.subarray(take)
    }
    if (remaining.byteLength > 0) {
      this.#tail = Buffer.concat([this.#tail, remaining])
      if (this.#tail.byteLength > this.#tailLimit) {
        this.#tail = this.#tail.subarray(
          this.#tail.byteLength - this.#tailLimit,
        )
      }
    }
  }

  get hasOutput() {
    return this.#totalBytes > 0
  }

  watch(onOutput: (delta: string) => void): () => void {
    this.#observers.add(onOutput)
    return () => {
      this.#observers.delete(onOutput)
    }
  }

  async finish(): Promise<void> {
    const final = this.#decoder.end()
    if (final) for (const observer of this.#observers) observer(final)
    this.#log?.end()
    await this.#logClosed
  }

  async flush(): Promise<void> {
    if (!this.#log) return
    if (this.#log.writable) {
      // The published output path must contain every byte in this observation.
      await new Promise<void>((resolve) =>
        this.#log?.write("", () => resolve()),
      )
    }
    if (!this.#log.writable) await this.#logClosed
  }

  drain(
    maxBytes: number,
    final: boolean,
  ): {
    readonly text: string
    readonly originalBytes: number
  } {
    const buffered = Buffer.concat([this.#head, this.#tail])
    const endOfText = final
      ? buffered.length
      : completeUtf8Prefix(buffered, buffered.length)
    const retained = buffered.subarray(0, endOfText)
    const pending = buffered.subarray(endOfText)
    const originalBytes = this.#totalBytes - pending.length
    let text: string
    if (originalBytes <= maxBytes && originalBytes === retained.length) {
      text = retained.toString("utf8")
    } else {
      const headBytes = Math.floor(maxBytes * OUTPUT_HEAD_RATIO)
      const end = completeUtf8Prefix(
        retained,
        Math.min(headBytes, this.#head.length, retained.length),
      )
      const head = retained.subarray(0, end).toString("utf8")
      let start = Math.max(end, retained.length - (maxBytes - headBytes))
      while (
        start < retained.length &&
        ((retained[start] ?? 0) & 0xc0) === 0x80
      )
        start++
      const omitted = originalBytes - end - (retained.length - start)
      text = `${head}\n... ${omitted} bytes omitted ...\n${retained.subarray(start).toString("utf8")}`
    }
    // A pipe can split a valid UTF-8 character across separate observations.
    this.#head = Buffer.from(pending)
    this.#tail = Buffer.alloc(0)
    this.#totalBytes = pending.length
    return { text, originalBytes }
  }
}

function completeUtf8Prefix(bytes: Buffer, end: number): number {
  if (end === 0) return end
  let last = end - 1
  while (last > 0 && end - last < 4 && ((bytes[last] ?? 0) & 0xc0) === 0x80)
    last--
  const lead = bytes[last] ?? 0
  const width =
    lead >= 0xf0 && lead <= 0xf4
      ? 4
      : lead >= 0xe0 && lead <= 0xef
        ? 3
        : lead >= 0xc2 && lead <= 0xdf
          ? 2
          : 1
  return last + width > end ? last : end
}

function parseExecInput(
  input: unknown,
  maxCommandBytes: number,
):
  | { readonly ok: true; readonly value: ExecInput }
  | { readonly ok: false; readonly result: ToolExecutionResult } {
  if (!isRecord(input)) return invalid("exec_command input must be an object.")
  if (typeof input.cmd !== "string" || input.cmd.trim().length === 0) {
    return invalid("exec_command cmd must be a non-empty string.")
  }
  if (Buffer.byteLength(input.cmd, "utf8") > maxCommandBytes) {
    return invalid(
      `exec_command cmd exceeds ${maxCommandBytes} bytes.`,
      "command_too_large",
    )
  }
  if (input.workdir !== undefined && typeof input.workdir !== "string") {
    return invalid("exec_command workdir must be a string.")
  }
  if (input.tty !== undefined && typeof input.tty !== "boolean") {
    return invalid("exec_command tty must be a boolean.")
  }
  const yieldTimeMs = integerField(
    input.yield_time_ms,
    DEFAULT_EXEC_YIELD_MS,
    MIN_YIELD_MS,
    MAX_YIELD_MS,
  )
  if (!yieldTimeMs.ok) return invalid(`exec_command ${yieldTimeMs.message}`)
  const maxOutputTokens = positiveIntegerField(
    input.max_output_tokens,
    DEFAULT_MAX_OUTPUT_TOKENS,
  )
  if (!maxOutputTokens.ok)
    return invalid(`exec_command ${maxOutputTokens.message}`)
  const unknown = Object.keys(input).filter(
    (name) =>
      !["cmd", "workdir", "tty", "yield_time_ms", "max_output_tokens"].includes(
        name,
      ),
  )
  if (unknown.length > 0) {
    return invalid(`exec_command does not accept: ${unknown.join(", ")}.`)
  }
  return {
    ok: true,
    value: {
      cmd: input.cmd,
      tty: input.tty ?? false,
      yieldTimeMs: yieldTimeMs.value,
      maxOutputTokens: maxOutputTokens.value,
      ...(input.workdir === undefined ? {} : { workdir: input.workdir }),
    },
  }
}

function blockedCommandFailure(
  command: string,
  outcome: string,
): ToolExecutionResult | undefined {
  const blocked = matchBlockedCommand(command)
  if (!blocked) return
  return failure(
    "command_blocked",
    blocked.rule === "desktop_input"
      ? "Use the computer tool for macOS mouse or keyboard input. Connect Computer Use if it is disconnected."
      : `Command blocked by catastrophic-command fuse (${blocked.rule}). ${outcome}`,
    { blocked },
  )
}

function parseWriteInput(
  input: unknown,
):
  | { readonly ok: true; readonly value: WriteInput }
  | { readonly ok: false; readonly result: ToolExecutionResult } {
  if (!isRecord(input)) return invalid("write_stdin input must be an object.")
  if (
    !Number.isInteger(input.session_id) ||
    (input.session_id as number) <= 0
  ) {
    return invalid("write_stdin session_id must be a positive integer.")
  }
  if (input.chars !== undefined && typeof input.chars !== "string") {
    return invalid("write_stdin chars must be a string.")
  }
  const chars = input.chars ?? ""
  const yieldTimeMs = integerField(
    input.yield_time_ms,
    chars.length === 0 ? DEFAULT_EMPTY_POLL_MS : MIN_YIELD_MS,
    MIN_YIELD_MS,
    chars.length === 0 ? MAX_EMPTY_POLL_MS : MAX_YIELD_MS,
  )
  if (!yieldTimeMs.ok) return invalid(`write_stdin ${yieldTimeMs.message}`)
  const maxOutputTokens = positiveIntegerField(
    input.max_output_tokens,
    DEFAULT_MAX_OUTPUT_TOKENS,
  )
  if (!maxOutputTokens.ok)
    return invalid(`write_stdin ${maxOutputTokens.message}`)
  const unknown = Object.keys(input).filter(
    (name) =>
      !["session_id", "chars", "yield_time_ms", "max_output_tokens"].includes(
        name,
      ),
  )
  if (unknown.length > 0) {
    return invalid(`write_stdin does not accept: ${unknown.join(", ")}.`)
  }
  if (chars) {
    // A PTY can treat either CR or LF as Enter. Only normalize for inspection.
    const blocked = blockedCommandFailure(
      chars.replaceAll("\r", "\n"),
      "No input was sent.",
    )
    if (blocked) return { ok: false, result: blocked }
  }
  return {
    ok: true,
    value: {
      sessionId: input.session_id as number,
      chars,
      yieldTimeMs: yieldTimeMs.value,
      maxOutputTokens: maxOutputTokens.value,
    },
  }
}

function integerField(
  value: unknown,
  defaultValue: number,
  minimum: number,
  maximum: number,
):
  | { readonly ok: true; readonly value: number }
  | { readonly ok: false; readonly message: string } {
  const resolved = value ?? defaultValue
  return typeof resolved === "number" &&
    Number.isInteger(resolved) &&
    resolved >= minimum &&
    resolved <= maximum
    ? { ok: true, value: resolved }
    : {
        ok: false,
        message: `yield_time_ms must be an integer from ${minimum} to ${maximum}.`,
      }
}

function positiveIntegerField(
  value: unknown,
  defaultValue: number,
):
  | { readonly ok: true; readonly value: number }
  | { readonly ok: false; readonly message: string } {
  const resolved = value ?? defaultValue
  return typeof resolved === "number" &&
    Number.isInteger(resolved) &&
    resolved > 0
    ? { ok: true, value: resolved }
    : {
        ok: false,
        message: "max_output_tokens must be a positive integer.",
      }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function invalid(
  message: string,
  code = "invalid_tool_input",
): { readonly ok: false; readonly result: ToolExecutionResult } {
  return { ok: false, result: failure(code, message) }
}

function processResult({
  logReference,
  ...output
}: ProcessResult): ToolExecutionResult {
  // Polls have their own call IDs. Keep the original command's log identity
  // available for checkpoints without adding it to the script-visible output.
  const recoveryFiles = logReference ? [logReference] : []
  const unsent = "Input was not sent because the process had already exited."
  return {
    ...(output.input_sent === false
      ? { ok: false as const, code: "stdin_not_sent", message: unsent }
      : { ok: true as const }),
    output,
    content: JSON.stringify(output),
    presentation: {
      toModelContent(budget) {
        const header = [
          ...(output.input_sent === false ? [unsent] : []),
          output.session_id === undefined
            ? `Process exited with code ${output.exit_code}.`
            : `Process running with session ID ${output.session_id}. Use write_stdin to continue.`,
          `Wall time: ${output.wall_time_seconds} seconds.`,
          ...(output.output_file === undefined
            ? []
            : [
                `Command log: ${output.output_file}. Use read_file or a bounded command to inspect it.`,
              ]),
          ...(output.output_error === undefined ? [] : [output.output_error]),
        ].join("\n")
        if (fitText(header, budget) !== header) {
          if (output.output_file !== undefined) {
            const status =
              output.session_id === undefined
                ? `exit_code=${output.exit_code}`
                : `session_id=${output.session_id}`
            const compact = `${output.input_sent === false ? "input_sent=false " : ""}${status} ${output.output_file}`
            return {
              recoveryFiles,
              content: [{ type: "text", text: compact }],
              toolContentTruncated: true,
              ...(fitText(compact, budget) === compact
                ? {}
                : { recoveryControls: [compact] }),
            }
          }
          return {
            content: [
              {
                type: "text",
                text: fitText(header.replaceAll("\n", " "), budget),
              },
            ],
            toolContentTruncated: true,
          }
        }
        const body = headTailPreview(output.output, {
          maxBytes: budget.maxBytes - Buffer.byteLength(header) - 1,
          maxLines: budget.maxLines - header.split("\n").length,
        })
        return {
          recoveryFiles,
          content: [
            { type: "text", text: body === "" ? header : `${header}\n${body}` },
          ],
        }
      },
    },
  }
}

function failure(
  code: string,
  message: string,
  output?: JsonValue,
): ToolExecutionResult {
  return {
    ok: false,
    code,
    message,
    content: message,
    ...(output === undefined ? {} : { output }),
  }
}

function abortedBeforeStart(): ToolExecutionResult {
  return failure(
    "aborted",
    "Command aborted before start. No process was started.",
  )
}

function abortError(): DOMException {
  return new DOMException("The operation was aborted.", "AbortError")
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value))
}

function shellArguments(shell: string, command: string): string[] {
  const name = basename(shell).toLowerCase()
  if (name === "cmd" || name === "cmd.exe") return ["/d", "/s", "/c", command]
  if (name === "powershell" || name === "powershell.exe" || name === "pwsh") {
    return ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command]
  }
  // Do not let automatic startup files restore exports after policy filtering.
  if (name === "bash")
    return [
      "--noprofile",
      "--norc",
      "-pc",
      `set +o privileged\nshopt -s expand_aliases\n${command}`,
    ]
  if (name === "zsh") return ["-fc", `setopt RCS aliases\n${command}`]
  return ["-c", command]
}

function definedEnvironment(
  environment: NodeJS.ProcessEnv,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(environment).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  )
}

function firstCommandToken(command: string): string {
  return command.trimStart().split(/\s+/u, 1)[0]?.slice(0, 80) ?? ""
}
