import type { Translate } from "../i18n/messages.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import {
  ArrowUpRight,
  ChevronUp,
  MessageSquareQuote,
  Pencil,
  Trash2,
} from "lucide-react"
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react"
import { createPortal } from "react-dom"
import type { ContextExcerpt } from "../../protocol/input-context.ts"
import { ExcerptCommentEditor } from "./excerpt-comment-editor.tsx"
import { isUnmodifiedEscape } from "../lib/escape-key.ts"
import {
  type ExcerptEditRequest,
  type ExcerptTone,
  editExcerptEvent,
  findContextSource,
  resolveExcerptRange,
  scrollToContextSource,
  setExcerptPreview,
  visibleExcerptRectangles,
} from "./excerpt-source.tsx"

function formatExcerptBlock(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .trim()
    .replace(/\n{3,}/g, "\n\n")
}

function formatExcerptPreview(text: string): string {
  return text.trim().replace(/\s+/g, " ")
}

function displaySourceLabel(label: string, t: Translate): string {
  switch (label) {
    case "Assistant message":
      return t("Assistant message")
    case "Child agent answer":
      return t("Child agent answer")
    case "User message":
      return t("User message")
    case "Agent message":
      return t("Agent message")
    case "Agent task":
      return t("Agent task")
    case "Question":
      return t("Question")
    default:
      return label
  }
}

export function ContextExcerpts({
  excerpts,
  ownerId,
  tone = "main",
  onRemove,
  onChange,
}: Readonly<{
  excerpts: readonly ContextExcerpt[]
  ownerId?: string | undefined
  tone?: ExcerptTone | undefined
  onRemove?(id: string): void
  onChange?(excerpt: ContextExcerpt): void
}>) {
  const { t } = useTranslation()
  const [summary, setSummary] = useState<{ pinned: boolean }>()
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  )
  const [editing, setEditing] = useState<{
    id: string
    originalComment: string | undefined
    creating?: boolean
  }>()
  const [hoveredId, setHoveredId] = useState<string>()
  const [position, setPosition] = useState({ top: 0, left: 0 })
  const previewToken = useRef(Symbol("excerpt-preview"))
  const container = useRef<HTMLDivElement>(null)
  const editable = onChange !== undefined
  const trigger = useRef<HTMLButtonElement>(null)
  const popover = useRef<HTMLDivElement>(null)
  const cancelDictation = useRef<(() => void) | null>(null)
  const hoverTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const current = useRef({ excerpts, ownerId })
  current.current = { excerpts, ownerId }
  const active = excerpts.find((excerpt) => excerpt.id === editing?.id)
  const open = Boolean(excerpts.length && (summary || active))
  const focusComposer = () =>
    container.current
      ?.closest("[data-composer-surface]")
      ?.querySelector<HTMLElement>('[role="textbox"][contenteditable="true"]')
      ?.focus({ preventScroll: true })
  const edit = useCallback((excerpt: ContextExcerpt, creating = false) => {
    setSummary(undefined)
    setEditing({ id: excerpt.id, originalComment: excerpt.comment, creating })
  }, [])
  const cancel = () => {
    if (active && editing) {
      if (editing.creating) onRemove?.(active.id)
      else if (onChange && active.comment !== editing.originalComment) {
        const { comment: _comment, ...excerpt } = active
        onChange(
          editing.originalComment === undefined
            ? excerpt
            : { ...excerpt, comment: editing.originalComment },
        )
      }
      focusComposer()
    } else if (summary?.pinned) trigger.current?.focus({ preventScroll: true })
    setEditing(undefined)
    setSummary(undefined)
  }
  const save = () => {
    if (!active || !onChange) return
    const { comment: _comment, ...excerpt } = active
    const comment = active.comment?.trim() || undefined
    if (comment !== active.comment)
      onChange(comment === undefined ? excerpt : { ...excerpt, comment })
    focusComposer()
    setEditing(undefined)
  }
  useEffect(() => {
    if (!ownerId) return
    const receive = (event: Event) => {
      const request = (event as CustomEvent<ExcerptEditRequest>).detail
      if (request.ownerId !== current.current.ownerId) return
      const excerpt = current.current.excerpts.find(
        (item) => item.id === request.excerptId,
      )
      if (!excerpt) return
      if (editable) edit(excerpt, request.creating === true)
      else {
        trigger.current?.scrollIntoView({ block: "center", behavior: "smooth" })
        setSummary({ pinned: true })
      }
    }
    window.addEventListener(editExcerptEvent, receive)
    return () => window.removeEventListener(editExcerptEvent, receive)
  }, [ownerId, edit, editable])
  useEffect(() => () => clearTimeout(hoverTimer.current), [])
  useEffect(() => {
    if (editing && !active) setEditing(undefined)
    if (!excerpts.length) setSummary(undefined)
  }, [editing, active, excerpts.length])
  useEffect(() => {
    if (!open) setExpandedIds((prev) => (prev.size ? new Set() : prev))
  }, [open])
  const previewExcerptId = active?.id ?? (open ? hoveredId : undefined)
  useEffect(() => {
    setExcerptPreview(
      previewToken.current,
      ownerId && previewExcerptId
        ? { ownerId, excerptId: previewExcerptId }
        : undefined,
    )
  }, [ownerId, previewExcerptId])
  useEffect(
    () => () => setExcerptPreview(previewToken.current, undefined),
    [],
  )
  useLayoutEffect(() => {
    if (!open) return
    const place = () => {
      if (!trigger.current || !popover.current) return
      // The editor is portaled to the window, even when its tab is hidden.
      if (!trigger.current.checkVisibility()) {
        cancelDictation.current?.()
        setEditing(undefined)
        setSummary(undefined)
        return
      }
      const source = active && findContextSource(active.source)
      const range = source && active && resolveExcerptRange(source, active)
      const rectangles =
        source && range ? visibleExcerptRectangles(range, source) : []
      const rect = rectangles.length
        ? {
            top: Math.min(...rectangles.map((item) => item.top)),
            bottom: Math.max(
              ...rectangles.map((item) => item.top + item.height),
            ),
            left: Math.min(...rectangles.map((item) => item.left)),
            right: Math.max(
              ...rectangles.map((item) => item.left + item.width),
            ),
          }
        : trigger.current.getBoundingClientRect()
      const { width, height } = popover.current.getBoundingClientRect()
      const composer = container.current
        ?.closest("[data-composer-surface]")
        ?.getBoundingClientRect()
      const bottom =
        rectangles.length && composer && rect.bottom <= composer.top
          ? composer.top - 8
          : window.innerHeight - 8
      // Leave the numbered source marker visible above the highlighted passage.
      const gapAbove = rectangles.length ? 32 : 8
      setPosition({
        top: Math.max(
          8,
          Math.min(
            bottom - height,
            rect.top >= height + gapAbove + 8
              ? rect.top - height - gapAbove
              : rect.bottom + 8,
          ),
        ),
        left: Math.max(
          8,
          Math.min(
            window.innerWidth - width - 8,
            rectangles.length
              ? (rect.left + rect.right - width) / 2
              : rect.left,
          ),
        ),
      })
    }
    place()
    const observer = new ResizeObserver(place)
    if (popover.current) observer.observe(popover.current)
    if (trigger.current) observer.observe(trigger.current)
    window.addEventListener("resize", place)
    document.addEventListener("scroll", place, { capture: true, passive: true })
    return () => {
      observer.disconnect()
      window.removeEventListener("resize", place)
      document.removeEventListener("scroll", place, true)
    }
  }, [open, active])
  useEffect(() => {
    if (!active && summary?.pinned)
      popover.current?.focus({ preventScroll: true })
  }, [active, summary?.pinned])
  useEffect(() => {
    if (!open) return
    const outside = (event: PointerEvent) => {
      if (
        event.target instanceof Node &&
        !container.current?.contains(event.target) &&
        !popover.current?.contains(event.target)
      ) {
        cancelDictation.current?.()
        setEditing(undefined)
        setSummary(undefined)
      }
    }
    const keydown = (event: KeyboardEvent) => {
      if (!isUnmodifiedEscape(event)) return
      event.preventDefault()
      event.stopPropagation()
      cancel()
    }
    document.addEventListener("pointerdown", outside, true)
    document.addEventListener("keydown", keydown)
    return () => {
      document.removeEventListener("pointerdown", outside, true)
      document.removeEventListener("keydown", keydown)
    }
  })
  if (!excerpts.length) return null
  const leavePreview = () => {
    clearTimeout(hoverTimer.current)
    hoverTimer.current = setTimeout(
      () => setSummary((value) => (value?.pinned ? value : undefined)),
      150,
    )
  }
  const toggleExpanded = (id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }
  const label =
    excerpts.length === 1
      ? t("1 annotation")
      : t("{0} annotations", excerpts.length)
  return (
    <div
      data-excerpt-ui=""
      data-excerpt-tone={tone}
      ref={container}
      className={`context-excerpts${onRemove ? "" : " context-excerpts-readonly"}`}
    >
      <button
        type="button"
        ref={trigger}
        className="context-excerpt-pill"
        aria-label={label}
        aria-haspopup="dialog"
        aria-expanded={Boolean(summary && open)}
        onMouseEnter={() => {
          clearTimeout(hoverTimer.current)
          if (!editing) setSummary((value) => value ?? { pinned: false })
        }}
        onMouseLeave={leavePreview}
        onClick={() => {
          cancelDictation.current?.()
          setEditing(undefined)
          setSummary((value) => (value?.pinned ? undefined : { pinned: true }))
        }}
      >
        <MessageSquareQuote size={14} />
        {label}
      </button>
      {open
        ? createPortal(
            <div
              data-excerpt-ui=""
              data-excerpt-tone={tone}
              ref={popover}
              className={`context-excerpt-popover ${active ? "context-excerpt-editor" : "context-excerpt-summary"}`}
              role="dialog"
              tabIndex={-1}
              aria-label={active ? t("Excerpt comment") : t("Annotations")}
              style={position}
              onFocusCapture={() => {
                clearTimeout(hoverTimer.current)
                if (!active)
                  setSummary((value) =>
                    value?.pinned ? value : { pinned: true },
                  )
              }}
              onMouseEnter={() => clearTimeout(hoverTimer.current)}
              onMouseLeave={leavePreview}
            >
              {active ? (
                <ExcerptCommentEditor
                  key={active.id}
                  cancelDictationRef={cancelDictation}
                  value={active.comment ?? ""}
                  creating={editing?.creating === true}
                  number={excerpts.indexOf(active) + 1}
                  onChange={(value) => {
                    // Keep edits in the owner before a pending send ACK consumes its snapshot.
                    const { comment: _comment, ...excerpt } = active
                    onChange?.(value ? { ...excerpt, comment: value } : excerpt)
                  }}
                  onSave={save}
                  onRemove={
                    onRemove &&
                    (() => {
                      onRemove(active.id)
                      setEditing(undefined)
                      focusComposer()
                    })
                  }
                />
              ) : (
                <ol className="context-excerpt-list">
                  {excerpts.map((excerpt, index) => {
                    const source = findContextSource(excerpt.source)
                    const located =
                      source && resolveExcerptRange(source, excerpt)
                    const sourceLabel = displaySourceLabel(
                      excerpt.source.label,
                      t,
                    )
                    const sourceTitle =
                      excerpt.source.kind === "file"
                        ? excerpt.source.path
                        : excerpt.source.kind === "browser"
                          ? excerpt.source.url
                          : sourceLabel
                    const hasComment = Boolean(excerpt.comment)
                    const expanded = expandedIds.has(excerpt.id)
                    const quoteBlock = formatExcerptBlock(excerpt.text)
                    const quotePreview = formatExcerptPreview(excerpt.text)
                    return (
                      <li
                        key={excerpt.id}
                        className="context-excerpt-card"
                        onMouseEnter={() => setHoveredId(excerpt.id)}
                        onMouseLeave={() =>
                          setHoveredId((current) =>
                            current === excerpt.id ? undefined : current,
                          )
                        }
                      >
                        <div className="context-excerpt-heading">
                          <span className="context-excerpt-number">
                            {index + 1}
                          </span>
                          {hasComment ? (
                            <button
                              type="button"
                              className="context-excerpt-whisper"
                              aria-expanded={expanded}
                              title={
                                expanded
                                  ? t("Collapse excerpt")
                                  : `${sourceTitle} · ${t("Expand excerpt")}`
                              }
                              onClick={() => toggleExpanded(excerpt.id)}
                            >
                              {expanded ? (
                                <>
                                  <span className="context-excerpt-whisper-source">
                                    {sourceLabel}
                                  </span>
                                  <ChevronUp
                                    size={12}
                                    className="context-excerpt-whisper-chevron"
                                  />
                                </>
                              ) : (
                                <>
                                  <span
                                    className="context-excerpt-whisper-bar"
                                    aria-hidden="true"
                                  />
                                  <span className="context-excerpt-whisper-text">
                                    {quotePreview}
                                  </span>
                                </>
                              )}
                            </button>
                          ) : (
                            <span
                              className="context-excerpt-source-label"
                              title={sourceTitle}
                            >
                              {sourceLabel}
                            </span>
                          )}
                          <div className="context-excerpt-actions">
                            <button
                              type="button"
                              className="context-excerpt-icon context-excerpt-source"
                              aria-label={t(
                                "Go to source for excerpt {0}",
                                index + 1,
                              )}
                              title={sourceTitle}
                              onClick={() => {
                                scrollToContextSource(
                                  excerpt.source,
                                  {
                                    block: "center",
                                    behavior: "smooth",
                                  },
                                  ownerId === undefined
                                    ? undefined
                                    : {
                                        excerpt,
                                        ownerId,
                                        number: index + 1,
                                        conversation: t("Annotations"),
                                      },
                                )
                                setSummary(undefined)
                              }}
                            >
                              <ArrowUpRight size={13} />
                            </button>
                            {onChange ? (
                              <button
                                type="button"
                                className="context-excerpt-icon"
                                aria-label={t(
                                  "Edit excerpt {0}: {1}",
                                  index + 1,
                                  sourceLabel,
                                )}
                                title={t("Edit comment")}
                                onClick={() => edit(excerpt)}
                              >
                                <Pencil size={12} />
                              </button>
                            ) : null}
                            {onRemove ? (
                              <button
                                type="button"
                                className="context-excerpt-icon"
                                aria-label={t("Remove excerpt {0}", index + 1)}
                                title={t("Remove annotation")}
                                onClick={() => {
                                  onRemove(excerpt.id)
                                  if (excerpts.length === 1) {
                                    setSummary(undefined)
                                    focusComposer()
                                  } else
                                    popover.current?.focus({
                                      preventScroll: true,
                                    })
                                }}
                              >
                                <Trash2 size={12} />
                              </button>
                            ) : null}
                          </div>
                        </div>
                        {!hasComment || expanded ? (
                          <blockquote className="context-excerpt-quote">
                            {quoteBlock}
                          </blockquote>
                        ) : null}
                        {excerpt.comment ? (
                          <p className="context-excerpt-comment">
                            {excerpt.comment}
                          </p>
                        ) : null}
                        {excerpt.anchor && !located ? (
                          <p className="context-excerpt-notice">
                            {t(
                              "The original passage cannot be located precisely. Your excerpt is preserved.",
                            )}
                          </p>
                        ) : null}
                      </li>
                    )
                  })}
                </ol>
              )}
            </div>,
            document.body,
          )
        : null}
    </div>
  )
}
