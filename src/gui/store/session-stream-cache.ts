import type { ApiSessionDetail } from "../../protocol/application.ts"
import type { QueuedInput } from "../../protocol/input-queue.ts"
import { type ExecutionViewState, executionEntries } from "../execution-view.ts"
import type { turnHistoryPage } from "../lib/session-turn-history.ts"
import { BackgroundSessionStreams } from "./background-session-streams.ts"

export type SessionSelection = {
  readonly revision: number
  readonly sessionId: string
  readonly apiBase: string
  readonly historyRevision: number
}

export type EarlierHistoryPage = Readonly<{
  selection: SessionSelection
  rolloutId: string | undefined
  before: number
  response: Promise<ReturnType<typeof turnHistoryPage>>
}>
export function executionViewKey(apiBase: string, sessionId: string): string {
  return `${apiBase}\0${sessionId}`
}

export function createSessionStreamCache() {
  // In-memory transcript for sessions the user has already opened. Switching
  // back can reuse it while its subscription is still connected.
  const executionViews = new Map<
    string,
    Readonly<{
      execution: ExecutionViewState
      selectedSession: ApiSessionDetail | undefined
      queuedItems: readonly QueuedInput[]
      historyBefore?: number
    }>
  >()
  const backgroundStreams = new BackgroundSessionStreams((key) => {
    executionViews.delete(key)
  })

  const earlierHistoryLoads = new Map<string, EarlierHistoryPage>()

  function rememberExecutionView(state: {
    selection: { sessionId?: string }
    apiBase: string
    execution: ExecutionViewState
    selectedSession: ApiSessionDetail | undefined
    queuedItems: readonly QueuedInput[]
    historyBefore: number | undefined
  }): void {
    const sessionId = state.selection.sessionId
    if (sessionId === undefined) return
    if (
      state.execution.lastSeq === 0 &&
      executionEntries(state.execution).length === 0
    )
      return
    const key = executionViewKey(state.apiBase, sessionId)
    executionViews.delete(key)
    executionViews.set(key, {
      execution: state.execution,
      selectedSession: state.selectedSession,
      queuedItems: state.queuedItems,
      ...(state.historyBefore === undefined
        ? {}
        : { historyBefore: state.historyBefore }),
    })
  }

  const cache = {
    executionViews,
    backgroundStreams,
    earlierHistoryLoads,
    earlierHistoryPage: undefined as EarlierHistoryPage | undefined,
    rememberExecutionView,
    clear() {
      backgroundStreams.clear()
      executionViews.clear()
      earlierHistoryLoads.clear()
      cache.earlierHistoryPage = undefined
    },
  }
  return cache
}
