import { ArrowDown } from "lucide-react"
import {
  type ComponentProps,
  type ReactNode,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
} from "react"
import type { ExecutionView } from "../../shared/execution-view.ts"
import { ConversationScrollContext } from "../hooks/conversation-scroll-context.ts"
import type { usePinnedScroll } from "../hooks/use-pinned-scroll.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { cn } from "../lib/utils.ts"
import {
  ConversationFind,
  type ConversationFindHistory,
} from "./conversation-find.tsx"
import { ConversationMessages } from "./conversation-messages.tsx"
import {
  ConversationNavigation,
  isConversationRequest,
} from "./conversation-navigation.tsx"
import {
  type ConversationScope,
  ConversationScopeContext,
} from "./conversation-scope.tsx"
import { SessionElicitation } from "./session-elicitation.tsx"
import { ScrollArea } from "./ui/scroll-area.tsx"

export function ConversationPane({
  scope,
  side,
  scroll,
  view,
  label,
  historyRevision = 0,
  loading,
  emptyState,
  emptyTranscript,
  active = true,
  find,
  interactive,
  footerNotice,
  beforeMessages,
  afterMessages,
  scrollEvents,
  children,
}: Readonly<{
  scope: ConversationScope
  side: boolean
  scroll: ReturnType<typeof usePinnedScroll>
  view?: ExecutionView | undefined
  label?: string
  historyRevision?: number
  loading?: boolean
  emptyState?: ReactNode
  emptyTranscript?: ReactNode
  active?: boolean
  find:
    | Readonly<{
        scopeId: string
        entries: ExecutionView["entries"] | undefined
        history?: ConversationFindHistory | undefined
      }>
    | undefined
  interactive: boolean
  footerNotice?: ReactNode
  beforeMessages?: ReactNode
  afterMessages?: ReactNode
  scrollEvents?: Pick<
    ComponentProps<"div">,
    "onScroll" | "onWheel" | "onTouchStart" | "onTouchMove" | "onKeyDown"
  >
  children?: ReactNode
}>) {
  const { t } = useTranslation()
  const { sessionId, apiBase } = scope
  const surfaceRef = useRef<HTMLDivElement>(null)
  const dockRef = useRef<HTMLDivElement>(null)
  const anchors = useRef(new Map<string, HTMLDivElement>())
  const [visibleInputs, setVisibleInputs] = useState<ReadonlySet<string>>(
    new Set(),
  )
  const entries = view?.entries
  const inputIds = entries
    ?.flatMap((entry) => (isConversationRequest(entry) ? [entry.inputId] : []))
    .join("\0")
  const updateVisibleInputs = useCallback(() => {
    const viewport = scroll.viewportRef.current
    if (!viewport) return
    const { top, bottom } = viewport.getBoundingClientRect()
    const tops = (inputIds ? inputIds.split("\0") : []).map((inputId) => ({
      inputId,
      top: anchors.current.get(inputId)?.getBoundingClientRect().top,
    }))
    // A request stays active through its response, up to the next request.
    const next = new Set<string>()
    tops.forEach((entry, index) => {
      if (entry.top === undefined) return
      const end = tops[index + 1]?.top ?? Number.POSITIVE_INFINITY
      if (entry.top < bottom && end > top) next.add(entry.inputId)
    })
    setVisibleInputs((previous) =>
      previous.size === next.size && [...next].every((id) => previous.has(id))
        ? previous
        : next,
    )
  }, [inputIds, scroll.viewportRef])
  const onInputRef = useCallback(
    (inputId: string, node: HTMLDivElement | null) => {
      if (node) anchors.current.set(inputId, node)
      else anchors.current.delete(inputId)
    },
    [],
  )

  useLayoutEffect(() => {
    const content = scroll.contentRef.current
    const viewport = scroll.viewportRef.current
    if (!active || loading || !content || !viewport) return
    updateVisibleInputs()
    const observer = new ResizeObserver(updateVisibleInputs)
    observer.observe(content)
    observer.observe(viewport)
    return () => observer.disconnect()
  }, [
    active,
    loading,
    scroll.contentRef,
    scroll.viewportRef,
    updateVisibleInputs,
  ])

  useLayoutEffect(() => {
    const surface = surfaceRef.current
    const dock = dockRef.current
    if (!active || !surface || !dock) return
    const updateDockHeight = () => {
      surface.style.setProperty(
        "--conversation-dock-height",
        `${Math.ceil(dock.getBoundingClientRect().height)}px`,
      )
      scroll.onLayoutChange()
    }
    updateDockHeight()
    const observer = new ResizeObserver(updateDockHeight)
    observer.observe(dock)
    return () => {
      observer.disconnect()
      surface.style.removeProperty("--conversation-dock-height")
    }
  }, [active, scroll.onLayoutChange])

  return (
    <ConversationScopeContext.Provider value={scope}>
      <ConversationScrollContext.Provider value={scroll}>
        <div
          ref={surfaceRef}
          className="conversation-surface relative flex min-h-0 flex-1"
          data-conversation-pane=""
          data-empty={emptyState !== undefined || undefined}
        >
          {sessionId && !loading && find && (
            <ConversationFind
              key={sessionId}
              sessionId={sessionId}
              apiBase={apiBase}
              scopeId={find.scopeId}
              side={side}
              enabled={active}
              containerRef={surfaceRef}
              contentRef={scroll.contentRef}
              onJump={scroll.jumpToFindMatch}
              entries={find.entries}
              history={find.history}
            />
          )}
          <ScrollArea
            {...scrollEvents}
            role={label ? "region" : undefined}
            aria-label={label}
            className={cn(
              "min-h-0 min-w-0 flex-1",
              emptyState !== undefined && "hidden",
            )}
            viewportClassName="conversation-transcript-viewport"
            viewportRef={scroll.viewportRef}
            onScroll={(event) => {
              if (!active) return
              scroll.onScroll()
              updateVisibleInputs()
              scrollEvents?.onScroll?.(event)
            }}
          >
            <div
              ref={scroll.contentRef}
              className="conversation-content mx-auto flex w-full flex-col"
            >
              {beforeMessages}
              {loading ? (
                <p
                  role="status"
                  className="py-12 text-center text-sm text-muted-foreground"
                >
                  {t("Loading conversation…")}
                </p>
              ) : view === undefined ||
                (view.entries.length === 0 &&
                  view.activeTurnId === undefined) ? (
                (emptyTranscript ?? (
                  <p className="py-12 text-center text-sm text-muted-foreground">
                    {t("Conversation will appear here")}
                  </p>
                ))
              ) : (
                <ConversationMessages
                  view={view}
                  historyRevision={historyRevision}
                  onInputRef={onInputRef}
                />
              )}
              {!loading && afterMessages}
              {!loading && interactive && active && sessionId && (
                <SessionElicitation sessionId={sessionId} apiBase={apiBase} />
              )}
            </div>
          </ScrollArea>
          {loading || !entries ? null : (
            <ConversationNavigation
              entries={entries}
              visibleInputs={visibleInputs}
              viewportRef={scroll.viewportRef}
              contentRef={scroll.contentRef}
              onJump={(inputId) => {
                const node = anchors.current.get(inputId)
                if (node) scroll.jumpToElement(node)
              }}
            />
          )}
          <button
            type="button"
            aria-label={t("Jump to latest output")}
            onClick={scroll.jumpToBottom}
            data-visible={!scroll.atBottom}
            tabIndex={scroll.atBottom ? -1 : 0}
            aria-hidden={scroll.atBottom}
            className="conversation-jump"
          >
            <ArrowDown className="size-5" />
          </button>
          <div ref={dockRef} className="conversation-dock">
            {emptyState}
            {interactive && (
              <div className="conversation-dock-notices">{footerNotice}</div>
            )}
            {children}
          </div>
        </div>
      </ConversationScrollContext.Provider>
    </ConversationScopeContext.Provider>
  )
}
