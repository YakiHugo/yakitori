import { ChevronDown, ChevronUp, Search, X } from "lucide-react"
import {
  type RefObject,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import type {
  ApiSearchSessionOccurrencesResponse,
  HistoryLocation,
} from "../../protocol/application.ts"
import type { ExecutionEntry } from "../../protocol/execution-view.ts"
import { literalMatches } from "../../shared/literal-matches.ts"
import { markdownVisibleText } from "../../shared/markdown-visible-text.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { isUnmodifiedEscape } from "../lib/escape-key.ts"
import { getAppRpcClient } from "../lib/rpc-client.ts"
import { useThreadScopeState } from "../store/thread-scope-store.ts"
import { useWorkspaceStore } from "../store/workspace-store.ts"
import { conversationFindRanges } from "./conversation-find-text.ts"
import "./conversation-find.css"

type Occurrence = ApiSearchSessionOccurrencesResponse["data"][number]
type FindResult = Readonly<{
  term: string
  rolloutId?: string
  data: readonly Occurrence[]
  loading: boolean
  error?: string
}>
const emptyMatches: readonly Occurrence[] = []
const emptyEntries: readonly ExecutionEntry[] = []

type FindShortcutScope = Readonly<{
  containerRef: RefObject<HTMLDivElement | null>
  side: boolean
  show(): void
  dismiss(): boolean
}>
const shortcutScopes = new Set<FindShortcutScope>()
let activeContainer: HTMLElement | null = null
let activeSidePane = false
let trackedWorkspaceSessionId: string | undefined
let trackedSideConversationKey: string | undefined
let unsubscribeWorkspace: (() => void) | undefined

function isVisiblePane(
  element: Element | null | undefined,
): element is HTMLElement {
  return (
    element instanceof HTMLElement &&
    element.isConnected &&
    !element.closest("[hidden]") &&
    element.checkVisibility()
  )
}

function workspaceSideConversationKey(
  state = useWorkspaceStore.getState(),
): string | undefined {
  const presentation = state.presentationBySession[state.sessionId ?? ""]
  if (!presentation?.open || !presentation.activeId) return undefined
  const activeTab = state.tabs.find(
    (tab) =>
      tab.id === presentation.activeId &&
      tab.workspaceSessionId === state.sessionId,
  )
  if (activeTab?.kind === "chat")
    return `chat:${activeTab.id}:${activeTab.sessionId ?? ""}`
  if (activeTab?.kind === "agents" && activeTab.selectedAgentId)
    return `agent:${activeTab.id}:${activeTab.selectedAgentId}`
  return undefined
}

function trackPaneInteraction(event: Event) {
  const target = event.target instanceof Element ? event.target : null
  if (
    !target ||
    target === document.body ||
    target === document.documentElement
  )
    return
  for (const scope of shortcutScopes) {
    const container = scope.containerRef.current
    if (isVisiblePane(container) && container.contains(target)) {
      activeContainer = container
      activeSidePane = scope.side
      return
    }
  }
  const pane = target.closest("[data-conversation-pane]")
  if (isVisiblePane(pane)) {
    activeContainer = pane
    activeSidePane = Boolean(
      pane.closest(".workspace-frame, [data-side-chat-id], .subagent-panel"),
    )
    return
  }
  if (event.type !== "pointerdown" && event.type !== "focusin") return
  if (target.closest("[data-side-chat-id], .subagent-panel")) {
    activeContainer = null
    activeSidePane = true
    return
  }
  const tab = target.closest('[role="tab"][aria-controls]')
  if (tab) {
    const panel = document.getElementById(
      tab.getAttribute("aria-controls") ?? "",
    )
    const kind = panel?.getAttribute("data-kind")
    if (kind) {
      activeContainer = null
      activeSidePane = kind === "chat" || kind === "agents"
      return
    }
  }
  if (target.closest(".workspace-header, .workspace-frame")) return
  activeContainer = null
  activeSidePane = false
}

function attachShortcutListeners() {
  const workspace = useWorkspaceStore.getState()
  trackedWorkspaceSessionId = workspace.sessionId
  trackedSideConversationKey = workspaceSideConversationKey(workspace)
  activeContainer = null
  const presentation =
    workspace.presentationBySession[workspace.sessionId ?? ""]
  activeSidePane = Boolean(
    trackedSideConversationKey && presentation?.open && presentation.expanded,
  )
  unsubscribeWorkspace = useWorkspaceStore.subscribe((state) => {
    const nextSessionId = state.sessionId
    const nextSideKey = workspaceSideConversationKey(state)
    if (nextSessionId !== trackedWorkspaceSessionId) {
      trackedWorkspaceSessionId = nextSessionId
      trackedSideConversationKey = nextSideKey
      activeContainer = null
      const nextPresentation =
        state.presentationBySession[state.sessionId ?? ""]
      activeSidePane = Boolean(
        nextSideKey && nextPresentation?.open && nextPresentation.expanded,
      )
      return
    }
    if (nextSideKey === trackedSideConversationKey) return
    trackedSideConversationKey = nextSideKey
    activeContainer = null
    activeSidePane = nextSideKey !== undefined
  })
  document.addEventListener("pointerdown", trackPaneInteraction, true)
  document.addEventListener("focusin", trackPaneInteraction, true)
  document.addEventListener("touchstart", trackPaneInteraction, {
    capture: true,
    passive: true,
  })
  document.addEventListener("wheel", trackPaneInteraction, {
    capture: true,
    passive: true,
  })
  window.addEventListener("keydown", findShortcut)
  document.addEventListener("keydown", dismissFind)
}

function detachShortcutListeners() {
  unsubscribeWorkspace?.()
  unsubscribeWorkspace = undefined
  activeContainer = null
  activeSidePane = false
  trackedWorkspaceSessionId = undefined
  trackedSideConversationKey = undefined
  document.removeEventListener("pointerdown", trackPaneInteraction, true)
  document.removeEventListener("focusin", trackPaneInteraction, true)
  document.removeEventListener("touchstart", trackPaneInteraction, true)
  document.removeEventListener("wheel", trackPaneInteraction, true)
  window.removeEventListener("keydown", findShortcut)
  document.removeEventListener("keydown", dismissFind)
}

function activeFindScope(): FindShortcutScope | undefined {
  let main: FindShortcutScope | undefined
  let side: FindShortcutScope | undefined
  let exact: FindShortcutScope | undefined
  for (const scope of shortcutScopes) {
    const container = scope.containerRef.current
    if (!isVisiblePane(container)) continue
    if (container === activeContainer) exact = scope
    if (scope.side) side = scope
    else main = scope
  }

  const selection = window.getSelection()
  if (selection && !selection.isCollapsed && selection.anchorNode) {
    const anchor =
      selection.anchorNode instanceof Element
        ? selection.anchorNode
        : selection.anchorNode.parentElement
    const selectedPane = anchor?.closest("[data-conversation-pane]")
    if (isVisiblePane(selectedPane)) {
      for (const scope of shortcutScopes) {
        if (scope.containerRef.current === selectedPane) return scope
      }
      return undefined
    }
  }

  if (isVisiblePane(activeContainer)) return exact

  const focused =
    document.activeElement instanceof Element ? document.activeElement : null
  const focusedPane = focused?.closest("[data-conversation-pane]") ?? null
  if (isVisiblePane(focusedPane)) {
    for (const scope of shortcutScopes) {
      if (scope.containerRef.current === focusedPane) return scope
    }
    return undefined
  }

  const overlaySide = side?.containerRef.current?.closest(
    '.workspace-frame[data-open="true"][data-overlay="true"]',
  )
    ? side
    : undefined
  if (overlaySide) return overlaySide

  if (activeSidePane) {
    if (side) return side
    const unsentSide = document.querySelector(
      ".workspace-frame [data-conversation-pane]",
    )
    if (isVisiblePane(unsentSide)) return undefined
    return main
  }
  return main ?? side
}

function inVisibleCodeEditor(target: EventTarget | null): boolean {
  const editor =
    (target instanceof Element ? target.closest(".cm-editor") : null) ??
    document.activeElement?.closest(".cm-editor")
  return isVisiblePane(editor)
}

function isFindKey(event: KeyboardEvent): boolean {
  return (
    event.key.toLowerCase() === "f" ||
    (event.code === "KeyF" && !/^[a-z]$/i.test(event.key))
  )
}

function findShortcut(event: KeyboardEvent) {
  if (
    event.defaultPrevented ||
    event.isComposing ||
    document.querySelector("dialog[open]") ||
    inVisibleCodeEditor(event.target) ||
    !(event.metaKey || event.ctrlKey) ||
    event.altKey ||
    event.shiftKey ||
    !isFindKey(event)
  )
    return
  const scope = activeFindScope()
  if (!scope) return
  event.preventDefault()
  scope.show()
}

function dismissFind(event: KeyboardEvent) {
  if (
    !isUnmodifiedEscape(event) ||
    document.querySelector("dialog[open]") ||
    inVisibleCodeEditor(event.target) ||
    !activeFindScope()?.dismiss()
  )
    return
  event.preventDefault()
  event.stopPropagation()
}

// The CSS Highlight registry is document-wide. A pane owns its ranges and
// closing it must leave the other visible pane's matches intact.
const paneHighlights = new Map<
  HTMLElement,
  { matches: Range[]; current: Range[] }
>()
function updateHighlights() {
  if (paneHighlights.size === 0) {
    CSS.highlights.delete("conversation-find")
    CSS.highlights.delete("conversation-find-current")
    return
  }
  const matches = new Highlight()
  const current = new Highlight()
  for (const ranges of paneHighlights.values()) {
    for (const range of ranges.matches) matches.add(range)
    for (const range of ranges.current) current.add(range)
  }
  CSS.highlights.set("conversation-find", matches)
  CSS.highlights.set("conversation-find-current", current)
}

export type ConversationFindHistory = Readonly<{
  rolloutId?: string | undefined
  inputCount?: number | undefined
  activeTurnId?: string | undefined
  completionSeq?: number | undefined
  before?: number | undefined
  loading?: boolean | undefined
  onLoadHistoryThrough?:
    | ((itemId: string, signal: AbortSignal) => Promise<boolean>)
    | undefined
  onHistoricalMatch?: ((location: HistoryLocation) => void) | undefined
}>

export function ConversationFind({
  sessionId,
  apiBase,
  scopeId,
  containerRef,
  contentRef,
  onJump,
  entries = emptyEntries,
  history,
  side = false,
  enabled = true,
}: Readonly<{
  sessionId: string
  apiBase: string
  scopeId: string
  containerRef: RefObject<HTMLDivElement | null>
  contentRef: RefObject<HTMLDivElement | null>
  onJump(range: Range | HTMLElement): void
  entries?: readonly ExecutionEntry[] | undefined
  history?: ConversationFindHistory | undefined
  side?: boolean
  enabled?: boolean
}>) {
  const { t } = useTranslation()
  const {
    inputCount,
    rolloutId,
    activeTurnId,
    completionSeq,
    before: historyBefore,
    loading: loadingHistory,
    onLoadHistoryThrough,
    onHistoricalMatch,
  } = history ?? {}
  const observed = history === undefined
  const [storedOpen, setOpen] = useThreadScopeState(scopeId, "find.open", false)
  const open = enabled && storedOpen
  const [query, setQuery] = useThreadScopeState(scopeId, "find.query", "")
  const [active, setActive] = useThreadScopeState(scopeId, "find.active", 0)
  const [revision, setRevision] = useThreadScopeState(
    scopeId,
    "find.revision",
    0,
  )
  const [result, setResult] = useThreadScopeState<FindResult | undefined>(
    scopeId,
    "find.result",
    undefined,
  )
  const [unlocated, setUnlocated] = useThreadScopeState(
    scopeId,
    "find.unlocated",
    false,
  )
  const inputRef = useRef<HTMLInputElement>(null)
  const restoreFocus = useRef<HTMLElement | null>(null)
  const focusRequested = useRef(false)
  const [jumpSeq, setJumpSeq] = useState(0)
  const latestJumpSeq = useRef(0)
  const closedJumpSeq = useRef(0)
  const handledJump = useRef<{ seq: number; kind: "message" | "match" }>({
    seq: 0,
    kind: "match",
  })
  const completedRequest = useRef<string | undefined>(undefined)
  const historyRequest = useRef<string | undefined>(undefined)
  const requestJump = useCallback(() => {
    const next = latestJumpSeq.current + 1
    latestJumpSeq.current = next
    setJumpSeq(next)
  }, [])
  const term = query.trim()
  const observedMatches = useMemo(() => {
    if (!observed || !open || !term) return emptyMatches
    return entries.flatMap((entry): Occurrence[] => {
      if (entry.kind !== "assistant" && entry.kind !== "user_input") return []
      const itemId = entry.kind === "assistant" ? entry.itemId : entry.inputId
      const text = (
        entry.kind === "assistant"
          ? markdownVisibleText(entry.text)
          : entry.text
      )
        .replace(/\s+/gu, " ")
        .trim()
      return literalMatches(text, term).map(({ start, end }) => {
        const left = Math.max(0, start - 48)
        return {
          itemId,
          turnId: entry.kind === "assistant" ? entry.turnId : itemId,
          snippet: text.slice(left, end + 48),
          snippetMatchRange: { start: start - left, end: end - left },
        }
      })
    })
  }, [entries, observed, open, term])
  const requestKey = JSON.stringify([
    open,
    term,
    apiBase,
    sessionId,
    rolloutId,
    inputCount,
    activeTurnId,
    completionSeq,
    revision,
  ])
  const current =
    !observed && result?.term === term && result.rolloutId === rolloutId
      ? result
      : undefined
  const matches = observed ? observedMatches : (current?.data ?? emptyMatches)
  const index = Math.min(active, Math.max(0, matches.length - 1))
  const selected = matches[index]
  const occurrenceIndex =
    selected === undefined
      ? 0
      : matches
          .slice(0, index)
          .filter((match) => match.itemId === selected.itemId).length

  const close = useCallback(() => {
    closedJumpSeq.current = latestJumpSeq.current
    handledJump.current = { seq: latestJumpSeq.current, kind: "match" }
    historyRequest.current = undefined
    setOpen(false)
    const previous = restoreFocus.current
    restoreFocus.current = null
    if (previous && isVisiblePane(previous)) previous.focus()
  }, [setOpen])
  const show = useEffectEvent(() => {
    if (!open)
      restoreFocus.current =
        document.activeElement instanceof HTMLElement &&
        document.activeElement !== document.body &&
        document.activeElement !== document.documentElement
          ? document.activeElement
          : null
    focusRequested.current = true
    setOpen(true)
    inputRef.current?.focus()
    inputRef.current?.select()
  })
  const dismiss = useEffectEvent(() => {
    if (!open) return false
    close()
    return true
  })
  useEffect(() => {
    if (!enabled) return
    const scope = {
      containerRef,
      side,
      show: () => show(),
      dismiss: () => dismiss(),
    }
    if (shortcutScopes.size === 0) attachShortcutListeners()
    shortcutScopes.add(scope)
    if (
      document.activeElement instanceof Element &&
      isVisiblePane(containerRef.current) &&
      containerRef.current.contains(document.activeElement)
    ) {
      activeContainer = containerRef.current
      activeSidePane = side
    }
    return () => {
      shortcutScopes.delete(scope)
      if (shortcutScopes.size === 0) detachShortcutListeners()
    }
  }, [containerRef, enabled, side])
  useLayoutEffect(() => {
    if (!enabled) {
      restoreFocus.current = null
      focusRequested.current = false
      return
    }
    if (open && focusRequested.current) {
      focusRequested.current = false
      inputRef.current?.focus()
      inputRef.current?.select()
    }
  }, [open, enabled])

  // Server search follows the complete persisted conversation, including
  // history outside the viewport. Its logical scope is prompts and final answers.
  // biome-ignore lint/correctness/useExhaustiveDependencies: admissions, turn boundaries and Retry refresh the persisted search projection.
  useEffect(() => {
    if (observed || !open || term === "") return
    if (
      (completedRequest.current === undefined ||
        completedRequest.current === requestKey) &&
      result?.term === term &&
      result.rolloutId === rolloutId &&
      !result.loading
    ) {
      completedRequest.current = requestKey
      return
    }
    let disposed = false
    const scope = { term, ...(rolloutId === undefined ? {} : { rolloutId }) }
    setResult({ ...scope, data: [], loading: true })
    const timer = window.setTimeout(async () => {
      const data: Occurrence[] = []
      let cursor: string | undefined
      try {
        do {
          const page = await getAppRpcClient(apiBase).request(
            "session/searchOccurrences",
            {
              sessionId,
              searchTerm: term,
              limit: 100,
              ...(cursor === undefined ? {} : { cursor }),
            },
          )
          if (disposed) return
          data.push(...page.data)
          cursor = page.nextCursor
          setResult({
            ...scope,
            data: [...data],
            loading: cursor !== undefined,
          })
        } while (cursor !== undefined)
        completedRequest.current = requestKey
      } catch (cause) {
        if (!disposed) {
          completedRequest.current = requestKey
          setResult({
            ...scope,
            data,
            loading: false,
            error:
              cause instanceof Error
                ? cause.message
                : t("Could not search this conversation."),
          })
        }
      }
    }, 160)
    return () => {
      disposed = true
      window.clearTimeout(timer)
    }
  }, [
    open,
    term,
    apiBase,
    sessionId,
    rolloutId,
    inputCount,
    activeTurnId,
    revision,
    completionSeq,
    observed,
  ])

  const selectedItemId = selected?.itemId
  const selectedTurnId = selected?.turnId
  const selectedRolloutId = current?.rolloutId
  useEffect(() => {
    if (
      observed ||
      !open ||
      selectedItemId === undefined ||
      jumpSeq <= closedJumpSeq.current
    ) {
      historyRequest.current = undefined
      return
    }
    if (loadingHistory) return
    const loaded = entries.some((entry) =>
      entry.kind === "user_input" || entry.kind === "agent_input"
        ? entry.inputId === selectedItemId
        : entry.kind === "assistant" &&
          (entry.itemId === selectedItemId ||
            entry.source?.itemId === selectedItemId),
    )
    if (loaded) return
    const key = JSON.stringify([
      jumpSeq,
      sessionId,
      selectedRolloutId,
      selectedItemId,
      historyBefore,
    ])
    if (historyRequest.current === key) return
    historyRequest.current = key
    if (selectedRolloutId && selectedTurnId && onHistoricalMatch) {
      onHistoricalMatch({
        rolloutId: selectedRolloutId,
        turnId: selectedTurnId,
        itemId: selectedItemId,
      })
      return
    }
    if (historyBefore === undefined || !onLoadHistoryThrough) return
    const controller = new AbortController()
    void onLoadHistoryThrough(selectedItemId, controller.signal)
    return () => controller.abort()
  }, [
    open,
    jumpSeq,
    sessionId,
    selectedItemId,
    selectedTurnId,
    selectedRolloutId,
    entries,
    historyBefore,
    loadingHistory,
    onLoadHistoryThrough,
    onHistoricalMatch,
    observed,
  ])

  const searchSettled =
    observed || (current !== undefined && !current.loading)
  useLayoutEffect(() => {
    const content = contentRef.current
    if (!open || term === "" || !content || matches.length === 0) {
      if (open && (term === "" || searchSettled)) {
        closedJumpSeq.current = Math.max(closedJumpSeq.current, jumpSeq)
        handledJump.current = { seq: jumpSeq, kind: "match" }
      }
      setUnlocated(false)
      return
    }
    const supported =
      typeof CSS !== "undefined" &&
      "highlights" in CSS &&
      typeof Highlight !== "undefined"
    let frame: number | undefined
    let activeMessage: HTMLElement | undefined
    const update = () => {
      frame = undefined
      activeMessage?.removeAttribute("data-find-current")
      activeMessage?.removeAttribute("data-find-fallback")
      activeMessage = undefined
      const messages = new Map(
        [
          ...content.querySelectorAll<HTMLElement>(
            '[data-context-kind="message"][data-context-message-id]',
          ),
        ].map((node) => [node.dataset.contextMessageId, node]),
      )
      const rangesForPane: { matches: Range[]; current: Range[] } = {
        matches: [],
        current: [],
      }
      let activeRange: Range | undefined
      const counts = new Map<string, number>()
      for (const match of matches)
        counts.set(match.itemId, (counts.get(match.itemId) ?? 0) + 1)
      for (const [id, count] of counts) {
        const message = messages.get(id)
        if (!message) continue
        const ranges = conversationFindRanges(message, term)
        // Prompts can display literal Markdown while the persisted search
        // indexes its visible text. Avoid selecting a different occurrence
        // from a link URL or hidden syntax; show its logical snippet instead.
        const exact = ranges.length === count
        if (exact && supported)
          for (const range of ranges) rangesForPane.matches.push(range)
        if (id === selected?.itemId) {
          activeMessage = message
          activeRange = exact ? ranges[occurrenceIndex] : undefined
          if (activeRange && supported) rangesForPane.current.push(activeRange)
        }
      }
      if (supported) {
        paneHighlights.set(content, rangesForPane)
        updateHighlights()
      }
      activeMessage?.setAttribute("data-find-current", "")
      activeMessage?.toggleAttribute(
        "data-find-fallback",
        activeRange === undefined || !supported,
      )
      setUnlocated(selected !== undefined && activeRange === undefined)
      const kind = activeRange === undefined ? "message" : "match"
      const target = activeRange ?? activeMessage
      const shouldJump =
        jumpSeq > closedJumpSeq.current &&
        (handledJump.current.seq !== jumpSeq ||
          (handledJump.current.kind === "message" && kind === "match"))
      if (target && shouldJump) {
        // Native details retain their content in the DOM; reveal a matching
        // message before measuring its range.
        let ancestor =
          activeRange?.startContainer.parentElement ?? activeMessage
        while (ancestor && ancestor !== content) {
          if (ancestor instanceof HTMLDetailsElement) ancestor.open = true
          if (
            activeRange &&
            ancestor.clientWidth > 0 &&
            ancestor.scrollWidth > ancestor.clientWidth
          ) {
            const bounds = ancestor.getBoundingClientRect()
            const matchBounds = activeRange.getBoundingClientRect()
            if (
              matchBounds.left < bounds.left ||
              matchBounds.right > bounds.right
            ) {
              ancestor.scrollLeft += matchBounds.left - bounds.left - 24
            }
          }
          ancestor = ancestor.parentElement ?? undefined
        }
        onJump(target)
        handledJump.current = { seq: jumpSeq, kind }
      }
    }
    update()
    const observer = new MutationObserver(() => {
      if (frame === undefined) frame = requestAnimationFrame(update)
    })
    observer.observe(content, {
      childList: true,
      subtree: true,
      characterData: true,
    })
    return () => {
      observer.disconnect()
      if (frame !== undefined) cancelAnimationFrame(frame)
      activeMessage?.removeAttribute("data-find-current")
      activeMessage?.removeAttribute("data-find-fallback")
      if (supported && paneHighlights.delete(content)) updateHighlights()
    }
  }, [
    open,
    term,
    matches,
    selected,
    occurrenceIndex,
    jumpSeq,
    searchSettled,
    contentRef,
    onJump,
    setUnlocated,
  ])

  if (!open) return null
  const navigate = (direction: number) => {
    if (matches.length === 0) return
    setActive((index + direction + matches.length) % matches.length)
    requestJump()
  }
  return (
    // biome-ignore lint/a11y/useSemanticElements: A search form owns native submission so Enter cannot navigate the page.
    <form
      className="conversation-find"
      role="search"
      aria-label={t("Find in conversation")}
      onSubmit={(event) => event.preventDefault()}
    >
      <div className="conversation-find-row">
        <Search size={15} aria-hidden="true" />
        <input
          ref={inputRef}
          type="search"
          aria-label={t("Find in conversation")}
          placeholder={t("Find in conversation")}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value)
            setActive(0)
            requestJump()
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.key !== "Enter") return
            event.preventDefault()
            navigate(event.shiftKey ? -1 : 1)
          }}
        />
        <span
          className="conversation-find-count"
          role="status"
          aria-live="polite"
        >
          {term === ""
            ? ""
            : current?.error
              ? t("Search failed")
              : matches.length > 0
                ? `${index + 1} of ${matches.length}${current?.loading ? "+" : ""}`
                : !observed && (current?.loading || current === undefined)
                  ? t("Searching…")
                  : t("No results")}
        </span>
        <button
          type="button"
          aria-label={t("Previous match")}
          title={t("Previous match (Shift+Enter)")}
          disabled={matches.length === 0}
          onClick={() => navigate(-1)}
        >
          <ChevronUp size={15} />
        </button>
        <button
          type="button"
          aria-label={t("Next match")}
          title={t("Next match (Enter)")}
          disabled={matches.length === 0}
          onClick={() => navigate(1)}
        >
          <ChevronDown size={15} />
        </button>
        <button
          type="button"
          aria-label={t("Close find")}
          title={t("Close (Escape)")}
          onClick={close}
        >
          <X size={15} />
        </button>
      </div>
      {current?.error ? (
        <div className="conversation-find-message" role="alert">
          <span>{current.error}</span>
          <button
            type="button"
            onClick={() => {
              setRevision((value) => value + 1)
              requestJump()
            }}
          >
            {t("Retry")}
          </button>
        </div>
      ) : unlocated && selected ? (
        <p className="conversation-find-message">
          {selected.snippet.slice(0, selected.snippetMatchRange.start)}
          <mark>
            {selected.snippet.slice(
              selected.snippetMatchRange.start,
              selected.snippetMatchRange.end,
            )}
          </mark>
          {selected.snippet.slice(selected.snippetMatchRange.end)}
        </p>
      ) : null}
    </form>
  )
}
