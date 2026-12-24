import { randomUUID } from "node:crypto"
import { realpath } from "node:fs/promises"
import { resolve } from "node:path"
import { parseArgs } from "node:util"
import {
  flushRawStdout,
  takeOverStdout,
  writeRawStdout,
} from "../../kernel/output-guard.ts"
import type { ModelSelection } from "../../protocol/event-primitives.ts"
import type {
  AppSessionEventEnvelope,
  TokenUsage,
  TurnOutcome,
} from "../../protocol/events.ts"
import {
  MAX_EXEC_TIMEOUT_MS,
  type NonInteractiveApprovalMode,
} from "../../protocol/input-queue.ts"
import type { SessionTurnSummary } from "../../protocol/session-turns.ts"
import { completedAnswer } from "../../shared/completed-answer.ts"
import {
  createExecutionViewState,
  reduceExecutionView,
} from "../../shared/execution-view.ts"
import { ApiRequestError } from "../../shared/rpc-client.ts"
import {
  type ResolvedServerConnection,
  requireServerConnection,
} from "../connection.ts"
import {
  CliError,
  EXIT_CONNECTION,
  EXIT_FAILED,
  EXIT_OK,
  EXIT_TIMEOUT,
  EXIT_USAGE,
  signalExitCode,
} from "../exit-codes.ts"
import { resolveCliHome } from "../home.ts"

const EXEC_USAGE = `Usage: yakitori exec [options] [prompt | -]

Options:
  --json                       Emit one final JSON result object on stdout
  --jsonl                      Stream NDJSON events plus final JSON object on stdout
  --session <id>               Continue an existing native session (must be idle)
  --cwd <dir>                  Working directory for a new session (default: current directory)
  --model <provider/model|id>  Model override for this execution
  --effort <level>             Reasoning effort override (requires --model or default model)
  --approval <deny|auto>       Non-interactive tool approval mode (default: deny)
  --auto                       Shorthand for --approval auto
  --timeout <duration>         Execution timeout (e.g. 30s, 5m, 120000ms)
  --server <url>               Connect to an explicit local server URL
  --standalone                 Run with a private transient server
  --home <dir>                 Yakitori home directory
  --help                       Show this help`

type ExecResultPayload =
  | Readonly<{
      version: 1
      ok: true
      sessionId: string
      rolloutId: string
      turnId: string
      requestId: string
      status: "completed"
      answer: string
      incomplete?: boolean
      usage?: TokenUsage
    }>
  | Readonly<{
      version: 1
      ok: false
      sessionId?: string
      rolloutId?: string
      turnId?: string
      requestId?: string
      status?: string
      error: Readonly<{ code: string; message: string }>
    }>

export async function runExecCommand(args: readonly string[]): Promise<number> {
  let parsed: ReturnType<typeof parseArgs>
  try {
    parsed = parseArgs({
      args: [...args],
      allowPositionals: true,
      options: {
        json: { type: "boolean" },
        jsonl: { type: "boolean" },
        session: { type: "string" },
        cwd: { type: "string" },
        model: { type: "string" },
        effort: { type: "string" },
        approval: { type: "string" },
        auto: { type: "boolean" },
        timeout: { type: "string" },
        server: { type: "string" },
        standalone: { type: "boolean" },
        home: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    })
  } catch (error) {
    throw new CliError(
      error instanceof Error ? error.message : "Invalid exec arguments.",
      EXIT_USAGE,
      "invalid_arguments",
      error,
    )
  }

  if (parsed.values.help) {
    process.stdout.write(`${EXEC_USAGE}\n`)
    return EXIT_OK
  }
  if (parsed.values.json && parsed.values.jsonl) {
    throw new CliError(
      "--json and --jsonl cannot be combined.",
      EXIT_USAGE,
      "invalid_arguments",
    )
  }
  if (parsed.values.server !== undefined && parsed.values.standalone) {
    throw new CliError(
      "--server and --standalone cannot be combined.",
      EXIT_USAGE,
      "invalid_arguments",
    )
  }

  const outputMode: "text" | "json" | "jsonl" = parsed.values.jsonl
    ? "jsonl"
    : parsed.values.json
      ? "json"
      : "text"
  takeOverStdout()

  const approvalMode = parseApprovalMode(
    parsed.values.approval,
    parsed.values.auto === true,
  )
  const timeoutMs =
    typeof parsed.values.timeout === "string"
      ? parseDurationMs(parsed.values.timeout)
      : undefined
  const prompt = await resolvePrompt(parsed.positionals)
  const home = resolveCliHome(
    typeof parsed.values.home === "string" ? parsed.values.home : undefined,
  )
  const explicitCwd =
    typeof parsed.values.cwd === "string"
      ? resolve(parsed.values.cwd)
      : undefined
  const targetWorkingDirectory = explicitCwd ?? process.cwd()
  const existingSessionId =
    typeof parsed.values.session === "string"
      ? parsed.values.session
      : undefined
  const explicitServer =
    typeof parsed.values.server === "string" ? parsed.values.server : undefined
  const standalone = parsed.values.standalone === true
  const modelFlag =
    typeof parsed.values.model === "string" ? parsed.values.model : undefined
  const effortFlag =
    typeof parsed.values.effort === "string" ? parsed.values.effort : undefined

  const emitLine = async (value: unknown): Promise<void> => {
    await writeRawStdout(`${JSON.stringify(value)}\n`)
  }

  const connection = await requireServerConnection({
    home,
    ...(explicitServer === undefined ? {} : { server: explicitServer }),
    standalone,
    allowAutostart: true,
    workspace: targetWorkingDirectory,
    clientName: "yakitori-exec",
  })

  try {
    const modelSelection =
      modelFlag === undefined && effortFlag === undefined
        ? undefined
        : await resolveModelSelection(connection, modelFlag, effortFlag)

    let sessionId: string
    if (existingSessionId !== undefined) {
      const read = await readExistingNativeSession(
        connection,
        existingSessionId,
      )
      if (explicitCwd !== undefined && read.workingDirectory !== undefined) {
        const [want, actual] = await Promise.all([
          realpath(explicitCwd).catch(() => explicitCwd),
          realpath(read.workingDirectory).catch(() => read.workingDirectory),
        ])
        if (want !== actual) {
          throw new CliError(
            `--cwd (${want}) does not match session ${existingSessionId} working directory (${actual}).`,
            EXIT_USAGE,
            "cwd_mismatch",
          )
        }
      }
      sessionId = existingSessionId
    } else {
      const created = await connection.client.request("session/create", {
        workingDirectory: targetWorkingDirectory,
      })
      sessionId = created.session.id
    }

    const requestId = `exec_${randomUUID()}`
    return await executeTurnAndWait({
      connection,
      home,
      explicitServer,
      standalone,
      sessionId,
      requestId,
      prompt,
      modelSelection,
      approvalMode,
      timeoutMs,
      outputMode,
      emitLine,
    })
  } finally {
    await connection.close()
  }
}

async function executeTurnAndWait(input: {
  readonly connection: ResolvedServerConnection
  readonly home: string
  readonly explicitServer: string | undefined
  readonly standalone: boolean
  readonly sessionId: string
  readonly requestId: string
  readonly prompt: string
  readonly modelSelection: ModelSelection | undefined
  readonly approvalMode: NonInteractiveApprovalMode
  readonly timeoutMs: number | undefined
  readonly outputMode: "text" | "json" | "jsonl"
  readonly emitLine: (value: unknown) => Promise<void>
}): Promise<number> {
  const { connection, sessionId, requestId } = input
  const bufferedEvents: AppSessionEventEnvelope[] = []
  let targetRolloutId: string | undefined
  let targetTurnId: string | undefined
  let submitted = false
  let finished = false
  let exitSignal: NodeJS.Signals | undefined

  const streamReady = Promise.withResolvers<void>()
  const settled = Promise.withResolvers<
    | Readonly<{
        kind: "completed"
        turnId: string
        rolloutId: string
        outcome: TurnOutcome
        usage?: TokenUsage
        events: readonly AppSessionEventEnvelope[]
      }>
    | Readonly<{ kind: "disconnected"; error: unknown }>
    | Readonly<{ kind: "reset"; reason: string }>
    | Readonly<{ kind: "timeout" }>
    | Readonly<{ kind: "signal"; signal: NodeJS.Signals }>
  >()

  const checkEvent = (event: AppSessionEventEnvelope): void => {
    bufferedEvents.push(event)
    if (input.outputMode === "jsonl" && targetTurnId !== undefined) {
      void input
        .emitLine({
          type: "event",
          sessionId: event.sessionId,
          seq: event.seq,
          eventType: event.type,
          data: event.data,
        })
        .catch(() => {})
    }
    if (
      event.type === "turn.completed" &&
      targetTurnId !== undefined &&
      event.data.turnId === targetTurnId
    ) {
      if (!finished) {
        finished = true
        settled.resolve({
          kind: "completed",
          turnId: targetTurnId,
          rolloutId: targetRolloutId ?? "",
          outcome: event.data.outcome,
          ...(event.data.usage === undefined
            ? {}
            : { usage: event.data.usage }),
          events: [...bufferedEvents],
        })
      }
    }
  }

  const stream = connection.client.openSessionStream(sessionId, 0, {
    onSnapshot(snapshot) {
      if (
        targetRolloutId !== undefined &&
        snapshot.session.rolloutId !== targetRolloutId
      ) {
        if (!finished) {
          finished = true
          settled.resolve({
            kind: "reset",
            reason: "Session rollout changed during execution.",
          })
        }
      }
    },
    onEvent: checkEvent,
    onTransient(event) {
      if (
        input.outputMode === "jsonl" &&
        targetTurnId !== undefined &&
        event.type === "assistant.delta" &&
        event.turnId === targetTurnId
      ) {
        void input
          .emitLine({
            type: "delta",
            sessionId: event.sessionId,
            turnId: event.turnId,
            delta: event.delta,
          })
          .catch(() => {})
      }
    },
    onReady() {
      streamReady.resolve()
    },
    onHistoryReset() {
      if (submitted && !finished) {
        finished = true
        settled.resolve({
          kind: "reset",
          reason: "Session history was reset or deleted during execution.",
        })
      }
    },
    onDisconnected(error) {
      if (!finished) {
        finished = true
        settled.resolve({ kind: "disconnected", error })
      }
    },
    onError(error) {
      streamReady.reject(error)
      if (!finished) {
        finished = true
        settled.resolve({
          kind: "reset",
          reason:
            error instanceof Error ? error.message : "Session stream failed.",
        })
      }
    },
  })

  const onSignal = (signal: NodeJS.Signals): void => {
    if (exitSignal !== undefined) return
    exitSignal = signal
    if (targetTurnId !== undefined) {
      void connection.client
        .request("session/turn/cancel", {
          sessionId,
          turnId: targetTurnId,
          reason: `CLI received ${signal}`,
        })
        .catch(() => {})
    }
    if (!finished) {
      finished = true
      settled.resolve({ kind: "signal", signal })
    }
  }
  process.on("SIGINT", onSignal)
  process.on("SIGTERM", onSignal)

  const timeoutTimer =
    input.timeoutMs === undefined
      ? undefined
      : setTimeout(() => {
          if (targetTurnId !== undefined) {
            void connection.client
              .request("session/turn/cancel", {
                sessionId,
                turnId: targetTurnId,
                reason: `Execution timed out after ${input.timeoutMs}ms.`,
              })
              .catch(() => {})
          }
          if (!finished) {
            finished = true
            settled.resolve({ kind: "timeout" })
          }
        }, input.timeoutMs)
  timeoutTimer?.unref()

  try {
    await streamReady.promise
    let execResponse: {
      readonly sessionId: string
      readonly rolloutId: string
      readonly turnId: string
      readonly requestId: string
    }
    try {
      submitted = true
      execResponse = await connection.client.request("session/exec", {
        sessionId,
        requestId,
        content: {
          kind: "input",
          text: input.prompt,
          elements: [],
          attachments: [],
        },
        ...(input.modelSelection === undefined
          ? {}
          : { modelSelection: input.modelSelection }),
        approvalMode: input.approvalMode,
        ...(input.timeoutMs === undefined
          ? {}
          : { timeoutMs: input.timeoutMs }),
      })
    } catch (error) {
      throw mapExecRpcError(error)
    }

    targetRolloutId = execResponse.rolloutId
    targetTurnId = execResponse.turnId

    // The turn could have already completed before the RPC acknowledgement returned.
    const alreadyCompleted = bufferedEvents.find(
      (event) =>
        event.type === "turn.completed" && event.data.turnId === targetTurnId,
    )
    if (
      alreadyCompleted !== undefined &&
      alreadyCompleted.type === "turn.completed" &&
      !finished
    ) {
      finished = true
      settled.resolve({
        kind: "completed",
        turnId: targetTurnId,
        rolloutId: targetRolloutId,
        outcome: alreadyCompleted.data.outcome,
        ...(alreadyCompleted.data.usage === undefined
          ? {}
          : { usage: alreadyCompleted.data.usage }),
        events: [...bufferedEvents],
      })
    }

    const resolution = await settled.promise

    if (resolution.kind === "completed") {
      return await emitCompletedOutcome({
        sessionId,
        rolloutId: resolution.rolloutId,
        turnId: resolution.turnId,
        requestId,
        outcome: resolution.outcome,
        ...(resolution.usage === undefined ? {} : { usage: resolution.usage }),
        events: resolution.events,
        outputMode: input.outputMode,
        emitLine: input.emitLine,
      })
    }

    if (resolution.kind === "disconnected") {
      const recovered = await tryRecoverTurnOutcome({
        home: input.home,
        explicitServer: input.explicitServer,
        standalone: input.standalone,
        sessionId,
        requestId,
        rolloutId: targetRolloutId,
        turnId: targetTurnId,
      })
      if (recovered !== undefined) {
        return await emitCompletedOutcome({
          sessionId,
          rolloutId: recovered.rolloutId,
          turnId: recovered.turnId,
          requestId,
          outcome: recovered.outcome,
          ...(recovered.usage === undefined ? {} : { usage: recovered.usage }),
          events: recovered.events,
          outputMode: input.outputMode,
          emitLine: input.emitLine,
        })
      }
      return await emitErrorResult(
        {
          version: 1,
          ok: false,
          sessionId,
          ...(targetRolloutId === undefined
            ? {}
            : { rolloutId: targetRolloutId }),
          ...(targetTurnId === undefined ? {} : { turnId: targetTurnId }),
          requestId,
          error: {
            code: "outcome_unknown",
            message:
              "Connection lost after input submission; execution outcome is unknown.",
          },
        },
        EXIT_CONNECTION,
        input.outputMode,
        input.emitLine,
      )
    }

    if (resolution.kind === "timeout") {
      return await emitErrorResult(
        {
          version: 1,
          ok: false,
          sessionId,
          ...(targetRolloutId === undefined
            ? {}
            : { rolloutId: targetRolloutId }),
          ...(targetTurnId === undefined ? {} : { turnId: targetTurnId }),
          requestId,
          status: "timed_out",
          error: {
            code: "timeout",
            message: `Execution timed out after ${input.timeoutMs}ms.`,
          },
        },
        EXIT_TIMEOUT,
        input.outputMode,
        input.emitLine,
      )
    }

    if (resolution.kind === "signal") {
      return await emitErrorResult(
        {
          version: 1,
          ok: false,
          sessionId,
          ...(targetRolloutId === undefined
            ? {}
            : { rolloutId: targetRolloutId }),
          ...(targetTurnId === undefined ? {} : { turnId: targetTurnId }),
          requestId,
          status: "interrupted",
          error: {
            code: "interrupted",
            message: `Execution interrupted by ${resolution.signal}.`,
          },
        },
        signalExitCode(resolution.signal),
        input.outputMode,
        input.emitLine,
      )
    }

    return await emitErrorResult(
      {
        version: 1,
        ok: false,
        sessionId,
        ...(targetRolloutId === undefined
          ? {}
          : { rolloutId: targetRolloutId }),
        ...(targetTurnId === undefined ? {} : { turnId: targetTurnId }),
        requestId,
        status: "interrupted",
        error: {
          code: "session_reset",
          message: resolution.reason,
        },
      },
      EXIT_FAILED,
      input.outputMode,
      input.emitLine,
    )
  } finally {
    if (timeoutTimer !== undefined) clearTimeout(timeoutTimer)
    process.off("SIGINT", onSignal)
    process.off("SIGTERM", onSignal)
    stream.close()
  }
}

async function emitCompletedOutcome(input: {
  readonly sessionId: string
  readonly rolloutId: string
  readonly turnId: string
  readonly requestId: string
  readonly outcome: TurnOutcome
  readonly usage?: TokenUsage
  readonly events: readonly AppSessionEventEnvelope[]
  readonly outputMode: "text" | "json" | "jsonl"
  readonly emitLine: (value: unknown) => Promise<void>
}): Promise<number> {
  const { outcome, events } = input
  if (outcome.status !== "completed" || outcome.reason === "refused") {
    const isRefused =
      outcome.status === "completed" && outcome.reason === "refused"
    const code = isRefused
      ? "refused"
      : outcome.status === "interrupted" || outcome.status === "cancelled"
        ? outcome.status
        : "turn_failed"
    const message = isRefused
      ? "Model refused to complete the request."
      : outcome.status === "failed"
        ? outcome.error.message
        : `Turn ended with status ${outcome.status}.`
    return emitErrorResult(
      {
        version: 1,
        ok: false,
        sessionId: input.sessionId,
        rolloutId: input.rolloutId,
        turnId: input.turnId,
        requestId: input.requestId,
        status: isRefused ? "refused" : outcome.status,
        error: { code, message },
      },
      EXIT_FAILED,
      input.outputMode,
      input.emitLine,
    )
  }

  let viewState = createExecutionViewState()
  for (const event of events) {
    viewState = reduceExecutionView(viewState, { type: "durable", event })
  }
  const turnEntries = viewState.entries.filter(
    (entry) => "turnId" in entry && entry.turnId === input.turnId,
  )
  const final = completedAnswer(turnEntries, outcome.answerItemIds)
  const answer = final?.entry.text ?? ""
  const payload: ExecResultPayload = {
    version: 1,
    ok: true,
    sessionId: input.sessionId,
    rolloutId: input.rolloutId,
    turnId: input.turnId,
    requestId: input.requestId,
    status: "completed",
    answer,
    ...(final?.entry.incomplete ? { incomplete: true } : {}),
    ...(input.usage === undefined ? {} : { usage: input.usage }),
  }
  if (input.outputMode === "text") {
    if (answer.length > 0) {
      await writeRawStdout(answer.endsWith("\n") ? answer : `${answer}\n`)
    }
  } else {
    await input.emitLine(payload)
  }
  await flushRawStdout()
  return EXIT_OK
}

async function emitErrorResult(
  payload: Extract<ExecResultPayload, { ok: false }>,
  exitCode: number,
  outputMode: "text" | "json" | "jsonl",
  emitLine: (value: unknown) => Promise<void>,
): Promise<number> {
  if (outputMode === "text") {
    process.stderr.write(`yakitori: ${payload.error.message}\n`)
  } else {
    await emitLine(payload)
    await flushRawStdout()
  }
  return exitCode
}

async function tryRecoverTurnOutcome(input: {
  readonly home: string
  readonly explicitServer: string | undefined
  readonly standalone: boolean
  readonly sessionId: string
  readonly requestId: string
  readonly rolloutId: string | undefined
  readonly turnId: string | undefined
}): Promise<
  | Readonly<{
      rolloutId: string
      turnId: string
      outcome: TurnOutcome
      usage?: TokenUsage
      events: readonly AppSessionEventEnvelope[]
    }>
  | undefined
> {
  if (input.standalone) return undefined
  const lookupTurnId = input.turnId ?? input.requestId
  let connection: ResolvedServerConnection
  try {
    connection = await requireServerConnection({
      home: input.home,
      ...(input.explicitServer === undefined
        ? {}
        : { server: input.explicitServer }),
      allowAutostart: false,
      clientName: "yakitori-exec-recovery",
      connectionTimeoutMs: 2_000,
      requestTimeoutMs: 5_000,
    })
  } catch {
    return undefined
  }
  try {
    const turns = await connection.client.request("session/turns/list", {
      sessionId: input.sessionId,
      aroundTurnId: lookupTurnId,
      view: "summary",
      limit: 5,
    })
    if (turns.view !== "summary") return undefined
    if (
      input.rolloutId !== undefined &&
      turns.rolloutId !== input.rolloutId
    ) {
      return undefined
    }
    const turn: SessionTurnSummary | undefined = turns.turns.find(
      (entry) => entry.turnId === lookupTurnId,
    )
    if (turn === undefined) return undefined
    const completed = turn.events.find(
      (event) =>
        event.type === "turn.completed" && event.data.turnId === lookupTurnId,
    )
    if (completed === undefined || completed.type !== "turn.completed") {
      return undefined
    }
    return {
      rolloutId: turns.rolloutId,
      turnId: lookupTurnId,
      outcome: completed.data.outcome,
      ...(completed.data.usage === undefined
        ? {}
        : { usage: completed.data.usage }),
      events: turn.events,
    }
  } catch {
    return undefined
  } finally {
    await connection.close()
  }
}

async function readExistingNativeSession(
  connection: ResolvedServerConnection,
  sessionId: string,
): Promise<{ readonly workingDirectory?: string }> {
  try {
    const read = await connection.client.request("session/read", { sessionId })
    return {
      ...(read.session.workingDirectory === undefined
        ? {}
        : { workingDirectory: read.session.workingDirectory }),
    }
  } catch (error) {
    throw mapExecRpcError(error)
  }
}

async function resolveModelSelection(
  connection: ResolvedServerConnection,
  modelFlag: string | undefined,
  effortFlag: string | undefined,
): Promise<ModelSelection> {
  const list = await connection.client.request("provider/list", {})
  const providers = list.providers
  if (modelFlag === undefined) {
    const available = providers.find((p) => p.availability === "available")
    const model = available?.models[0]
    if (available === undefined || model === undefined) {
      throw new CliError(
        "--effort requires --model when no default available model can be resolved.",
        EXIT_USAGE,
        "invalid_arguments",
      )
    }
    return {
      provider: available.name,
      model: model.id,
      ...(effortFlag === undefined ? {} : { effort: effortFlag }),
    }
  }

  const slashIndex = modelFlag.indexOf("/")
  if (slashIndex > 0) {
    const prefix = modelFlag.slice(0, slashIndex)
    const remainder = modelFlag.slice(slashIndex + 1)
    const providerMatch = providers.find((p) => p.name === prefix)
    if (providerMatch !== undefined) {
      return {
        provider: providerMatch.name,
        model: remainder,
        ...(effortFlag === undefined ? {} : { effort: effortFlag }),
      }
    }
  }

  const matches = providers.flatMap((provider) =>
    provider.models
      .filter((model) => model.id === modelFlag)
      .map((model) => ({ provider: provider.name, model: model.id })),
  )
  if (matches.length === 1 && matches[0] !== undefined) {
    return {
      provider: matches[0].provider,
      model: matches[0].model,
      ...(effortFlag === undefined ? {} : { effort: effortFlag }),
    }
  }
  if (matches.length > 1) {
    const candidates = matches.map((m) => `${m.provider}/${m.model}`).join(", ")
    throw new CliError(
      `Ambiguous --model "${modelFlag}". Specify provider/model: ${candidates}.`,
      EXIT_USAGE,
      "ambiguous_model",
    )
  }
  throw new CliError(
    `Model "${modelFlag}" was not found. Use provider/model format.`,
    EXIT_USAGE,
    "unknown_model",
  )
}

async function resolvePrompt(positionals: readonly string[]): Promise<string> {
  if (positionals.length === 1 && positionals[0] === "-") {
    return readStdinPrompt()
  }
  if (positionals.length > 0) {
    const text = positionals.join(" ").trim()
    if (text.length === 0) {
      throw new CliError("Prompt cannot be empty.", EXIT_USAGE, "empty_prompt")
    }
    return text
  }
  if (!process.stdin.isTTY) {
    return readStdinPrompt()
  }
  throw new CliError(
    "A prompt is required (pass as an argument, use '-', or pipe via stdin).",
    EXIT_USAGE,
    "missing_prompt",
  )
}

async function readStdinPrompt(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk)
  }
  const text = Buffer.concat(chunks).toString("utf8").trim()
  if (text.length === 0) {
    throw new CliError(
      "Prompt from stdin was empty.",
      EXIT_USAGE,
      "empty_prompt",
    )
  }
  return text
}

function parseApprovalMode(
  approvalFlag: unknown,
  autoFlag: boolean,
): NonInteractiveApprovalMode {
  if (approvalFlag !== undefined && autoFlag) {
    throw new CliError(
      "--approval and --auto cannot be combined.",
      EXIT_USAGE,
      "invalid_arguments",
    )
  }
  if (autoFlag || approvalFlag === "auto") return "noninteractive-auto"
  if (approvalFlag === undefined || approvalFlag === "deny") {
    return "noninteractive-deny"
  }
  throw new CliError(
    `Unsupported --approval value "${String(approvalFlag)}". Expected deny or auto.`,
    EXIT_USAGE,
    "invalid_arguments",
  )
}

function parseDurationMs(text: string): number {
  const match = /^(\d+)(ms|s|m)?$/.exec(text.trim())
  if (!match) {
    throw new CliError(
      `Invalid --timeout duration "${text}". Expected e.g. 30s, 5m, or 15000ms.`,
      EXIT_USAGE,
      "invalid_arguments",
    )
  }
  const amount = Number(match[1])
  const unit = match[2] ?? "ms"
  const multiplier = unit === "m" ? 60_000 : unit === "s" ? 1_000 : 1
  const ms = amount * multiplier
  if (!Number.isInteger(ms) || ms <= 0 || ms > MAX_EXEC_TIMEOUT_MS) {
    throw new CliError(
      `Invalid --timeout duration "${text}". Expected 1 to ${MAX_EXEC_TIMEOUT_MS}ms.`,
      EXIT_USAGE,
      "invalid_arguments",
    )
  }
  return ms
}

function mapExecRpcError(error: unknown): CliError {
  if (error instanceof CliError) return error
  if (error instanceof ApiRequestError) {
    const details =
      typeof error.data === "object" &&
      error.data !== null &&
      "details" in error.data &&
      typeof (error.data as { details?: unknown }).details === "object" &&
      (error.data as { details?: unknown }).details !== null
        ? ((error.data as { details: Record<string, unknown> }).details)
        : undefined
    const reason =
      typeof details?.reason === "string" ? details.reason : undefined
    if (reason === "unsupported_engine") {
      return new CliError(error.message, EXIT_FAILED, "unsupported_engine", error)
    }
    if (reason === "session_busy") {
      return new CliError(error.message, EXIT_FAILED, "session_busy", error)
    }
    return new CliError(
      error.message,
      EXIT_FAILED,
      reason ?? error.code ?? "rpc_error",
      error,
    )
  }
  return new CliError(
    error instanceof Error ? error.message : String(error),
    EXIT_FAILED,
    "exec_failed",
    error,
  )
}
