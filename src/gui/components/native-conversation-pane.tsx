import { Check, Plus, X } from "lucide-react"
import {
  type ComponentProps,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react"
import type { ModelSelection } from "../../protocol/events.ts"
import type { ModelRoutePreview } from "../../protocol/model-routing.ts"
import type { InputDraft } from "../../protocol/user-input.ts"
import { discardDraftAttachments } from "../composer-attachments.ts"
import type { ExecutionEntry, ExecutionView } from "../execution-view.ts"
import { ConversationScrollContext } from "../hooks/conversation-scroll-context.ts"
import { nativeRouteError } from "../hooks/use-composer-route.ts"
import { usePinnedScroll } from "../hooks/use-pinned-scroll.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { useProvidersStore } from "../store/renderer-stores.ts"
import {
  useVisualizationSelection,
  type VisualizationSelection,
} from "../visualization-selection.ts"
import { ApprovalRequests } from "./approval-bar.tsx"
import { ComposerSurface } from "./composer-surface.tsx"
import { ContextWindowIndicator } from "./context-window-indicator.tsx"
import {
  ConversationFind,
  type ConversationFindHistory,
} from "./conversation-find.tsx"
import {
  type ConversationScope,
  ConversationScopeContext,
  useConversationScope,
} from "./conversation-scope.tsx"
import {
  type ContextSourceNavigation,
  findContextSource,
  revealContextSourceEvent,
} from "./excerpt-source.tsx"
import { ModelSelector } from "./model-selector.tsx"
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

export function NativeConversationPane({
  scope,
  sessionTitle,
  view,
  historyRevision = 0,
  selectionRevision = 0,
  historyBefore,
  historyLoading = false,
  hydrating = false,
  loadEarlierHistory,
  prefetchEarlierHistory,
  loadHistoryThrough,
  findHistory,
  isCurrent,
  isResolving,
  onResolve,
  active = true,
  side = false,
  scrollPosition,
  beforeMessages,
  footerNotice,
  children,
  emptyState,
  emptyTranscript,
  loading = false,
}: Readonly<{
  scope: ConversationScope
  sessionTitle?: string | undefined
  view?: ExecutionView | undefined
  historyRevision?: number
  selectionRevision?: number
  historyBefore?: number | undefined
  historyLoading?: boolean
  hydrating?: boolean
  loadEarlierHistory?: (options: { beforePrepend(): void }) => Promise<boolean>
  prefetchEarlierHistory?: (() => Promise<unknown>) | undefined
  loadHistoryThrough?:
    | ((itemId: string, signal?: AbortSignal) => Promise<boolean>)
    | undefined
  findHistory?: ConversationFindHistory | undefined
  isCurrent(): boolean
  isResolving?(id: string): boolean
  onResolve?(turnId: string, id: string, behavior: "allow" | "deny"): void
  active?: boolean
  side?: boolean
  scrollPosition?: Omit<
    NonNullable<Parameters<typeof usePinnedScroll>[2]>,
    "active"
  >
  beforeMessages?: ReactNode
  footerNotice?: ReactNode
  children?: ReactNode
  emptyState?: ReactNode
  emptyTranscript?: ReactNode
  loading?: boolean
}>) {
  const { t } = useTranslation()
  const { sessionId, threadId } = scope
  const containerRef = useRef<HTMLDivElement>(null)
  const scroll = usePinnedScroll(threadId, historyRevision, {
    ...scrollPosition,
    active: active && (!sessionId || view !== undefined),
  })
  const current = useRef({ active, isCurrent, entries: view?.entries })
  current.current = { active, isCurrent, entries: view?.entries }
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
    if (!active || !sessionId || !loadHistoryThrough) return
    const revealSource = (event: Event) => {
      const navigation = (event as CustomEvent<ContextSourceNavigation>).detail
      const source = navigation.source
      if (
        source.kind !== "message" ||
        source.sessionId !== sessionId ||
        !current.current.isCurrent() ||
        containsMessageSource(current.current.entries ?? [], source.messageId)
      )
        return
      setPendingSource({
        navigation,
        selectionRevision,
        historyRevision,
      })
    }
    window.addEventListener(revealContextSourceEvent, revealSource)
    return () =>
      window.removeEventListener(revealContextSourceEvent, revealSource)
  }, [
    active,
    sessionId,
    selectionRevision,
    historyRevision,
    loadHistoryThrough,
  ])
  useEffect(() => {
    if (!pendingSource) return
    const { navigation } = pendingSource
    const source = navigation.source
    if (
      !active ||
      source.kind !== "message" ||
      source.sessionId !== sessionId ||
      pendingSource.selectionRevision !== selectionRevision ||
      pendingSource.historyRevision !== historyRevision
    ) {
      setPendingSource(undefined)
      return
    }
    if (containsMessageSource(view?.entries ?? [], source.messageId)) {
      // The new TurnBlock must mount its disclosure listener before retrying.
      const frame = requestAnimationFrame(() => {
        if (!current.current.active || !isCurrent()) return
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
    if (!historyLoading && historyBefore !== undefined && loadHistoryThrough) {
      void loadHistoryThrough(source.messageId).then((found) => {
        if (!found)
          setPendingSource((current) =>
            current === pendingSource ? undefined : current,
          )
      })
    } else if (!historyLoading) {
      setPendingSource(undefined)
    }
  }, [
    pendingSource,
    active,
    isCurrent,
    sessionId,
    selectionRevision,
    historyRevision,
    view?.entries,
    historyLoading,
    historyBefore,
    loadHistoryThrough,
  ])
  const prefetchNearEarlierHistory = useCallback(() => {
    const viewport = scroll.viewportRef.current
    if (
      !active ||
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
      void prefetchEarlierHistory?.()
  }, [
    active,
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
        !active ||
        !loadEarlierHistory ||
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
          if (
            loadingEarlier.current !== request ||
            !current.current.active ||
            !isCurrent()
          )
            return
          const content = scroll.contentRef.current
          if (!content) return
          const node =
            (side && content.querySelector('[data-context-kind="message"]')) ||
            content.firstElementChild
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
      active,
      side,
      isCurrent,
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
      !active ||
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
    active,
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
    if (!active || historyBefore === undefined || !content || !viewport) return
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
    active,
    historyBefore,
    scroll.contentRef,
    scroll.viewportRef,
    prefetchNearEarlierHistory,
    requestEarlierHistory,
  ])
  return (
    <ConversationScopeContext.Provider
      value={{
        ...scope,
        ...(onResolve &&
          isResolving && {
            renderApproval: (entry) => (
              <ApprovalRequests
                owner={[t(side ? "Side chat" : "Main chat"), sessionTitle]
                  .filter(Boolean)
                  .join(" · ")}
                pending={[entry]}
                isResolving={isResolving}
                onResolve={onResolve}
              />
            ),
          }),
      }}
    >
      <TranscriptSurface
        containerRef={containerRef}
        scroll={scroll}
        view={view}
        {...(side
          ? { label: t("Side chat messages"), hasNavigation: false }
          : {})}
        active={active}
        historyRevision={historyRevision}
        loading={loading}
        emptyState={emptyState}
        emptyTranscript={emptyTranscript}
        afterMessages={
          active &&
          sessionId &&
          (children !== undefined || onResolve) && (
            <SessionElicitation sessionId={sessionId} apiBase={scope.apiBase} />
          )
        }
        beforeMessages={
          <>
            {beforeMessages}
            {side && historyBefore !== undefined && (
              <button
                type="button"
                className="side-chat-history-toggle"
                disabled={historyLoading}
                onClick={() => requestEarlierHistory(true)}
              >
                {t("Load earlier messages")}
              </button>
            )}
          </>
        }
        overlay={
          sessionId && !loading ? (
            <ConversationFind
              key={sessionId}
              sessionId={sessionId}
              apiBase={scope.apiBase}
              scopeId={side ? threadId : `${scope.apiBase}:${threadId}`}
              side={side}
              enabled={active}
              containerRef={containerRef}
              contentRef={scroll.contentRef}
              onJump={scroll.jumpToFindMatch}
              entries={view?.entries}
              history={findHistory}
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
        {children === undefined && onResolve === undefined ? null : (
          <>
            <div className="conversation-dock-notices">{footerNotice}</div>
            {children}
          </>
        )}
      </TranscriptSurface>
    </ConversationScopeContext.Provider>
  )
}

export function NativeComposer({
  view,
  model,
  preview,
  changeModel,
  attachmentTarget,
  attachmentError,
  onAttachmentError,
  onSubmit,
  onResume,
  submissionBlocked,
  ...props
}: Omit<
  ComponentProps<typeof ComposerSurface>,
  | "activeTurnId"
  | "historyParts"
  | "modelControls"
  | "supportsImages"
  | "importAttachments"
  | "readingAttachments"
  | "attachmentError"
  | "onAttachmentError"
  | "selectionSummary"
  | "onSubmit"
> &
  Readonly<{
    onSubmit(
      parts: InputDraft,
      mode?: "auto" | "queue",
      selection?: VisualizationSelection,
    ): void
    view: ExecutionView | undefined
    model: ModelSelection | undefined
    preview: ModelRoutePreview | undefined
    changeModel?: (selection: ModelSelection | undefined) => void
    attachmentTarget(): { sessionId?: string | undefined } | undefined
    attachmentError?: string | undefined
    onAttachmentError?: (error: string | undefined) => void
  }>) {
  const { t } = useTranslation()
  const scroll = useContext(ConversationScrollContext)
  const selection = useVisualizationSelection(useConversationScope())
  const [readingAttachments, setReadingAttachments] = useState(false)
  const [localError, setLocalError] = useState<string>()
  const catalogModel = useProvidersStore((state) =>
    state.providers
      .find((entry) => entry.name === model?.provider)
      ?.models.find((entry) => entry.id === model?.model),
  )
  const routeError = nativeRouteError(preview, t)
  const context = view?.contextTokens
  // Catalog capacity is a fallback only for older records of this same model.
  const capacity =
    context?.capacityTokens ??
    (context &&
    context.provider === model?.provider &&
    context.model === model?.model
      ? catalogModel?.effectiveContextWindowTokens
      : undefined)
  return (
    <ComposerSurface
      {...props}
      activeTurnId={view?.activeTurnId}
      selectionSummary={
        selection.items.length > 0 && (
          <fieldset
            aria-label={t("Visualization selections")}
            className="mx-3 mt-2 grid max-h-[25vh] min-w-0 gap-1 overflow-y-auto text-xs"
          >
            {!selection.selected && (
              <span className="px-1 text-muted-foreground">
                {t("Choose a selection to include in your message")}
              </span>
            )}
            {selection.items.map((item) => (
              <div
                key={item.id}
                className="flex items-start rounded-lg bg-muted"
              >
                <button
                  type="button"
                  className="flex min-w-0 flex-1 items-start gap-1.5 rounded-lg p-2 text-left text-muted-foreground hover:text-foreground aria-pressed:text-foreground"
                  aria-pressed={selection.selected === item}
                  onClick={() => selection.toggle(item)}
                >
                  {selection.selected === item ? (
                    <Check className="size-4 shrink-0" />
                  ) : (
                    <Plus className="size-4 shrink-0" />
                  )}
                  <span className="whitespace-pre-wrap [overflow-wrap:anywhere]">
                    <bdi className="font-medium">{item.title}</bdi> ·{" "}
                    <bdi>{item.modelContent}</bdi>
                  </span>
                </button>
                <button
                  type="button"
                  className="rounded-lg p-2 text-muted-foreground hover:text-foreground"
                  aria-label={t("Remove selection from {0}", item.title)}
                  onClick={() => selection.remove(item)}
                >
                  <X className="size-4" />
                </button>
              </div>
            ))}
          </fieldset>
        )
      }
      historyParts={
        view?.entries.flatMap((entry) =>
          entry.kind === "user_input" ? [entry.content] : [],
        ) ?? []
      }
      modelControls={
        <>
          <ContextWindowIndicator
            usedTokens={context?.activeContextTokens}
            capacity={capacity}
          />
          <ModelSelector
            routePreview={{ value: preview }}
            {...(changeModel && {
              selection: model,
              onChange: changeModel,
            })}
          />
        </>
      }
      supportsImages={
        catalogModel === undefined ||
        ((preview?.inputModalities ?? catalogModel.inputModalities)?.includes(
          "image",
        ) ??
          false)
      }
      onSubmit={(parts, mode) => {
        scroll?.jumpToBottom()
        onSubmit(parts, mode, selection.selected)
      }}
      onResume={
        onResume &&
        (() => {
          scroll?.jumpToBottom()
          onResume()
        })
      }
      importAttachments={async (prepare, validate) => {
        setReadingAttachments(true)
        try {
          validate?.()
          const prepared = await prepare()
          if (!prepared) return
          try {
            const target = attachmentTarget()
            if (!target) return
            const attachments = await prepared.collect(
              props.sessionId ?? target.sessionId,
            )
            if (!attachmentTarget()) {
              await discardDraftAttachments(attachments, props.apiBase)
              return
            }
            return attachments
          } finally {
            await prepared.cleanup?.()
          }
        } finally {
          setReadingAttachments(false)
        }
      }}
      readingAttachments={readingAttachments}
      submissionBlocked={submissionBlocked === true || routeError !== undefined}
      attachmentError={
        (onAttachmentError ? attachmentError : localError) ?? routeError
      }
      onAttachmentError={onAttachmentError ?? setLocalError}
    />
  )
}
