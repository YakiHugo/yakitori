import { type ReactNode, useCallback } from "react"
import type { HistoryLocation } from "../../protocol/application.ts"
import { useExecutionView, useSessionStore } from "../store/renderer-stores.ts"
import { selectCurrentThreadId } from "../store/session-state.ts"
import { NativeConversationPane } from "./native-conversation-pane.tsx"

export function Transcript({
  active = true,
  children,
  emptyState,
  loading = false,
}: Readonly<{
  active?: boolean
  children?: ReactNode
  emptyState?: ReactNode
  loading?: boolean
}>) {
  const view = useExecutionView()
  const sessionId = useSessionStore((state) => state.selection.sessionId)
  const apiBase = useSessionStore((state) => state.apiBase)
  const session = useSessionStore((state) => state.selectedSession)
  const workspaceRoot = useSessionStore(
    (state) => state.execution.workingDirectory,
  )
  const threadId = useSessionStore(selectCurrentThreadId)
  const historyRevision = useSessionStore((state) =>
    sessionId === undefined
      ? 0
      : (state.sessionHistoryRevisions[sessionId] ?? 0),
  )
  const selectionRevision = useSessionStore(
    (state) => state.sessionSelectionIntentRevision,
  )
  const historyBefore = useSessionStore((state) => state.historyBefore)
  const historyLoading = useSessionStore((state) =>
    state.inFlightActions.has(`history:${sessionId}`),
  )
  const hydrating = useSessionStore(
    (state) => state.hydratingSessionId === sessionId,
  )
  const loadEarlierHistory = useSessionStore(
    (state) => state.loadEarlierHistory,
  )
  const prefetchEarlierHistory = useSessionStore(
    (state) => state.prefetchEarlierHistory,
  )
  const loadHistoryThrough = useSessionStore(
    (state) => state.loadHistoryThrough,
  )
  const resolvePermission = useSessionStore((state) => state.resolvePermission)
  const permissionActions = useSessionStore((state) => state.inFlightActions)
  const isCurrent = useCallback(() => {
    const state = useSessionStore.getState()
    return (
      state.apiBase === apiBase &&
      state.selection.sessionId === sessionId &&
      state.sessionSelectionIntentRevision === selectionRevision &&
      (sessionId === undefined ||
        (state.sessionHistoryRevisions[sessionId] ?? 0) === historyRevision)
    )
  }, [apiBase, sessionId, selectionRevision, historyRevision])
  return (
    <NativeConversationPane
      active={active}
      sessionTitle={session?.title}
      scope={{
        sessionId,
        rolloutId: session?.rolloutId,
        threadId,
        apiBase,
        workspaceRoot,
        capabilities: {
          editable: true,
          supportsContextExcerpts: true,
          historyOwnership: "canonical",
        },
        interactiveQuestions: true,
      }}
      view={view}
      loading={loading}
      emptyState={emptyState}
      historyRevision={historyRevision}
      selectionRevision={selectionRevision}
      historyBefore={historyBefore}
      historyLoading={historyLoading}
      hydrating={hydrating}
      loadEarlierHistory={loadEarlierHistory}
      prefetchEarlierHistory={prefetchEarlierHistory}
      loadHistoryThrough={loadHistoryThrough}
      isCurrent={isCurrent}
      findHistory={{
        rolloutId: session?.rolloutId,
        inputCount: session?.counts.inputs,
        activeTurnId: view.activeTurnId,
        completionSeq: session?.latestCompletionSeq,
        before: historyBefore,
        loading: historyLoading,
        onLoadHistoryThrough: loadHistoryThrough,
        onHistoricalMatch:
          sessionId && historyBefore !== undefined
            ? (location: HistoryLocation) => {
                if (isCurrent())
                  useSessionStore.setState({
                    historyMatch: {
                      sessionId,
                      ...(session?.title === undefined
                        ? {}
                        : { title: session.title }),
                      location,
                    },
                  })
              }
            : undefined,
      }}
      {...(children !== undefined && {
        isResolving: (id: string) => permissionActions.has(`permission:${id}`),
        onResolve: resolvePermission,
      })}
    >
      {children}
    </NativeConversationPane>
  )
}
