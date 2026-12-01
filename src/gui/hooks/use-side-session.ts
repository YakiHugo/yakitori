import { useEffect, useMemo, useState } from "react"
import type { ApiSessionDetail } from "../../protocol/application.ts"
import type { EngineSessionSnapshot } from "../../protocol/engine.ts"
import { projectEngineSession } from "../../shared/acp-execution-view.ts"
import {
  appendTurnActivityPage,
  createExecutionViewState,
  type ExecutionViewState,
  prependExecutionState,
  projectExecutionView,
  reduceExecutionView,
} from "../../shared/execution-view.ts"
import type { AppRpcClient } from "../lib/rpc-client.ts"
import {
  hydrateSessionExecution,
  prependSessionTurns,
  reduceSessionExecution,
} from "../lib/session-turn-history.ts"

type NativeSideView = {
  session: ApiSessionDetail
  own: ExecutionViewState
  inherited: ExecutionViewState
  before: number | undefined
  completionSeq: number | undefined
}

// Each pane subscribes to its own session. Selecting a side chat must never
// replace the main conversation's foreground stream or route its input.
export function useSideSession(
  client: AppRpcClient,
  id: string | undefined,
  engineId: string | undefined,
  expanded: boolean,
) {
  const [native, setNative] = useState<NativeSideView>()
  const [external, setExternal] = useState<EngineSessionSnapshot>()
  const [error, setError] = useState<string>()
  const [loading, setLoading] = useState(false)

  useEffect(() => {
    setNative(undefined)
    setExternal(undefined)
    setError(undefined)
    if (!id) return
    let current = true
    const fail = (cause: unknown) => {
      if (current)
        setError(cause instanceof Error ? cause.message : String(cause))
    }
    if (engineId) {
      let revision = 0
      let reading = false
      const refresh = async () => {
        revision++
        if (reading) return
        reading = true
        try {
          for (;;) {
            const captured = revision
            const snapshot = await client.request("engineSession/read", {
              sessionId: id,
            })
            if (!current) return
            setExternal(snapshot)
            setError(undefined)
            if (captured === revision) return
          }
        } catch (cause) {
          fail(cause)
        } finally {
          reading = false
        }
      }
      const unsubscribe = client.subscribeToEngineSessionChanges((changed) => {
        if (!changed || changed === id) void refresh()
      })
      void refresh()
      return () => {
        current = false
        unsubscribe()
      }
    }
    const stream = client.openSessionStream(id, 0, {
      onSnapshot(snapshot) {
        if (!current) return
        const session = snapshot.session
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
          completionSeq:
            (session.latestCompletionSeq ?? 0) > boundary
              ? session.latestCompletionSeq
              : undefined,
        })
        setError(undefined)
      },
      onEvent(event) {
        if (!current) return
        setNative(
          (state) =>
            state && {
              ...state,
              own: reduceSessionExecution(state.own, {
                type: "durable",
                event,
              }),
              completionSeq:
                event.type === "turn.completed" &&
                event.data.outcome.status === "completed"
                  ? event.seq
                  : state.completionSeq,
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
        if (current) setNative(undefined)
      },
      onReady() {
        if (current) setError(undefined)
      },
      onDisconnected: fail,
      onError: fail,
    })
    return () => {
      current = false
      stream.close()
    }
  }, [client, id, engineId])

  const loadEarlier = async () => {
    if (loading || !native || native.before === undefined || !id) return
    const { before, session } = native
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
      const boundary = session.inheritedThroughSeq ?? 0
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
    } catch (cause) {
      setError(String(cause))
    } finally {
      setLoading(false)
    }
  }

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

  const engine = useMemo(
    () => external && projectEngineSession(external),
    [external],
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
  return {
    native,
    external,
    engine,
    view,
    error,
    loadEarlier,
    loadTurnActivity,
    loading,
  }
}
