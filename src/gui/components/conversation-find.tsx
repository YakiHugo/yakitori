import { ChevronDown, ChevronUp, Search, X } from "lucide-react"
import {
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
} from "react"
import type { ApiSearchSessionOccurrencesResponse } from "../../protocol/application.ts"
import type { ExecutionEntry } from "../../protocol/execution-view.ts"
import { literalMatches } from "../../shared/literal-matches.ts"
import { markdownVisibleText } from "../../shared/markdown-visible-text.ts"
import { executionEntries } from "../execution-view.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { isUnmodifiedEscape } from "../lib/escape-key.ts"
import { getAppRpcClient } from "../lib/rpc-client.ts"
import { useSessionStore } from "../store/renderer-stores.ts"
import { useThreadScopeState } from "../store/thread-scope-store.ts"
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

export function ConversationFind({
  sessionId,
  contentRef,
  onJump,
  observedEntries,
}: Readonly<{
  sessionId: string
  contentRef: RefObject<HTMLDivElement | null>
  onJump(range: Range | HTMLElement): void
  observedEntries?: readonly ExecutionEntry[] | undefined
}>) {
  const { t } = useTranslation()
  const apiBase = useSessionStore((state) => state.apiBase)
  const inputCount = useSessionStore(
    (state) => state.selectedSession?.counts.inputs,
  )
  const rolloutId = useSessionStore((state) => state.selectedSession?.rolloutId)
  const title = useSessionStore((state) => state.selectedSession?.title)
  const entries = useSessionStore((state) => executionEntries(state.execution))
  const activeTurnId = useSessionStore((state) => state.execution.activeTurnId)
  const historyBefore = useSessionStore((state) => state.historyBefore)
  const loadingHistory = useSessionStore((state) =>
    state.inFlightActions.has(`history:${sessionId}`),
  )
  const loadHistoryThrough = useSessionStore(
    (state) => state.loadHistoryThrough,
  )
  const scopeId = `${apiBase}:${sessionId}`
  const [open, setOpen] = useThreadScopeState(scopeId, "find.open", false)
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
  const lastJump = useRef<string | undefined>(undefined)
  const completedRequest = useRef<string | undefined>(undefined)
  const historyRequest = useRef<string | undefined>(undefined)
  const term = query.trim()
  const observedMatches = useMemo(() => {
    if (!observedEntries || !open || !term) return emptyMatches
    return observedEntries.flatMap((entry): Occurrence[] => {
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
  }, [observedEntries, open, term])
  const requestKey = JSON.stringify([
    open,
    term,
    apiBase,
    sessionId,
    rolloutId,
    inputCount,
    activeTurnId,
    revision,
  ])
  const observed = observedEntries !== undefined
  const current = !observed && result?.term === term ? result : undefined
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
    setOpen(false)
    if (restoreFocus.current?.isConnected) restoreFocus.current.focus()
  }, [setOpen])
  useEffect(() => {
    const show = () => {
      if (!open)
        restoreFocus.current =
          document.activeElement instanceof HTMLElement
            ? document.activeElement
            : null
      setOpen(true)
      inputRef.current?.focus()
      inputRef.current?.select()
    }
    const keydown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        (event.target instanceof Element && event.target.closest(".cm-editor"))
      )
        return
      if (
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === "f"
      ) {
        event.preventDefault()
        show()
      }
    }
    const dismissEscape = (event: KeyboardEvent) => {
      if (
        !open ||
        !isUnmodifiedEscape(event) ||
        document.querySelector("dialog[open]") ||
        (event.target instanceof Element && event.target.closest(".cm-editor"))
      )
        return
      event.preventDefault()
      event.stopPropagation()
      close()
    }
    window.addEventListener("keydown", keydown)
    document.addEventListener("keydown", dismissEscape)
    return () => {
      window.removeEventListener("keydown", keydown)
      document.removeEventListener("keydown", dismissEscape)
    }
  }, [open, close, setOpen])
  useLayoutEffect(() => {
    if (open) {
      inputRef.current?.focus()
      inputRef.current?.select()
    }
  }, [open])

  // Server search follows the complete persisted conversation, including
  // history outside the viewport. Its logical scope is prompts and final answers.
  // biome-ignore lint/correctness/useExhaustiveDependencies: admissions, turn boundaries and Retry refresh the persisted search projection.
  useEffect(() => {
    if (observed || !open || term === "") return
    if (completedRequest.current === requestKey) return
    if (
      completedRequest.current === undefined &&
      result?.term === term &&
      !result.loading
    ) {
      completedRequest.current = requestKey
      return
    }
    completedRequest.current = requestKey
    let disposed = false
    setResult({ term, data: [], loading: true })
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
            term,
            ...(rolloutId === undefined ? {} : { rolloutId }),
            data: [...data],
            loading: cursor !== undefined,
          })
        } while (cursor !== undefined)
      } catch (cause) {
        if (!disposed)
          setResult({
            term,
            data,
            loading: false,
            error:
              cause instanceof Error
                ? cause.message
                : t("Could not search this conversation."),
          })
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
    observed,
  ])

  const selectedItemId = selected?.itemId
  const selectedTurnId = selected?.turnId
  const selectedRolloutId = current?.rolloutId
  useEffect(() => {
    if (observed || !open || selectedItemId === undefined) {
      historyRequest.current = undefined
      return
    }
    if (historyBefore === undefined || loadingHistory) return
    const key = JSON.stringify([sessionId, selectedItemId, historyBefore])
    if (historyRequest.current === key) return
    historyRequest.current = key
    if (selectedRolloutId && selectedTurnId) {
      const loaded = entries.some((entry) =>
        entry.kind === "user_input" || entry.kind === "agent_input"
          ? entry.inputId === selectedItemId
          : entry.kind === "assistant" &&
            (entry.itemId === selectedItemId ||
              entry.source?.itemId === selectedItemId),
      )
      if (!loaded)
        useSessionStore.setState({
          historyMatch: {
            sessionId,
            ...(title === undefined ? {} : { title }),
            location: {
              rolloutId: selectedRolloutId,
              turnId: selectedTurnId,
              itemId: selectedItemId,
            },
          },
        })
      return
    }
    const controller = new AbortController()
    void loadHistoryThrough(selectedItemId, controller.signal)
    return () => controller.abort()
  }, [
    open,
    sessionId,
    selectedItemId,
    selectedTurnId,
    selectedRolloutId,
    title,
    entries,
    historyBefore,
    loadingHistory,
    loadHistoryThrough,
    observed,
  ])

  useLayoutEffect(() => {
    const content = contentRef.current
    if (!open || term === "" || !content || matches.length === 0) {
      lastJump.current = undefined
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
      const highlight = supported ? new Highlight() : undefined
      const activeHighlight = supported ? new Highlight() : undefined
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
        if (exact) for (const range of ranges) highlight?.add(range)
        if (id === selected?.itemId) {
          activeMessage = message
          activeRange = exact ? ranges[occurrenceIndex] : undefined
          if (activeRange) activeHighlight?.add(activeRange)
        }
      }
      if (highlight && activeHighlight) {
        CSS.highlights.set("conversation-find", highlight)
        CSS.highlights.set("conversation-find-current", activeHighlight)
      }
      activeMessage?.setAttribute("data-find-current", "")
      activeMessage?.toggleAttribute(
        "data-find-fallback",
        activeRange === undefined || !supported,
      )
      setUnlocated(selected !== undefined && activeRange === undefined)
      const jumpKey = `${term}:${selected?.itemId}:${occurrenceIndex}:${activeRange === undefined ? "message" : "match"}`
      const target = activeRange ?? activeMessage
      if (target && lastJump.current !== jumpKey) {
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
        lastJump.current = jumpKey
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
      if (supported) {
        CSS.highlights.delete("conversation-find")
        CSS.highlights.delete("conversation-find-current")
      }
    }
  }, [
    open,
    term,
    matches,
    selected,
    occurrenceIndex,
    contentRef,
    onJump,
    setUnlocated,
  ])

  if (!open) return null
  const navigate = (direction: number) => {
    if (matches.length > 0)
      setActive((index + direction + matches.length) % matches.length)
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
            onClick={() => setRevision((value) => value + 1)}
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
