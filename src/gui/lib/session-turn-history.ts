import type { ApiSessionDetail } from "../../protocol/application.ts"
import type { AppSessionEventEnvelope } from "../../protocol/events.ts"
import type { SessionTurnSummary } from "../../protocol/session-turns.ts"

import {
  archiveExecutionTurn,
  createExecutionViewState,
  type ExecutionViewAction,
  type ExecutionViewState,
  prependExecutionState,
  reduceExecutionView,
} from "../../shared/execution-view.ts"
import { isSidebarInput } from "../../shared/session-order.ts"
import {
  ApiRequestError,
  type AppRpcClient,
  type SessionStreamSnapshot,
} from "../../shared/rpc-client.ts"

export type { SessionStreamSnapshot }

type StreamAction = Extract<
  ExecutionViewAction,
  { type: "durable" | "transient" }
>
type SessionView = Readonly<{
  session: ApiSessionDetail | undefined
  execution: ExecutionViewState
}>

// The live terminal can precede a durable completion or be the only terminal
// delivered after a storage failure. Retire only the turn that actually ended.
export function reduceSessionStream(
  session: ApiSessionDetail,
  execution: ExecutionViewState,
  action: StreamAction,
): SessionView & { session: ApiSessionDetail }
export function reduceSessionStream(
  session: ApiSessionDetail | undefined,
  execution: ExecutionViewState,
  action: StreamAction,
): SessionView
export function reduceSessionStream(
  session: ApiSessionDetail | undefined,
  execution: ExecutionViewState,
  action: StreamAction,
): SessionView {
  if (
    (session && action.event.sessionId !== session.id) ||
    (action.type === "durable" && action.event.seq <= execution.lastSeq)
  )
    return { session, execution }
  const next = reduceSessionExecution(execution, action)
  if (session === undefined) return { session, execution: next }
  if (action.type === "durable")
    return {
      session: applyDurableSessionDetail(session, action.event),
      execution: next,
    }
  const { event } = action
  if (event.type === "turn.finished" && event.turnId === session.activeTurnId) {
    const { activeTurnId: _, ...withoutActiveTurn } = session
    return { session: { ...withoutActiveTurn, active: false }, execution: next }
  }
  return { session, execution: next }
}

function applyDurableSessionDetail(
  session: ApiSessionDetail,
  event: AppSessionEventEnvelope,
): ApiSessionDetail {
  if (event.seq <= session.seq || event.type === "session.cursor") {
    return session
  }

  const next: ApiSessionDetail = {
    ...session,
    seq: event.seq,
    updatedAt: event.createdAt,
  }
  switch (event.type) {
    case "input.admitted":
      return {
        ...next,
        ...(event.data.role === "user" &&
        isSidebarInput(event.data.inputId, event.data)
          ? { sidebarAt: event.createdAt }
          : {}),
        counts: { ...session.counts, inputs: session.counts.inputs + 1 },
      }
    case "turn.started":
      return {
        ...next,
        active: true,
        status: "working",
        activeTurnId: event.data.turnId,
      }
    case "turn.completed": {
      const { activeTurnId: _, ...withoutActiveTurn } = next
      return {
        ...withoutActiveTurn,
        active: false,
        status: event.data.outcome.status === "failed" ? "failed" : "idle",
        ...(event.data.outcome.status === "completed"
          ? { latestCompletionSeq: event.seq }
          : {}),
      }
    }
    default:
      return next
  }
}

export function* sessionDisplayEvents(
  snapshot: SessionStreamSnapshot,
): IterableIterator<AppSessionEventEnvelope> {
  for (const turn of snapshot.completedTurns.toReversed()) yield* turn.events
  if (snapshot.activeTurn !== undefined) yield* snapshot.activeTurn.events
}

export function reduceSessionExecution(
  state: ExecutionViewState,
  action: ExecutionViewAction,
): ExecutionViewState {
  const next = reduceExecutionView(state, action)
  if (action.type !== "durable" || action.event.type !== "turn.completed")
    return next
  const { turnId } = action.event.data
  const inputId = next.turnTimings[turnId]?.inputId
  return archiveExecutionTurn(next, turnId, (entry) => {
    if ("turnId" in entry) return entry.turnId !== turnId
    return (
      entry.inputId !== inputId && entry.requestId !== turnId && !entry.steered
    )
  })
}

export function prependSessionTurns(
  state: ExecutionViewState,
  turns: readonly SessionTurnSummary[],
): ExecutionViewState {
  const earlier = projectCompletedTurns(
    turns,
    new Set(state.completedTurns.map((turn) => turn.turnId)),
  )
  return prependExecutionState(state, earlier)
}

function projectCompletedTurns(
  turns: readonly SessionTurnSummary[],
  revisions: ReadonlySet<string>,
): ExecutionViewState {
  let earlier = createExecutionViewState()
  for (const turn of turns.toReversed()) {
    if (revisions.has(turn.turnId)) continue
    const events = turn.events
    for (const event of events)
      earlier = reduceExecutionView(earlier, {
        type: "durable",
        event,
        replay: true,
      })
    // A recorded start without a terminal event is an interrupted Turn when
    // the server includes it among completed history.
    if (
      turn.outcome === "interrupted" &&
      events.at(-1)?.type !== "turn.completed"
    ) {
      earlier = reduceExecutionView(earlier, {
        type: "transient",
        event: {
          type: "turn.finished",
          sessionId: events[0]?.sessionId ?? "",
          turnId: turn.turnId,
          createdAt: turn.completedAt,
          outcome: { status: "interrupted" },
        },
      })
    }
    earlier = archiveExecutionTurn(earlier, turn.turnId, () => false)
  }
  return {
    ...earlier,
    deferredTurnActivity: Object.fromEntries(
      turns.flatMap((turn) =>
        turn.activityCount > 0 && !revisions.has(turn.turnId)
          ? [[turn.turnId, "unloaded" as const]]
          : [],
      ),
    ),
  }
}

export function hydrateSessionExecution(
  snapshot: SessionStreamSnapshot,
  previous?: ExecutionViewState,
): ExecutionViewState {
  let history = projectCompletedTurns(snapshot.completedTurns, new Set())
  for (const event of snapshot.activeTurn?.events ?? [])
    history = reduceExecutionView(history, {
      type: "durable",
      event,
      replay: true,
    })
  for (const entry of previous?.entries ?? []) {
    if (
      entry.kind === "user_input" &&
      entry.requestId !== undefined &&
      entry.inputId === `pending_${entry.requestId}` &&
      !history.admittedRequestIds[entry.requestId]
    )
      history = reduceExecutionView(history, {
        type: "input_pending",
        requestId: entry.requestId,
        content: entry.content,
        at: entry.at,
      })
  }
  const execution = reduceExecutionView(history, {
    type: "replay_completed",
    session: snapshot.session,
  })
  return {
    ...execution,
    deferredTurnActivity: {
      ...execution.deferredTurnActivity,
      ...(snapshot.activeTurn?.activityBefore === undefined
        ? {}
        : { [snapshot.activeTurn.turnId]: snapshot.activeTurn.activityBefore }),
    },
    lastModel: execution.lastModel ?? snapshot.session.currentModel,
    contextTokens: snapshot.contextTokens ?? execution.contextTokens,
  }
}

type HistoryTarget = Readonly<{ sessionId: string; rolloutId: string }>

export async function readEarlierTurns(
  client: AppRpcClient,
  target: HistoryTarget & { before: number },
) {
  const response = await client.request("session/turns/list", {
    ...target,
    view: "summary",
  })
  if (response.view !== "summary")
    throw new ApiRequestError("Expected a Turn summary page.")
  if (response.nextBefore !== undefined && response.nextBefore >= target.before)
    throw new ApiRequestError("Earlier history did not advance.")
  return {
    turns: response.turns,
    historyBefore: response.nextBefore,
  }
}

export async function readTurnActivity(
  client: AppRpcClient,
  target: HistoryTarget & { turnId: string; before: number | "unloaded" },
) {
  const { before, ...identity } = target
  const page = await client.request("session/turn/activity", {
    ...identity,
    ...(before === "unloaded" ? {} : { before }),
  })
  if (
    before !== "unloaded" &&
    page.nextBefore !== undefined &&
    page.nextBefore >= before
  )
    throw new ApiRequestError("Earlier activity did not advance.")
  return page
}
