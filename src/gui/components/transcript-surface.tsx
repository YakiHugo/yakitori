import { ArrowDown } from "lucide-react"
import {
  type ComponentProps,
  type ReactNode,
  type RefObject,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
} from "react"
import type { ExecutionView } from "../execution-view.ts"
import { ConversationScrollContext } from "../hooks/conversation-scroll-context.ts"
import type { usePinnedScroll } from "../hooks/use-pinned-scroll.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { cn } from "../lib/utils.ts"
import { ConversationMessages } from "./conversation-messages.tsx"
import { ConversationNavigation } from "./conversation-navigation.tsx"
import { ScrollArea } from "./ui/scroll-area.tsx"

export function TranscriptSurface({
  scroll,
  view,
  label,
  historyRevision = 0,
  loading,
  emptyState,
  emptyTranscript,
  hasNavigation = true,
  active = true,
  containerRef,
  overlay,
  beforeMessages,
  afterMessages,
  scrollEvents,
  children,
}: Readonly<{
  scroll: ReturnType<typeof usePinnedScroll>
  view?: ExecutionView | undefined
  label?: string
  historyRevision?: number
  loading?: boolean
  emptyState?: ReactNode
  emptyTranscript?: ReactNode
  hasNavigation?: boolean
  active?: boolean
  containerRef?: RefObject<HTMLDivElement | null>
  overlay?: ReactNode
  beforeMessages?: ReactNode
  afterMessages?: ReactNode
  scrollEvents?: Pick<
    ComponentProps<"div">,
    "onScroll" | "onWheel" | "onTouchStart" | "onTouchMove" | "onKeyDown"
  >
  children?: ReactNode
}>) {
  const { t } = useTranslation()
  const localSurfaceRef = useRef<HTMLDivElement>(null)
  const surfaceRef = containerRef ?? localSurfaceRef
  const dockRef = useRef<HTMLDivElement>(null)
  const anchors = useRef(new Map<string, HTMLDivElement>())
  const [visibleInputs, setVisibleInputs] = useState<ReadonlySet<string>>(
    new Set(),
  )
  const entries = view?.entries
  const inputIds = (hasNavigation ? entries : undefined)
    ?.flatMap((entry) =>
      (entry.kind === "user_input" || entry.kind === "agent_input") &&
      !entry.steered
        ? [entry.inputId]
        : [],
    )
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
    if (!active || !hasNavigation || !content || !viewport) return
    updateVisibleInputs()
    const observer = new ResizeObserver(updateVisibleInputs)
    observer.observe(content)
    observer.observe(viewport)
    return () => observer.disconnect()
  }, [
    active,
    hasNavigation,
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
  }, [active, scroll.onLayoutChange, surfaceRef])

  return (
    <ConversationScrollContext.Provider value={scroll}>
      <div
        ref={surfaceRef}
        className="conversation-surface relative flex min-h-0 flex-1"
        data-conversation-pane=""
        data-empty={emptyState !== undefined || undefined}
      >
        {overlay}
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
            if (hasNavigation) updateVisibleInputs()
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
              (view.entries.length === 0 && view.activeTurnId === undefined) ? (
              (emptyTranscript ?? (
                <p className="py-12 text-center text-sm text-muted-foreground">
                  {t("Conversation will appear here")}
                </p>
              ))
            ) : (
              <ConversationMessages
                view={view}
                historyRevision={historyRevision}
                {...(hasNavigation && { onInputRef })}
              />
            )}
            {!loading && afterMessages}
          </div>
        </ScrollArea>
        {!hasNavigation || loading || !entries ? null : (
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
          {children}
        </div>
      </div>
    </ConversationScrollContext.Provider>
  )
}
