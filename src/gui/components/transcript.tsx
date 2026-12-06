import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react"
import type { ExecutionEntry } from "../execution-view.ts"
import { executionEntries } from "../execution-view.ts"
import { usePinnedScroll } from "../hooks/use-pinned-scroll.ts"
import { useExecutionView, useSessionStore } from "../store/renderer-stores.ts"
import { selectCurrentThreadId } from "../store/session-state.ts"
import { ConversationFind } from "./conversation-find.tsx"
import {
  type ContextSourceNavigation,
  findContextSource,
  revealContextSourceEvent,
} from "./excerpt-source.tsx"
import { SessionElicitation } from "./session-elicitation.tsx"
import { TranscriptSurface } from "./transcript-surface.tsx"

function containsMessageSource(
  entries: readonly ExecutionEntry[],
  messageId: string,
): boolean {
  return entries.some((entry) =>
    entry.kind === "user_input" || entry.kind === "agent_input"
      ? entry.inputId === messageId
      : entry.kind === "tool"
        ? entry.execution.itemId === messageId
        : entry.kind === "assistant" && entry.itemId === messageId,
  )
}

export function Transcript({
  children,
  emptyState,
  loading = false,
}: Readonly<{
  children?: ReactNode
  emptyState?: ReactNode
  loading?: boolean
}>) {
  const view = useExecutionView()
  const sessionId = useSessionStore((state) => state.selection.sessionId)
  const historyRevision = useSessionStore((state) =>
    sessionId === undefined
      ? 0
      : (state.sessionHistoryRevisions[sessionId] ?? 0),
  )
  const historyBefore = useSessionStore((state) => state.historyBefore)
  const loadEarlierHistory = useSessionStore(
    (state) => state.loadEarlierHistory,
  )
  const prefetchEarlierHistory = useSessionStore(
    (state) => state.prefetchEarlierHistory,
  )
  const loadHistoryThrough = useSessionStore(
    (state) => state.loadHistoryThrough,
  )
  const historyLoading = useSessionStore((state) =>
    state.inFlightActions.has(`history:${state.selection.sessionId}`),
  )
  const hydrating = useSessionStore(
    (state) => state.hydratingSessionId === state.selection.sessionId,
  )
  const threadId = useSessionStore(selectCurrentThreadId)
  const scroll = usePinnedScroll(threadId, historyRevision)
  const selectionRevision = useSessionStore(
    (state) => state.sessionSelectionIntentRevision,
  )
  const loadingEarlier = useRef<
    | Readonly<{
        sessionId: string
        selectionRevision: number
        historyRevision: number
      }>
    | undefined
  >(undefined)
  const earlierAnchor = useRef<
    | Readonly<{
        request: object
        sessionId: string
        selectionRevision: number
        historyRevision: number
        before: number
        node: Element
        top: number
        height: number
      }>
    | undefined
  >(undefined)
  const previousScrollTop = useRef(0)
  const previousTouchY = useRef<number | undefined>(undefined)
  const [pendingSource, setPendingSource] = useState<
    | Readonly<{
        navigation: ContextSourceNavigation
        selectionRevision: number
        historyRevision: number
      }>
    | undefined
  >(undefined)
  useEffect(() => {
    const revealSource = (event: Event) => {
      const navigation = (event as CustomEvent<ContextSourceNavigation>).detail
      const source = navigation.source
      const state = useSessionStore.getState()
      if (
        source.kind !== "message" ||
        source.sessionId !== state.selection.sessionId ||
        containsMessageSource(
          executionEntries(state.execution),
          source.messageId,
        )
      )
        return
      setPendingSource({
        navigation,
        selectionRevision: state.sessionSelectionIntentRevision,
        historyRevision: state.sessionHistoryRevisions[source.sessionId] ?? 0,
      })
    }
    window.addEventListener(revealContextSourceEvent, revealSource)
    return () =>
      window.removeEventListener(revealContextSourceEvent, revealSource)
  }, [])
  useEffect(() => {
    if (!pendingSource) return
    const { navigation } = pendingSource
    const source = navigation.source
    if (
      source.kind !== "message" ||
      source.sessionId !== sessionId ||
      pendingSource.selectionRevision !== selectionRevision ||
      pendingSource.historyRevision !== historyRevision
    ) {
      setPendingSource(undefined)
      return
    }
    if (containsMessageSource(view.entries, source.messageId)) {
      // The new TurnBlock must mount its disclosure listener before retrying.
      const frame = requestAnimationFrame(() => {
        const state = useSessionStore.getState()
        if (
          state.selection.sessionId !== source.sessionId ||
          state.sessionSelectionIntentRevision !==
            pendingSource.selectionRevision ||
          (state.sessionHistoryRevisions[source.sessionId] ?? 0) !==
            pendingSource.historyRevision
        )
          return
        setPendingSource(undefined)
        const target = findContextSource(source)
        if (target) target.scrollIntoView(navigation.options)
        else
          window.dispatchEvent(
            new CustomEvent(revealContextSourceEvent, { detail: navigation }),
          )
      })
      return () => cancelAnimationFrame(frame)
    }
    if (!historyLoading && historyBefore !== undefined) {
      void loadHistoryThrough(source.messageId).then((found) => {
        const state = useSessionStore.getState()
        if (
          !found &&
          !state.inFlightActions.has(`history:${source.sessionId}`) &&
          !containsMessageSource(
            executionEntries(state.execution),
            source.messageId,
          )
        )
          setPendingSource((current) =>
            current === pendingSource ? undefined : current,
          )
      })
    } else if (!historyLoading) {
      setPendingSource(undefined)
    }
  }, [
    pendingSource,
    sessionId,
    selectionRevision,
    historyRevision,
    view.entries,
    historyLoading,
    historyBefore,
    loadHistoryThrough,
  ])
  const prefetchNearEarlierHistory = useCallback(() => {
    const viewport = scroll.viewportRef.current
    if (
      sessionId === undefined ||
      hydrating ||
      historyBefore === undefined ||
      !viewport ||
      viewport.clientHeight <= 0
    )
      return
    // One viewport of lead time hides a page read during ordinary scrolling.
    // This implementation boundary caches one page and never expands the DOM.
    if (
      viewport.scrollHeight <= viewport.clientHeight ||
      viewport.scrollTop <= viewport.clientHeight
    )
      void prefetchEarlierHistory()
  }, [
    sessionId,
    hydrating,
    historyBefore,
    prefetchEarlierHistory,
    scroll.viewportRef,
  ])
  const requestEarlierHistory = useCallback(
    (fillViewport = false) => {
      const viewport = scroll.viewportRef.current
      if (
        !viewport ||
        sessionId === undefined ||
        hydrating ||
        historyBefore === undefined ||
        loadingEarlier.current ||
        (!fillViewport && viewport.scrollTop > 48)
      ) {
        return
      }
      const request = { sessionId, selectionRevision, historyRevision }
      loadingEarlier.current = request
      void loadEarlierHistory({
        beforePrepend: () => {
          const state = useSessionStore.getState()
          if (
            loadingEarlier.current !== request ||
            state.selection.sessionId !== sessionId ||
            state.sessionSelectionIntentRevision !== selectionRevision ||
            (state.sessionHistoryRevisions[sessionId] ?? 0) !== historyRevision
          )
            return
          const node = scroll.contentRef.current?.firstElementChild
          if (!node) return
          scroll.pauseFollowing()
          // Capture immediately before the store commits the prepend. Streaming
          // and user scrolling while the request was pending belong to this view.
          earlierAnchor.current = {
            request,
            sessionId,
            selectionRevision,
            historyRevision,
            before: historyBefore,
            node,
            top: node.getBoundingClientRect().top,
            height: viewport.scrollHeight,
          }
        },
      }).then((loaded) => {
        if (!loaded && earlierAnchor.current?.request === request)
          earlierAnchor.current = undefined
        if (loadingEarlier.current === request)
          loadingEarlier.current = undefined
      })
    },
    [
      sessionId,
      selectionRevision,
      historyRevision,
      hydrating,
      historyBefore,
      loadEarlierHistory,
      scroll.viewportRef,
      scroll.contentRef,
      scroll.pauseFollowing,
    ],
  )
  const updateScroll = () => {
    prefetchNearEarlierHistory()
    const viewport = scroll.viewportRef.current
    if (!viewport) return
    const upward = viewport.scrollTop < previousScrollTop.current
    previousScrollTop.current = viewport.scrollTop
    if (upward) requestEarlierHistory()
  }
  useLayoutEffect(() => {
    const saved = earlierAnchor.current
    const viewport = scroll.viewportRef.current
    if (!saved || !viewport) return
    if (
      saved.sessionId !== sessionId ||
      saved.selectionRevision !== selectionRevision ||
      saved.historyRevision !== historyRevision
    ) {
      earlierAnchor.current = undefined
      return
    }
    if (historyBefore === saved.before) return
    earlierAnchor.current = undefined
    // Extending a turn across the page boundary can replace its first block.
    // The height captured at commit also preserves position in that case.
    viewport.scrollTop += scroll.contentRef.current?.contains(saved.node)
      ? saved.node.getBoundingClientRect().top - saved.top
      : viewport.scrollHeight - saved.height
    previousScrollTop.current = viewport.scrollTop
    scroll.onScroll()
  }, [
    historyBefore,
    sessionId,
    selectionRevision,
    historyRevision,
    scroll.contentRef,
    scroll.viewportRef,
    scroll.onScroll,
  ])
  useLayoutEffect(() => {
    if (
      loadingEarlier.current?.sessionId !== sessionId ||
      loadingEarlier.current?.selectionRevision !== selectionRevision ||
      loadingEarlier.current?.historyRevision !== historyRevision
    ) {
      loadingEarlier.current = undefined
      earlierAnchor.current = undefined
      previousScrollTop.current = scroll.viewportRef.current?.scrollTop ?? 0
      previousTouchY.current = undefined
    }
  }, [sessionId, selectionRevision, historyRevision, scroll.viewportRef])
  useLayoutEffect(() => {
    const content = scroll.contentRef.current
    const viewport = scroll.viewportRef.current
    if (!content || !viewport) return
    const updateLayout = () => {
      prefetchNearEarlierHistory()
      if (
        viewport.clientHeight > 0 &&
        viewport.scrollHeight <= viewport.clientHeight
      )
        requestEarlierHistory(true)
    }
    updateLayout()
    const observer = new ResizeObserver(updateLayout)
    observer.observe(content)
    observer.observe(viewport)
    return () => observer.disconnect()
  }, [
    scroll.contentRef,
    scroll.viewportRef,
    prefetchNearEarlierHistory,
    requestEarlierHistory,
  ])
  return (
    <TranscriptSurface
      scroll={scroll}
      view={view}
      historyRevision={historyRevision}
      loading={loading}
      emptyState={emptyState}
      overlay={
        sessionId && !loading ? (
          <ConversationFind
            key={sessionId}
            sessionId={sessionId}
            contentRef={scroll.contentRef}
            onJump={scroll.jumpToFindMatch}
          />
        ) : null
      }
      scrollEvents={{
        onScroll: updateScroll,
        onWheel: (event) => {
          if (event.deltaY < 0) requestEarlierHistory()
        },
        onTouchStart: (event) => {
          previousTouchY.current = event.touches[0]?.clientY
        },
        onTouchMove: (event) => {
          const y = event.touches[0]?.clientY
          if (
            y !== undefined &&
            previousTouchY.current !== undefined &&
            y > previousTouchY.current
          )
            requestEarlierHistory()
          previousTouchY.current = y
        },
        onKeyDown: (event) => {
          if (
            event.defaultPrevented ||
            (event.target instanceof HTMLElement &&
              (event.target.isContentEditable ||
                event.target.closest("input, textarea, select")))
          )
            return
          if (["ArrowUp", "PageUp", "Home"].includes(event.key))
            requestEarlierHistory()
        },
      }}
    >
      {children === undefined ? null : (
        <>
          <div className="conversation-dock-notices max-h-[45vh] overflow-y-auto">
            {loading ? null : <SessionElicitation />}
          </div>
          {children}
        </>
      )}
    </TranscriptSurface>
  )
}
