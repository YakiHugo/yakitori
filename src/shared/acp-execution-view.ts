import type {
  EngineEvent,
  EnginePromptCapabilities,
  EngineSessionSnapshot,
} from "../protocol/engine.ts"
import type {
  CitationSource,
  ExecutionEntry,
  ExecutionView,
  ReplayedInputPart,
  TurnTiming,
} from "../protocol/execution-view.ts"
import { createUserInput } from "../protocol/user-input.ts"
import type { SessionPlan } from "../protocol/user-interaction.ts"
import {
  acpMessageContent,
  acpRecord,
  acpString,
} from "./acp-message-content.ts"
import { type AcpToolEntry, projectAcpTool } from "./acp-tool-activity.ts"
import {
  createExecutionViewState,
  projectExecutionView,
} from "./execution-view.ts"
import { sidePromptReceipt } from "./acp-side-chat.ts"
import {
  INPUT_CONTEXT_HEADER,
  matchesReplayedInputContext,
} from "./input-context.ts"
import { scanModelText } from "./model-text.ts"

type ObservedEvent = EngineSessionSnapshot["events"][number]
type Permission = Extract<EngineEvent, { type: "permission.requested" }>
type TextEntry = Extract<ExecutionEntry, { kind: "assistant" | "reasoning" }>
type UserInput = Extract<ExecutionEntry, { kind: "user_input" }>

type Turn = {
  id: string
  startedAt: string
  completedAt?: string
  completionSeq?: number
  background?: true
  replayed?: boolean
  input?: UserInput
  inputMessageId?: string
  entries: ExecutionEntry[]
  openText?: number
}
type ReplayedTurn = Readonly<{ turn: Turn; observedBefore: number }>

export function engineInputAwaitingAcknowledgement(
  receipt: EngineSessionSnapshot["requests"][number],
): boolean {
  // A disconnected turn can have an unknown outcome after admission was recorded.
  return (
    receipt.status === "pending" ||
    (receipt.status === "unknown" &&
      receipt.turnId === undefined &&
      !receipt.acknowledged)
  )
}

export function projectEngineSession(snapshot: EngineSessionSnapshot) {
  const projection = createEngineSessionProjection()
  projection.append(snapshot.events)
  return projection.view(snapshot)
}

export function createEngineSessionProjection() {
  let controls: readonly AcpConfigControl[] = []
  let commands: readonly AcpSlashCommand[] = []
  let usage: { used: number; size: number } | undefined
  let prompt: EnginePromptCapabilities | undefined
  const observed = createObservedProjection()
  let replayed = createObservedProjection(true)
  const pendingReplay: ObservedEvent[] = []
  let history: ReplayedTurn[] = []
  let orderChanged = true
  let ordered: Turn[] = []
  let entries: ExecutionEntry[] = []
  let timings: Record<string, TurnTiming> = {}
  const ranges = new Map<Turn, { start: number; length: number }>()
  const textCache = new WeakMap<TextEntry, ExecutionEntry>()
  const base = projectExecutionView(createExecutionViewState())
  const replayMarkers = new Map<Turn, string>()
  const replayContextTurns = new Set<Turn>()
  const replayInputs = new Map<Turn, UserInput>()
  let previousRequests: EngineSessionSnapshot["requests"] | undefined
  let replayReceipts = new Map<
    string,
    EngineSessionSnapshot["requests"][number]
  >()

  function commitReplay(count: unknown) {
    // Pages can split a load, and an interrupted journal write can leave a
    // prefix of an older attempt. Only the completed load owns the last N frames.
    const length = count === undefined ? pendingReplay.length : count
    if (
      typeof length === "number" &&
      Number.isSafeInteger(length) &&
      length > 0 &&
      length <= pendingReplay.length
    ) {
      const batch = pendingReplay.slice(-length)
      replayed = createObservedProjection(true)
      replayed.append(batch)
      for (const { event } of batch)
        if (event.type === "session.update") applyChrome(event.update)
      replayMarkers.clear()
      replayContextTurns.clear()
      replayInputs.clear()
      // A repeated prefix still predates prompts sent since the earlier load.
      // Only the newly loaded suffix can overlap those prompts.
      let samePrefix = true
      history = [...replayed.turns.values()].map((turn, index) => {
        const prior = history[index]
        if (samePrefix && prior && sameReplayedTurn(prior.turn, turn))
          return { turn, observedBefore: prior.observedBefore }
        samePrefix = false
        return { turn, observedBefore: observed.turns.size }
      })
      orderChanged = true
    }
    pendingReplay.length = 0
  }

  function append(envelopes: readonly ObservedEvent[]) {
    for (const envelope of envelopes) {
      const { event } = envelope
      if (event.type === "session.update" && event.replayed) {
        pendingReplay.push(envelope)
        continue
      }
      const oldCount = observed.turns.size
      observed.append([envelope])
      // Reconcile loaded history when its identities or the turn order may
      // have changed. An ordinary active text chunk only edits its own turn.
      if (
        observed.turns.size !== oldCount ||
        (history.at(-1)?.observedBefore &&
          (event.type === "input.submitted" ||
            event.type === "turn.status" ||
            (event.type === "session.update" &&
              (event.update.sessionUpdate === "user_message_chunk" ||
                (event.turnId &&
                  observed.turns.get(event.turnId)?.completedAt !==
                    undefined)))))
      )
        orderChanged = true
      if (event.type !== "session.update") continue
      if (event.update.sessionUpdate === "session_initialized")
        commitReplay(event.update.replayedUpdateCount)
      applyChrome(event.update)
    }
  }

  function applyChrome(update: Record<string, unknown>) {
    controls = applyAcpConfig(controls, update)
    if (
      update.sessionUpdate === "session_initialized" &&
      update.promptCapabilities !== undefined
    ) {
      const capabilities = acpRecord(update.promptCapabilities)
      prompt = {
        ...(capabilities.image === true ? { image: true } : {}),
        ...(capabilities.embeddedContext === true
          ? { embeddedContext: true }
          : {}),
      }
    }
    commands = applyAcpCommands(commands, update)
    if (
      update.sessionUpdate === "usage_update" &&
      typeof update.used === "number" &&
      Number.isSafeInteger(update.used) &&
      update.used >= 0 &&
      typeof update.size === "number" &&
      Number.isSafeInteger(update.size) &&
      update.size > 0
    )
      usage = { used: update.used, size: update.size }
  }

  function renderTurn(turn: Turn) {
    const input = replayInputs.get(turn) ?? turn.input
    const rows = input ? [input, ...turn.entries] : turn.entries
    return rows.map((entry) => {
      if (entry.kind !== "assistant") return entry
      const cached = textCache.get(entry)
      if (cached) return cached
      const row = {
        ...entry,
        text: scanModelText(entry.text, entry.status !== "streaming").text,
      }
      textCache.set(entry, row)
      return row
    })
  }
  function timing(turn: Turn): TurnTiming {
    const input = replayInputs.get(turn) ?? turn.input
    return {
      ...(turn.replayed
        ? { outcome: { status: "completed" } }
        : { startedAt: turn.startedAt }),
      ...(turn.completedAt === undefined
        ? {}
        : { completedAt: turn.completedAt }),
      ...(turn.completionSeq !== undefined && {
        completionSeq: turn.completionSeq,
      }),
      ...(input === undefined ? {} : { inputId: input.inputId }),
    }
  }

  function view(snapshot: Pick<EngineSessionSnapshot, "session" | "requests">) {
    replayed.settleReplay()
    for (const turn of replayed.dirty) {
      if (replayInputs.has(turn) || !turn.input) continue
      const id = sidePromptReceipt(turn.input.text)
      if (id) {
        replayMarkers.set(turn, id)
        replayContextTurns.delete(turn)
      } else if (turn.input.text.includes(INPUT_CONTEXT_HEADER))
        replayContextTurns.add(turn)
    }
    if (
      (replayMarkers.size || replayContextTurns.size) &&
      previousRequests !== snapshot.requests
    ) {
      previousRequests = snapshot.requests
      replayReceipts = new Map(
        snapshot.requests.map((request) => [request.requestId, request]),
      )
    }
    const toReplayInput = (
      turn: Turn,
      receipt: EngineSessionSnapshot["requests"][number],
    ): UserInput => ({
      kind: "user_input",
      inputId: receipt.requestId,
      requestId: receipt.requestId,
      text: receipt.input.text,
      content: receipt.input.content ?? createUserInput(receipt.input.text),
      at: turn.input?.at ?? turn.startedAt,
      ...(receipt.input.content?.references
        ? { contextAttachments: receipt.input.content.references }
        : {}),
    })
    for (const [turn, id] of replayMarkers) {
      const receipt = replayReceipts.get(id)
      if (!turn.input || !receipt) continue
      // Keep the observed wire input intact so later replay chunks still append
      // to the complete prompt, and reconcile using the authored receipt.
      replayInputs.set(turn, toReplayInput(turn, receipt))
      replayMarkers.delete(turn)
      orderChanged = true
    }
    if (replayContextTurns.size) {
      const claimed = new Set(
        [...replayInputs.values()].flatMap((input) =>
          input.requestId ? [input.requestId] : [],
        ),
      )
      for (const turn of replayContextTurns) {
        if (!turn.input) continue
        const replayedText = turn.input.text
        const receipt = snapshot.requests.find(
          (candidate) =>
            !claimed.has(candidate.requestId) &&
            candidate.input.content?.references?.length &&
            matchesReplayedInputContext(
              replayedText,
              candidate.input.text,
              candidate.input.content.references,
            ),
        )
        if (!receipt) continue
        claimed.add(receipt.requestId)
        replayInputs.set(turn, toReplayInput(turn, receipt))
        replayContextTurns.delete(turn)
        orderChanged = true
      }
    }
    const dirty = new Set([...observed.dirty, ...replayed.dirty])
    if (orderChanged) {
      ordered = orderEngineTurns(observed, history, replayInputs)
      ranges.clear()
      entries = []
      timings = {}
      for (const turn of ordered) {
        const rows = renderTurn(turn)
        ranges.set(turn, { start: entries.length, length: rows.length })
        for (const row of rows) entries.push(row)
        timings[turn.id] = timing(turn)
      }
      orderChanged = false
    } else if (dirty.size) {
      entries = entries.slice()
      timings = { ...timings }
      for (const turn of dirty) {
        const range = ranges.get(turn)
        if (!range) continue
        const rows = renderTurn(turn)
        const difference = rows.length - range.length
        if (range.start + range.length === entries.length || !difference) {
          for (const [index, row] of rows.entries())
            entries[range.start + index] = row
          if (difference < 0) entries.length += difference
        } else {
          entries = entries
            .slice(0, range.start)
            .concat(rows, entries.slice(range.start + range.length))
        }
        range.length = rows.length
        if (difference) {
          for (let i = ordered.indexOf(turn) + 1; i < ordered.length; i++) {
            const next = ordered[i]
            const following = next && ranges.get(next)
            if (following) following.start += difference
          }
        }
        timings[turn.id] = timing(turn)
      }
    }
    observed.dirty.clear()
    replayed.dirty.clear()
    const executionView: ExecutionView = {
      ...base,
      entries,
      turnTimings: timings,
      ...(observed.activeTurnId === undefined
        ? {}
        : { activeTurnId: observed.activeTurnId }),
      workingDirectory: snapshot.session.cwd,
    }
    const uncertain = snapshot.requests.filter(
      (request) =>
        request.status === "pending" ||
        (request.status === "unknown" && !request.acknowledged),
    )
    return {
      executionView,
      chrome: { controls, commands, usage, prompt },
      activeTurnId: observed.activeTurnId,
      permissions: [...observed.permissions.values()].map((permission) => ({
        ...permission,
        background: observed.turns.get(permission.turnId)?.background === true,
        tool: observed.tools.get(
          acpString(permission.toolCall?.toolCallId) ?? permission.requestId,
        )?.entry,
      })),
      uncertain,
      awaitingAcknowledgement: uncertain.some(
        engineInputAwaitingAcknowledgement,
      ),
    }
  }
  return { append, view }
}

function orderEngineTurns(
  observed: ReturnType<typeof createObservedProjection>,
  history: readonly ReplayedTurn[],
  replayInputs: ReadonlyMap<Turn, UserInput>,
): Turn[] {
  const turns: Turn[] = []
  const liveTurns = [...observed.turns.values()]
  if (!history.length) return liveTurns
  if (!history.at(-1)?.observedBefore)
    return history.map(({ turn }) => turn).concat(liveTurns)
  const liveKeys = liveTurns.map((turn) =>
    turn.completedAt === undefined ? undefined : turnIdentity(turn),
  )
  const liveMessageIds = new Map(
    liveTurns.flatMap((turn, index) =>
      turn.inputMessageId === undefined
        ? []
        : [[turn.inputMessageId, index] as const],
    ),
  )
  const liveRequestIds = new Map(
    liveTurns.flatMap((turn, index) =>
      turn.input?.requestId ? [[turn.input.requestId, index] as const] : [],
    ),
  )
  let precedingExact = -1
  const replayMatches = history.map(({ turn, observedBefore }) => {
    const authored = replayInputs.get(turn)
    const candidate =
      (authored?.requestId
        ? liveRequestIds.get(authored.requestId)
        : undefined) ??
      (turn.inputMessageId === undefined
        ? undefined
        : liveMessageIds.get(turn.inputMessageId))
    const exact =
      candidate !== undefined && candidate < observedBefore
        ? candidate
        : undefined
    const after = precedingExact
    if (exact !== undefined) precedingExact = exact
    return { turn, authored, exact, after, observedBefore }
  })
  let liveEnd = liveTurns.length
  const takeLiveSuffix = (start: number) => {
    if (start >= liveEnd) return
    for (const turn of liveTurns.slice(start, liveEnd).reverse())
      turns.push(turn)
    liveEnd = start
  }
  // Prefer the newest suffix when text repeats, without crossing an exact ID.
  for (const {
    turn,
    authored,
    exact,
    after,
    observedBefore,
  } of replayMatches.reverse()) {
    takeLiveSuffix(observedBefore)
    const key = turnIdentity(turn, authored)
    const match =
      exact !== undefined
        ? exact < liveEnd
          ? exact
          : -1
        : key === undefined
          ? -1
          : liveKeys.findLastIndex(
              (liveKey, index) =>
                index > after &&
                index < liveEnd &&
                liveKey === key &&
                (turn.inputMessageId === undefined ||
                  liveTurns[index]?.inputMessageId === undefined),
            )
    if (match < 0) turns.push(turn)
    else takeLiveSuffix(match)
  }
  takeLiveSuffix(0)
  return turns.reverse()
}

function sameReplayedTurn(left: Turn, right: Turn): boolean {
  if (left.inputMessageId !== undefined && right.inputMessageId !== undefined)
    return left.inputMessageId === right.inputMessageId
  return (
    left.input?.text === right.input?.text &&
    turnIdentity(left) === turnIdentity(right)
  )
}

function turnIdentity(turn: Turn, input = turn.input): string | undefined {
  if (input === undefined) return undefined
  const text = turn.entries
    .flatMap((entry) => (entry.kind === "assistant" ? [entry.text] : []))
    .join("")
  if (text !== "") return JSON.stringify([input.text, text])
  const tools = turn.entries.flatMap((entry) =>
    entry.kind === "tool" ? [entry.toolCallId] : [],
  )
  return tools.length === 0 ? undefined : JSON.stringify([input.text, tools])
}

// Keep what the user approved, even if a later tool update changes its input.
function permissionTarget(
  tool: { entry: AcpToolEntry; wire: Record<string, unknown> } | undefined,
) {
  if (!tool) return {}
  const { execution, locations } = tool.entry
  const input = acpRecord(execution.input)
  const workingDirectory =
    acpString(input.cwd) ??
    acpString(input.Cwd) ??
    acpString(input.workingDirectory)
  let subject: string | undefined
  if (execution.type === "command_execution") subject = execution.command
  else if (execution.type === "web_fetch") subject = execution.url
  else if (tool.wire.kind !== "execute") {
    const paths = new Set(locations?.map(({ path }) => path))
    if (execution.type === "file_change")
      for (const path of execution.request.paths) paths.add(path)
    if (
      (execution.type === "file_read" || execution.type === "file_search") &&
      execution.path
    )
      paths.add(execution.path)
    if (paths.size > 0) subject = [...paths].join("\n")
  }
  return {
    ...(subject === undefined ? {} : { subject }),
    ...(workingDirectory === undefined ? {} : { workingDirectory }),
  }
}

function createObservedProjection(replay = false) {
  const dirty = new Set<Turn>()
  const turns = new Map<string, Turn>()
  const tools = new Map<
    string,
    {
      wire: Record<string, unknown>
      turn: Turn
      index: number
      entry: AcpToolEntry
    }
  >()
  const permissions = new Map<string, Permission>()
  const permissionEntries = new Map<
    string,
    { turn: Turn; index: number; options: Permission["options"] }
  >()
  let activeTurnId: string | undefined
  let replayTurnId: string | undefined
  let replayChannel: string | undefined
  const turnFor = (id: string, at: string) => {
    const prior = turns.get(id)
    if (prior !== undefined) {
      dirty.add(prior)
      return prior
    }
    const turn: Turn = { id, startedAt: at, replayed: replay, entries: [] }
    dirty.add(turn)
    turns.set(id, turn)
    return turn
  }
  const closeText = (turn: Turn, at: string) => {
    const index = turn.openText
    if (index === undefined) return
    delete turn.openText
    const entry = turn.entries[index]
    if (
      (entry?.kind !== "assistant" && entry?.kind !== "reasoning") ||
      entry.status !== "streaming"
    )
      return
    if (entry.kind === "reasoning" && entry.startedAt !== undefined) {
      // ACP provides chunks without an end timestamp. A new entry or the
      // terminal update closes the locally observed interval.
      turn.entries[index] = {
        ...entry,
        status: "completed",
        completedAt: at,
        durationMs: Math.max(0, Date.parse(at) - Date.parse(entry.startedAt)),
      }
    } else turn.entries[index] = { ...entry, status: "completed" }
  }
  const addText = (
    turn: Turn,
    kind: TextEntry["kind"],
    text: string,
    seq: number,
    at: string,
    source?: CitationSource,
  ) => {
    if (text.length === 0 && source === undefined) return
    const index = turn.openText
    const prior = index === undefined ? undefined : turn.entries[index]
    if (index !== undefined && prior?.kind === kind) {
      turn.entries[index] = {
        ...prior,
        text: prior.text + text,
        ...(prior.kind === "assistant" && source !== undefined
          ? { sources: [...(prior.sources ?? []), source] }
          : {}),
      }
      return
    }
    closeText(turn, at)
    turn.openText = turn.entries.length
    turn.entries.push({
      kind,
      itemId: `acp:text:${seq}`,
      turnId: turn.id,
      text,
      status:
        replay || turn.background || turn.completedAt !== undefined
          ? "completed"
          : "streaming",
      at,
      ...(kind === "reasoning"
        ? {
            format: "raw",
            ...(replay || turn.background || turn.completedAt !== undefined
              ? {}
              : { startedAt: at }),
          }
        : {}),
      ...(source === undefined ? {} : { sources: [source] }),
    })
  }
  const addTool = (
    turn: Turn | undefined,
    update: Record<string, unknown>,
    id: string,
    at: string,
    permission = false,
  ) => {
    const prior = tools.get(id)
    const owner = prior?.turn ?? turn
    if (owner === undefined) return
    dirty.add(owner)
    if (turn !== undefined) closeText(turn, at)
    const fields = Object.fromEntries(
      Object.entries(update).filter(([, value]) => value != null),
    )
    const wire = { ...prior?.wire, ...fields }
    if (Array.isArray(fields.content) && fields.content.length === 0)
      wire.content = prior?.wire.content ?? fields.content
    if (Array.isArray(fields.locations) && prior?.entry.locations !== undefined)
      wire.locations = [...prior.entry.locations, ...fields.locations]
    const index = prior?.index ?? owner.entries.length
    const projected = projectAcpTool(
      wire,
      id,
      owner.id,
      permission || prior?.entry.execution.requiresPermission === true,
    )
    const entry =
      projected.state === "requested" && owner.completedAt !== undefined
        ? settleTool(
            projected,
            prior?.entry.state === "failed" ? "failed" : "interrupted",
          )
        : projected
    owner.entries[index] = entry
    tools.set(id, { wire, turn: owner, index, entry })
    if (permission || fields.rawInput === undefined) return
    for (const requestId of permissions.keys()) {
      const location = permissionEntries.get(requestId)
      if (!location) continue
      const approval = location.turn.entries[location.index]
      if (
        approval?.kind !== "permission" ||
        approval.toolCallId !== entry.toolCallId
      )
        continue
      // Fill missing details only. A later update must not replace a command
      // or working directory the user has already reviewed.
      location.turn.entries[location.index] = {
        ...permissionTarget(tools.get(id)),
        ...approval,
      }
      dirty.add(location.turn)
    }
  }
  const resolvePermission = (
    id: string,
    resolution?: Extract<EngineEvent, { type: "permission.resolved" }>,
  ) => {
    permissions.delete(id)
    const location = permissionEntries.get(id)
    if (location === undefined) return
    // A turn may finish before the chosen option is observed.
    if (resolution) permissionEntries.delete(id)
    const withdrawn = resolution && resolution.optionId === undefined
    const behaviorLabel = location.options.find(
      (option) => option.id === resolution?.optionId,
    )?.label
    dirty.add(location.turn)
    const entry = location.turn.entries[location.index]
    if (entry?.kind !== "permission") return
    location.turn.entries[location.index] = {
      ...entry,
      state: "resolved",
      ...(resolution && { behavior: resolution.optionId ?? "aborted" }),
      ...(behaviorLabel === undefined ? {} : { behaviorLabel }),
    }
    if (withdrawn) {
      const tool = tools.get(entry.toolCallId.slice("acp:".length))
      if (tool?.turn === location.turn && tool.entry.state === "requested") {
        tool.entry = settleTool(tool.entry, "interrupted")
        tool.turn.entries[tool.index] = tool.entry
      }
    }
  }
  const settleTurnTools = (turn: Turn, state: "failed" | "interrupted") => {
    for (const [index, entry] of turn.entries.entries()) {
      if (entry.kind !== "tool" || entry.state !== "requested") continue
      dirty.add(turn)
      const settled = settleTool(entry, state)
      turn.entries[index] = settled
      const tool = tools.get(entry.toolCallId.slice("acp:".length))
      if (tool !== undefined) tool.entry = settled
    }
  }
  let previousRawText:
    | { turnId: string; kind: TextEntry["kind"]; text: string }
    | undefined
  function append(events: readonly ObservedEvent[]) {
    for (const { event, seq, createdAt } of events) {
      const at = new Date(createdAt).toISOString()
      const formerText = previousRawText
      previousRawText = undefined
      if (event.type === "permission.resolved") {
        resolvePermission(event.requestId, event)
        continue
      }
      if (event.type === "observation.ended") {
        for (const [id, permission] of permissions)
          if (turns.get(permission.turnId)?.background) resolvePermission(id)
        for (const turn of turns.values())
          if (turn.background) settleTurnTools(turn, "interrupted")
        continue
      }
      if (event.type === "interaction.settled") continue
      const wireTurnId = event.turnId
      if (event.type === "session.update") {
        const { update } = event
        const channel = update.sessionUpdate
        const userMessageId =
          channel === "user_message_chunk"
            ? acpString(update.messageId)
            : undefined
        if (replay && typeof channel === "string") {
          if (
            replayTurnId === undefined ||
            (channel === "user_message_chunk" &&
              (userMessageId === undefined
                ? replayChannel !== channel
                : turns.get(replayTurnId)?.inputMessageId !== userMessageId))
          )
            replayTurnId = `acp:replay:${seq}`
          if (
            channel === "user_message_chunk" ||
            channel === "agent_message_chunk" ||
            channel === "agent_thought_chunk" ||
            channel === "tool_call" ||
            channel === "plan"
          )
            replayChannel = channel
        }
        const id = replay ? replayTurnId : (wireTurnId ?? activeTurnId)
        const turn = id === undefined ? undefined : turnFor(id, at)
        if (channel === "tool_call" || channel === "tool_call_update") {
          const toolCallId = acpString(update.toolCallId)
          if (toolCallId !== undefined) addTool(turn, update, toolCallId, at)
        } else if (
          turn !== undefined &&
          channel === "plan" &&
          Array.isArray(update.entries)
        ) {
          closeText(turn, at)
          const plan = update.entries.flatMap<SessionPlan["plan"][number]>(
            (value) => {
              const { content, status } = acpRecord(value)
              if (
                typeof content !== "string" ||
                (status !== "pending" &&
                  status !== "in_progress" &&
                  status !== "completed")
              )
                return []
              return [{ step: content, status }]
            },
          )
          turn.entries.push({
            kind: "plan",
            turnId: turn.id,
            itemId: `acp:plan:${seq}`,
            plan: { kind: "plan", plan },
          })
        } else if (
          turn !== undefined &&
          (channel === "agent_message_chunk" ||
            channel === "agent_thought_chunk" ||
            channel === "user_message_chunk")
        ) {
          const content = acpRecord(update.content)
          const { text, type } = content
          if (channel === "user_message_chunk") {
            if (userMessageId !== undefined) turn.inputMessageId = userMessageId
            if (!replay) continue
            const id = `acp:input-part:${seq}`
            const parts: ReplayedInputPart[] = []
            const textPart =
              type === "text" && typeof text === "string" ? text : undefined
            if (textPart !== undefined)
              parts.push({ type: "text", id, text: textPart })
            else {
              const display = acpMessageContent(content, id)
              if (display.image !== undefined)
                parts.push({
                  type: "image",
                  id: `${id}:image`,
                  image: display.image,
                })
              if (display.source !== undefined) {
                const text = acpRecord(content.resource).text
                parts.push({
                  type: "resource",
                  id,
                  source: display.source,
                  ...(typeof text === "string" ? { text } : {}),
                })
              }
            }
            if (parts.length === 0) continue
            const full = (turn.input?.text ?? "") + (textPart ?? "")
            const earlier = turn.input?.replayedParts ?? []
            const previous = earlier.at(-1)
            const first = parts[0]
            const replayedParts =
              previous?.type === "text" && first?.type === "text"
                ? [
                    ...earlier.slice(0, -1),
                    { ...previous, text: previous.text + first.text },
                  ]
                : [...earlier, ...parts]
            turn.input = {
              kind: "user_input",
              inputId: turn.id,
              text: full,
              content: createUserInput(full),
              replayedParts,
              at: turn.input?.at ?? at,
            }
            continue
          }
          if (type !== "text" || typeof text !== "string") {
            if (channel !== "agent_message_chunk") continue
            const display = acpMessageContent(content, `acp:source:${seq}`)
            addText(
              turn,
              "assistant",
              display.text ?? "",
              seq,
              at,
              display.source,
            )
            if (display.image !== undefined) {
              closeText(turn, at)
              turn.entries.push({
                kind: "image_output",
                itemId: `acp:image:${seq}`,
                turnId: turn.id,
                image: display.image,
                label: "Engine image",
              })
            }
            continue
          }
          const kind =
            channel === "agent_message_chunk" ? "assistant" : "reasoning"
          addText(turn, kind, text, seq, at)
          previousRawText = { turnId: turn.id, kind, text }
        }
        continue
      }
      const turn = turnFor(event.turnId, at)
      if (event.type === "turn.background") {
        turn.background = true
      } else if (event.type === "message.delta") {
        if (
          formerText?.kind === event.channel &&
          formerText.text === event.text &&
          formerText.turnId === turn.id
        )
          continue
        addText(turn, event.channel, event.text, seq, at)
      } else if (event.type === "input.submitted") {
        const input: UserInput = {
          kind: "user_input",
          inputId: event.requestId,
          requestId: event.requestId,
          text: event.text,
          content: event.content ?? createUserInput(event.text),
          ...(event.steered ? { steered: true, turnId: turn.id } : {}),
          ...(event.content?.references === undefined
            ? {}
            : { contextAttachments: event.content.references }),
          at,
        }
        if (event.steered) {
          closeText(turn, at)
          turn.entries.push(input)
        } else turn.input = input
      } else if (event.type === "permission.requested") {
        if (permissions.has(event.requestId)) continue
        closeText(turn, at)
        const id = acpString(event.toolCall?.toolCallId) ?? event.requestId
        if (event.toolCall !== undefined)
          addTool(turn, event.toolCall, id, at, true)
        permissions.set(event.requestId, event)
        permissionEntries.set(event.requestId, {
          turn,
          index: turn.entries.length,
          options: event.options,
        })
        turn.entries.push({
          kind: "permission",
          turnId: turn.id,
          permissionRequestId: event.requestId,
          toolCallId: `acp:${id}`,
          action: event.description,
          ...permissionTarget(tools.get(id)),
          state: "requested",
        })
      } else if (event.type === "turn.status") {
        if (event.status === "accepted" || event.status === "running") {
          activeTurnId = turn.id
          continue
        }
        closeText(turn, at)
        turn.completedAt = at
        if (event.status === "completed") turn.completionSeq = seq
        settleTurnTools(
          turn,
          event.status === "failed" ? "failed" : "interrupted",
        )
        if (activeTurnId === turn.id) activeTurnId = undefined
        for (const [id, permission] of permissions)
          if (permission.turnId === turn.id) resolvePermission(id)
        if (event.status !== "completed")
          turn.entries.push({
            kind: "turn_terminal",
            turnId: turn.id,
            state:
              event.status === "disconnected" ? "interrupted" : event.status,
            message:
              event.message ??
              (event.status === "disconnected"
                ? "The engine disconnected."
                : event.status === "failed"
                  ? "The engine reported an error."
                  : "The engine cancelled the response."),
          })
      }
    }
  }
  return {
    turns,
    tools,
    permissions,
    settleReplay() {
      for (const turn of dirty) settleTurnTools(turn, "interrupted")
    },
    dirty,
    append,
    get activeTurnId() {
      return activeTurnId
    },
  }
}

function settleTool(
  entry: AcpToolEntry,
  state: "failed" | "interrupted",
): AcpToolEntry {
  const { streamOutput, ...rest } = entry
  return {
    ...rest,
    state,
    ...(streamOutput === undefined ? {} : { resultText: streamOutput }),
    ...(state === "failed" ? { resultError: true } : {}),
  }
}

import {
  type AcpConfigControl,
  type AcpSlashCommand,
  applyAcpCommands,
  applyAcpConfig,
} from "../protocol/acp-config.ts"
