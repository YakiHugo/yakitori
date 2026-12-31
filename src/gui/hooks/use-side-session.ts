import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type { ApiSessionDetail } from "../../protocol/application.ts"
import type { EngineSessionSnapshot } from "../../protocol/engine.ts"
import type { QueuedInput } from "../../protocol/input-queue.ts"
import type { SessionTurnSummary } from "../../protocol/session-turns.ts"
import type { createEngineSessionProjection } from "../../shared/acp-execution-view.ts"
import {
  appendTurnActivityPage,
  type ExecutionViewAction,
  type ExecutionViewState,
  projectExecutionView,
  reduceExecutionView,
} from "../../shared/execution-view.ts"
import type { AppRpcClient } from "../lib/rpc-client.ts"
import {
  hydrateSessionExecution,
  prependSessionTurns,
  readEarlierTurns,
  readTurnActivity,
  reduceSessionStream,
} from "../lib/session-turn-history.ts"
import { openEngineSessionStream } from "../store/engine-session-stream.ts"

type NativeSideView = {
  session: ApiSessionDetail
  execution: ExecutionViewState
  before: number | undefined
}

type LocalAction = Extract<
  ExecutionViewAction,
  { type: "stream_unavailable" | "permission_resolving" | "permission_retry" }
>

// The stored snapshot stays complete for promotion. Only page through turns
// belonging to this pane, including when a page straddles the fork.
function sidePage(
  session: ApiSessionDetail,
  turns: readonly SessionTurnSummary[],
  before: number | undefined,
) {
  const boundary = session.inheritedThroughSeq ?? 0
  return {
    turns: turns.filter((turn) => turn.completionSeq > boundary),
    before: before !== undefined && before > boundary ? before : undefined,
  }
}

// Each pane subscribes to its own session. Selecting a side chat must never
// replace the main conversation's foreground stream or route its input.
export function useSideSession(
  client: AppRpcClient,
  id: string | undefined,
  engineId: string | undefined,
) {
  const [native, setNative] = useState<NativeSideView>()
  const [queued, setQueued] = useState<readonly QueuedInput[]>([])
  const [externalView, setExternalView] = useState<{
    external: EngineSessionSnapshot
    engine: ReturnType<ReturnType<typeof createEngineSessionProjection>["view"]>
  }>()
  const [error, setError] = useState<string>()
  const [loading, setLoading] = useState(false)
  const [historyRevision, setHistoryRevision] = useState(0)
  const [streamGeneration, setStreamGeneration] = useState(0)
  const currentNative = useRef(native)
  currentNative.current = native
  const historyReads = useRef({ loading: false })
  const streamTarget = useRef({ id, engineId, streamGeneration })
  const updateExecution = useCallback((action: LocalAction) => {
    setNative(
      (state) =>
        state && {
          ...state,
          execution: reduceExecutionView(state.execution, action),
        },
    )
  }, [])

  useEffect(() => {
    // A replacement snapshot may reuse the same cursor. An older page must
    // neither block the new read nor clear its loading state when it settles.
    const resetReads = () => {
      historyReads.current = { loading: false }
      setLoading(false)
    }
    resetReads()
    const targetChanged =
      streamTarget.current.id !== id ||
      streamTarget.current.engineId !== engineId
    streamTarget.current = { id, engineId, streamGeneration }
    if (targetChanged) {
      setNative(undefined)
      setQueued([])
      setExternalView(undefined)
      setError(undefined)
      setHistoryRevision(0)
    }
    if (!id) return
    let current = true
    const fail = (cause: unknown) => {
      if (current)
        setError(cause instanceof Error ? cause.message : String(cause))
    }
    if (engineId) {
      const stream = openEngineSessionStream(
        client,
        id,
        (external, engine) => {
          if (!current) return
          setExternalView({ external, engine })
          setError(undefined)
        },
        fail,
      )
      const unsubscribe = client.subscribeToEngineSessionChanges((changed) => {
        if (!changed || changed === id)
          void stream.refresh(changed === undefined)
      })
      void stream.refresh()
      return () => {
        current = false
        unsubscribe()
        stream.close()
      }
    }
    // Queue changes are separate from the transcript stream. A reconnect
    // or a later dispatch can supersede an in-flight list response.
    let queueRevision = 0
    const refreshQueue = async () => {
      const revision = ++queueRevision
      try {
        const { items } = await client.request("session/queue/list", {
          sessionId: id,
        })
        if (current && revision === queueRevision) setQueued(items)
      } catch (cause) {
        if (revision === queueRevision) fail(cause)
      }
    }
    const unsubscribe = client.subscribeToQueueChanges((changed) => {
      if (changed === id) void refreshQueue()
    })
    const updateView = (action: Parameters<typeof reduceSessionStream>[2]) => {
      if (!current) return
      setNative(
        (state) =>
          state && {
            ...state,
            ...reduceSessionStream(state.session, state.execution, action),
          },
      )
    }
    const unavailable = (cause: unknown) => {
      if (!current) return
      updateExecution({ type: "stream_unavailable" })
      fail(cause)
    }
    const stream = client.openSessionStream(id, 0, {
      onSnapshot(snapshot) {
        if (!current) return
        resetReads()
        const session = snapshot.session
        const previousRolloutId = currentNative.current?.session.rolloutId
        if (
          previousRolloutId !== undefined &&
          previousRolloutId !== session.rolloutId
        )
          setHistoryRevision((value) => value + 1)
        const page = sidePage(
          session,
          snapshot.completedTurns,
          snapshot.historyBefore,
        )
        setNative({
          session,
          execution: hydrateSessionExecution({
            ...snapshot,
            completedTurns: page.turns,
          }),
          before: page.before,
        })
        setError(undefined)
      },
      onEvent: (event) => updateView({ type: "durable", event }),
      onTransient: (event) => updateView({ type: "transient", event }),
      onHistoryReset() {
        if (!current) return
        resetReads()
        queueRevision++
        setQueued([])
        setNative(undefined)
        setHistoryRevision((value) => value + 1)
      },
      onReady() {
        if (!current) return
        setError(undefined)
        void refreshQueue()
      },
      onDisconnected: unavailable,
      onError: unavailable,
    })
    return () => {
      current = false
      historyReads.current = { loading: false }
      unsubscribe()
      stream.close()
    }
  }, [client, id, engineId, streamGeneration, updateExecution])

  const loadEarlier = useCallback(
    async (options?: { beforePrepend(): void }) => {
      const current = currentNative.current
      const reads = historyReads.current
      if (reads.loading || !current || current.before === undefined || !id)
        return false
      const { before, session } = current
      reads.loading = true
      setLoading(true)
      try {
        const page = await readEarlierTurns(client, {
          sessionId: id,
          rolloutId: session.rolloutId,
          before,
        })
        if (
          historyReads.current !== reads ||
          currentNative.current?.session.rolloutId !== session.rolloutId ||
          currentNative.current.before !== before
        )
          return false
        const earlier = sidePage(session, page.turns, page.historyBefore)
        options?.beforePrepend()
        setNative((state) =>
          state?.session.rolloutId === session.rolloutId &&
          state.before === before
            ? {
                ...state,
                before: earlier.before,
                execution: prependSessionTurns(state.execution, earlier.turns),
              }
            : state,
        )
        return true
      } catch (cause) {
        if (historyReads.current === reads) setError(String(cause))
        return false
      } finally {
        reads.loading = false
        if (historyReads.current === reads) setLoading(false)
      }
    },
    [client, id],
  )

  const loadTurnActivity = async (turnId: string) => {
    if (!id || !native) return
    const before = native.execution.deferredTurnActivity[turnId]
    if (before === undefined || before === "loaded") return
    const { rolloutId } = native.session
    const reads = historyReads.current
    try {
      const page = await readTurnActivity(client, {
        sessionId: id,
        rolloutId,
        turnId,
        before,
      })
      if (historyReads.current !== reads) return
      setNative((state) =>
        state?.session.rolloutId === rolloutId &&
        state.execution.deferredTurnActivity[turnId] === before
          ? {
              ...state,
              execution: appendTurnActivityPage(
                state.execution,
                turnId,
                page.events,
                page.nextBefore,
              ),
            }
          : state,
      )
    } catch (cause) {
      if (historyReads.current === reads) setError(String(cause))
    }
  }

  const { external, engine } = externalView ?? {}
  const resync = useCallback(
    () => setStreamGeneration((value) => value + 1),
    [],
  )
  const latestRolloutId = useCallback(
    () => currentNative.current?.session.rolloutId,
    [],
  )
  const view = useMemo(
    () =>
      native ? projectExecutionView(native.execution) : engine?.executionView,
    [native, engine],
  )
  const inheritedBoundary = native?.session.inheritedThroughSeq ?? 0
  const latestCompletionSeq = native?.session.latestCompletionSeq
  const history = native && {
    historyBefore: native.before,
    historyLoading: loading,
    loadEarlierHistory: loadEarlier,
    findHistory: {
      rolloutId: native.session.rolloutId,
      inputCount: native.session.counts.inputs,
      activeTurnId: view?.activeTurnId,
      completionSeq: latestCompletionSeq,
      before: native.before,
      loading,
      onHistoricalMatch: () => {
        if (native.before !== undefined) void loadEarlier()
      },
    },
  }
  const latestOutcomeSeq =
    native?.session.status === "failed"
      ? Math.max(latestCompletionSeq ?? 0, native.session.seq)
      : latestCompletionSeq
  return {
    native: native?.session,
    updateExecution,
    isResolving(id: string) {
      const index = native?.execution.permissionEntryIndexes[id]
      const entry =
        index === undefined ? undefined : native?.execution.entries[index]
      return entry?.kind === "permission" && entry.state === "resolving"
    },
    queued,
    external,
    engine,
    view,
    historyRevision,
    resync,
    latestRolloutId,
    error,
    clearError: useCallback(() => setError(undefined), []),
    history,
    loadTurnActivity,
    completionSeq:
      latestOutcomeSeq !== undefined && latestOutcomeSeq > inheritedBoundary
        ? latestOutcomeSeq
        : undefined,
  }
}
