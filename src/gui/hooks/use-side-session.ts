import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type { ApiSessionDetail } from "../../protocol/application.ts"
import type { EngineSessionSnapshot } from "../../protocol/engine.ts"
import type { QueuedInput } from "../../protocol/input-queue.ts"
import type { createEngineSessionProjection } from "../../shared/acp-execution-view.ts"
import {
  appendTurnActivityPage,
  createExecutionViewState,
  executionEntries,
  type ExecutionViewState,
  prependExecutionState,
  projectExecutionView,
  reduceExecutionView,
} from "../../shared/execution-view.ts"
import type { AppRpcClient } from "../lib/rpc-client.ts"
import {
  applyDurableSessionDetail,
  hydrateSessionExecution,
  prependSessionTurns,
  reduceSessionExecution,
} from "../lib/session-turn-history.ts"
import { openEngineSessionStream } from "../store/engine-session-stream.ts"

type NativeSideView = {
  session: ApiSessionDetail
  own: ExecutionViewState
  inherited: ExecutionViewState
  before: number | undefined
}

// Each pane subscribes to its own session. Selecting a side chat must never
// replace the main conversation's foreground stream or route its input.
export function useSideSession(
  client: AppRpcClient,
  id: string | undefined,
  engineId: string | undefined,
  expanded: boolean,
  revealInherited: () => void,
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
  const reading = useRef(false)
  const streamTarget = useRef({ id, engineId, streamGeneration })

  useEffect(() => {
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
    const stream = client.openSessionStream(id, 0, {
      onSnapshot(snapshot) {
        if (!current) return
        const session = snapshot.session
        const previousRolloutId = currentNative.current?.session.rolloutId
        if (
          previousRolloutId !== undefined &&
          previousRolloutId !== session.rolloutId
        )
          setHistoryRevision((value) => value + 1)
        const boundary = session.inheritedThroughSeq ?? 0
        setNative({
          session,
          own: hydrateSessionExecution({
            ...snapshot,
            completedTurns: snapshot.completedTurns.filter(
              (turn) => turn.completionSeq > boundary,
            ),
          }),
          inherited: prependSessionTurns(
            createExecutionViewState(),
            snapshot.completedTurns.filter(
              (turn) => turn.completionSeq <= boundary,
            ),
          ),
          before: snapshot.historyBefore,
        })
        setError(undefined)
      },
      onEvent(event) {
        if (!current) return
        setNative(
          (state) =>
            state && {
              ...state,
              session: applyDurableSessionDetail(state.session, event),
              own: reduceSessionExecution(state.own, {
                type: "durable",
                event,
              }),
            },
        )
      },
      onTransient(event) {
        if (current)
          setNative(
            (state) =>
              state && {
                ...state,
                own: reduceExecutionView(state.own, {
                  type: "transient",
                  event,
                }),
              },
          )
      },
      onHistoryReset() {
        if (!current) return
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
      onDisconnected: fail,
      onError: fail,
    })
    return () => {
      current = false
      unsubscribe()
      stream.close()
    }
  }, [client, id, engineId, streamGeneration])

  const loadEarlier = useCallback(
    async (options?: { beforePrepend(): void }) => {
      const current = currentNative.current
      if (reading.current || !current || current.before === undefined || !id)
        return false
      const { before, session } = current
      reading.current = true
      setLoading(true)
      try {
        const page = await client.request("session/turns/list", {
          sessionId: id,
          rolloutId: session.rolloutId,
          view: "summary",
          before,
        })
        if (page.view !== "summary")
          throw new Error("Expected a session summary page.")
        if (
          currentNative.current?.session.rolloutId !== session.rolloutId ||
          currentNative.current.before !== before
        )
          return false
        const boundary = session.inheritedThroughSeq ?? 0
        options?.beforePrepend()
        setNative((state) =>
          state?.session.rolloutId === session.rolloutId &&
          state.before === before
            ? {
                ...state,
                before: page.nextBefore,
                own: prependSessionTurns(
                  state.own,
                  page.turns.filter((turn) => turn.completionSeq > boundary),
                ),
                inherited: prependSessionTurns(
                  state.inherited,
                  page.turns.filter((turn) => turn.completionSeq <= boundary),
                ),
              }
            : state,
        )
        return true
      } catch (cause) {
        setError(String(cause))
        return false
      } finally {
        reading.current = false
        setLoading(false)
      }
    },
    [client, id],
  )

  const loadTurnActivity = async (turnId: string) => {
    if (!id || !native) return
    const target =
      turnId in native.own.deferredTurnActivity ? "own" : "inherited"
    const before = native[target].deferredTurnActivity[turnId]
    if (before === undefined || before === "loaded") return
    const { rolloutId } = native.session
    try {
      const page = await client.request("session/turn/activity", {
        sessionId: id,
        rolloutId,
        turnId,
        ...(typeof before === "number" ? { before } : {}),
      })
      setNative((state) =>
        state?.session.rolloutId === rolloutId &&
        state[target].deferredTurnActivity[turnId] === before
          ? {
              ...state,
              [target]: appendTurnActivityPage(
                state[target],
                turnId,
                page.events,
                page.nextBefore,
              ),
            }
          : state,
      )
    } catch (cause) {
      setError(String(cause))
    }
  }

  const { external, engine } = externalView ?? {}
  const ownInputIds = useMemo(() => {
    const ids = new Set<string>()
    if (!native) return ids
    for (const entry of executionEntries(native.own)) {
      if (entry.kind === "user_input") ids.add(entry.inputId)
    }
    return ids
  }, [native])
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
      native
        ? projectExecutionView(
            expanded
              ? prependExecutionState(native.own, native.inherited)
              : native.own,
          )
        : engine?.executionView,
    [native, expanded, engine],
  )
  const inheritedBoundary = native?.session.inheritedThroughSeq ?? 0
  const latestCompletionSeq = native?.session.latestCompletionSeq
  const history = native && {
    historyBefore:
      native.before !== undefined &&
      (expanded || native.before > inheritedBoundary)
        ? native.before
        : undefined,
    historyLoading: loading,
    loadEarlierHistory: loadEarlier,
    findHistory: {
      rolloutId: native.session.rolloutId,
      inputCount: native.session.counts.inputs,
      activeTurnId: view?.activeTurnId,
      completionSeq: latestCompletionSeq,
      before: native.before,
      loading,
      onHistoricalMatch: ({ turnId }: { turnId: string }) => {
        if (!expanded && native.inherited.turnTimings[turnId]) revealInherited()
        else if (native.before !== undefined) void loadEarlier()
      },
    },
  }
  const latestOutcomeSeq =
    native?.session.status === "failed"
      ? Math.max(latestCompletionSeq ?? 0, native.session.seq)
      : latestCompletionSeq
  return {
    native: native?.session,
    queued,
    external,
    engine,
    view,
    historyRevision,
    ownInputIds,
    resync,
    latestRolloutId,
    error,
    clearError: useCallback(() => setError(undefined), []),
    history,
    loadTurnActivity,
    hasInheritedHistory: inheritedBoundary > 0,
    completionSeq:
      latestOutcomeSeq !== undefined && latestOutcomeSeq > inheritedBoundary
        ? latestOutcomeSeq
        : undefined,
  }
}
