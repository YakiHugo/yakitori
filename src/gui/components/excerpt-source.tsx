import { useEffect, useState, useSyncExternalStore } from "react"
import { createPortal } from "react-dom"
import type {
  ContextExcerpt,
  ContextSource,
} from "../../protocol/input-context.ts"
import { useTranslation } from "../i18n/use-translation.ts"

export const editExcerptEvent = "yakitori:edit-excerpt"
const mainHighlightName = "yakitori-excerpts"
const sideHighlightName = "yakitori-excerpts-side"
export type ExcerptTone = "main" | "side"
export const revealContextSourceEvent = "yakitori:reveal-context-source"

type ExcerptPreviewTarget = Readonly<{
  ownerId: string
  excerptId: string
}>

const previewTargets = new Map<symbol, ExcerptPreviewTarget>()
const previewListeners = new Set<() => void>()
let previewSnapshot: readonly ExcerptPreviewTarget[] = []

export function setExcerptPreview(
  token: symbol,
  target: ExcerptPreviewTarget | undefined,
) {
  const previous = previewTargets.get(token)
  if (
    previous?.ownerId === target?.ownerId &&
    previous?.excerptId === target?.excerptId
  )
    return
  if (target) previewTargets.set(token, target)
  else previewTargets.delete(token)
  previewSnapshot = Array.from(previewTargets.values())
  for (const listener of previewListeners) listener()
}

function subscribeExcerptPreviews(listener: () => void) {
  previewListeners.add(listener)
  return () => {
    previewListeners.delete(listener)
  }
}

function getExcerptPreviews() {
  return previewSnapshot
}

function matchesExcerptPreview(
  previews: readonly ExcerptPreviewTarget[],
  ownerId: string,
  excerptId: string,
) {
  return previews.some(
    (target) => target.ownerId === ownerId && target.excerptId === excerptId,
  )
}
export type ContextSourceNavigation = Readonly<{
  source: ContextSource
  options: ScrollIntoViewOptions
  backlink?: ExcerptHighlight | undefined
}>
export type ExcerptEditRequest = Readonly<{
  ownerId: string
  excerptId: string
  creating?: boolean
}>

export function requestExcerptEdit(request: ExcerptEditRequest) {
  window.dispatchEvent(new CustomEvent(editExcerptEvent, { detail: request }))
}

export function findContextSource(
  source: ContextSource,
  includeHidden = false,
): HTMLElement | undefined {
  return Array.from(
    document.querySelectorAll<HTMLElement>("[data-context-kind]"),
  ).find((element) => {
    if (
      (!includeHidden && element.closest("[hidden]")) ||
      element.dataset.contextKind !== source.kind
    )
      return false
    if (source.kind === "message")
      return (
        element.dataset.contextSessionId === source.sessionId &&
        element.dataset.contextMessageId === source.messageId
      )
    if (source.kind === "file")
      return (
        element.dataset.contextPath === source.path &&
        element.dataset.contextSessionId === source.sessionId
      )
    return element.dataset.contextUrl === source.url
  })
}

export function scrollToContextSource(
  source: ContextSource,
  options: ScrollIntoViewOptions,
  backlink?: ExcerptHighlight,
) {
  const element = findContextSource(source)
  if (element) element.scrollIntoView(options)
  else
    window.dispatchEvent(
      new CustomEvent<ContextSourceNavigation>(revealContextSourceEvent, {
        detail: { source, options, backlink },
      }),
    )
}

export function selectionOffsets(source: HTMLElement, range: Range) {
  const before = document.createRange()
  before.selectNodeContents(source)
  before.setEnd(range.startContainer, range.startOffset)
  const startOffset = before.toString().length
  return { startOffset, endOffset: startOffset + range.toString().length }
}

/** Text offsets survive markdown rerenders; changed text must never paint a different quote. */
export function resolveExcerptRange(
  source: HTMLElement,
  excerpt: ContextExcerpt,
): Range | undefined {
  if (!excerpt.anchor) return undefined
  const { startOffset, endOffset } = excerpt.anchor
  if (source.textContent?.slice(startOffset, endOffset) !== excerpt.text)
    return undefined
  const walker = document.createTreeWalker(source, NodeFilter.SHOW_TEXT)
  const range = document.createRange()
  let offset = 0
  let started = false
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const length = node.textContent?.length ?? 0
    if (!started && startOffset < offset + length) {
      range.setStart(node, startOffset - offset)
      started = true
    }
    if (started && endOffset <= offset + length) {
      range.setEnd(node, endOffset - offset)
      return range
    }
    offset += length
  }
  return undefined
}

type Rect = { top: number; left: number; width: number; height: number }
export function visibleExcerptRectangles(
  range: Range,
  source: HTMLElement,
): Rect[] {
  let bounds = {
    top: 0,
    left: 0,
    right: window.innerWidth,
    bottom: window.innerHeight,
  }
  for (
    let parent = source.parentElement;
    parent;
    parent = parent.parentElement
  ) {
    const style = getComputedStyle(parent)
    if (
      /(auto|scroll|hidden|clip)/.test(`${style.overflowX} ${style.overflowY}`)
    ) {
      const rect = parent.getBoundingClientRect()
      bounds = {
        top: Math.max(bounds.top, rect.top),
        left: Math.max(bounds.left, rect.left),
        right: Math.min(bounds.right, rect.right),
        bottom: Math.min(bounds.bottom, rect.bottom),
      }
    }
  }
  return Array.from(range.getClientRects()).flatMap((rect) => {
    const top = Math.max(bounds.top, rect.top)
    const left = Math.max(bounds.left, rect.left)
    const right = Math.min(bounds.right, rect.right)
    const bottom = Math.min(bounds.bottom, rect.bottom)
    return right > left && bottom > top
      ? [{ top, left, width: right - left, height: bottom - top }]
      : []
  })
}

export type ExcerptHighlight = Readonly<{
  excerpt: ContextExcerpt
  ownerId: string
  number: number
  conversation: string
  tone?: ExcerptTone | undefined
  onActivate?: () => void
}>

export function messageExcerptOwner(sessionId: string, messageId: string) {
  return `message:${JSON.stringify([sessionId, messageId])}`
}

export function ExcerptSourceLayer({
  items,
}: Readonly<{ items: readonly ExcerptHighlight[] }>) {
  const { t } = useTranslation()
  const [located, setLocated] = useState<
    (ExcerptHighlight & { key: string; range: Range; rectangles: Rect[] })[]
  >([])
  const [hoveredKey, setHoveredKey] = useState<string>()
  const previews = useSyncExternalStore(
    subscribeExcerptPreviews,
    getExcerptPreviews,
    getExcerptPreviews,
  )
  const supportsHighlight =
    typeof Highlight !== "undefined" &&
    typeof CSS !== "undefined" &&
    !!CSS.highlights
  useEffect(() => {
    if (!items.length) {
      setLocated([])
      setHoveredKey(undefined)
      return
    }
    let frame = 0
    const observedSources = new Set<HTMLElement>()
    const measure = () => {
      const sources = new Set<HTMLElement>()
      const next = items.flatMap((item) => {
        const { excerpt } = item
        const source = findContextSource(excerpt.source)
        if (source) sources.add(source)
        const range = source && resolveExcerptRange(source, excerpt)
        if (!source || !range) return []
        return [
          {
            ...item,
            key: `${item.ownerId}:${excerpt.id}`,
            range,
            rectangles: visibleExcerptRectangles(range, source),
          },
        ]
      })
      for (const source of observedSources) {
        if (!sources.has(source)) {
          resizeObserver.unobserve(source)
          observedSources.delete(source)
        }
      }
      for (const source of sources) {
        if (!observedSources.has(source)) {
          resizeObserver.observe(source)
          observedSources.add(source)
        }
      }
      setLocated(next)
    }
    const schedule = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(measure)
    }
    const observer = new MutationObserver((records) => {
      if (
        records.some((record) => {
          const element =
            record.target instanceof Element
              ? record.target
              : record.target.parentElement
          return !element?.closest("[data-excerpt-ui]")
        })
      )
        schedule()
    })
    observer.observe(document.body, {
      childList: true,
      characterData: true,
      attributes: true,
      subtree: true,
    })
    const resizeObserver = new ResizeObserver(schedule)
    window.addEventListener("resize", schedule)
    document.addEventListener("scroll", schedule, {
      capture: true,
      passive: true,
    })
    measure()
    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
      resizeObserver.disconnect()
      window.removeEventListener("resize", schedule)
      document.removeEventListener("scroll", schedule, true)
    }
  }, [items])
  useEffect(() => {
    if (hoveredKey && !located.some((item) => item.key === hoveredKey))
      setHoveredKey(undefined)
  }, [hoveredKey, located])
  useEffect(() => {
    if (!supportsHighlight) return
    const mainRanges: Range[] = []
    const sideRanges: Range[] = []
    for (const item of located) {
      if (
        item.key !== hoveredKey &&
        !matchesExcerptPreview(previews, item.ownerId, item.excerpt.id)
      )
        continue
      ;(item.tone === "side" ? sideRanges : mainRanges).push(item.range)
    }
    if (mainRanges.length)
      CSS.highlights.set(mainHighlightName, new Highlight(...mainRanges))
    else CSS.highlights.delete(mainHighlightName)
    if (sideRanges.length)
      CSS.highlights.set(sideHighlightName, new Highlight(...sideRanges))
    else CSS.highlights.delete(sideHighlightName)
    return () => {
      if (typeof CSS !== "undefined" && CSS.highlights) {
        CSS.highlights.delete(mainHighlightName)
        CSS.highlights.delete(sideHighlightName)
      }
    }
  }, [located, hoveredKey, previews, supportsHighlight])

  const activeLocated = located.filter(
    (item) =>
      item.key === hoveredKey ||
      matchesExcerptPreview(previews, item.ownerId, item.excerpt.id),
  )

  // References to the same passage share a row so every numbered marker remains reachable.
  const markerGroups = new Map<
    string,
    { top: number; left: number; items: (ExcerptHighlight & { key: string })[] }
  >()
  for (const item of located) {
    if (!item.rectangles.length) continue
    const top = Math.max(
      0,
      Math.min(...item.rectangles.map((rect) => rect.top)) - 25,
    )
    const left =
      Math.max(...item.rectangles.map((rect) => rect.left + rect.width)) - 12.5
    const key = `${top}:${left}`
    const group = markerGroups.get(key)
    if (group) group.items.push(item)
    else markerGroups.set(key, { top, left, items: [item] })
  }
  return createPortal(
    <div data-excerpt-ui="" className="excerpt-source-layer">
      {!supportsHighlight
        ? activeLocated.flatMap(({ excerpt, ownerId, tone, rectangles }) =>
            rectangles.map((rect) => (
              <span
                key={`${ownerId}:${excerpt.id}:${rect.top}:${rect.left}:${rect.width}:${rect.height}`}
                className="excerpt-highlight"
                data-excerpt-tone={tone ?? "main"}
                style={rect}
              />
            )),
          )
        : null}
      {Array.from(markerGroups, ([key, { top, left, items }]) => (
        <div
          key={key}
          className="excerpt-markers"
          style={{
            top,
            left: Math.max(
              8,
              Math.min(
                window.innerWidth -
                  Math.min(items.length * 27 - 2, window.innerWidth - 16) -
                  8,
                left,
              ),
            ),
          }}
        >
          {items.map(
            ({
              key: itemKey,
              excerpt,
              ownerId,
              number,
              conversation,
              tone,
              onActivate,
            }) => (
              <button
                key={itemKey}
                type="button"
                className="excerpt-marker"
                data-excerpt-tone={tone ?? "main"}
                aria-label={t("Open excerpt {0} in {1}", number, conversation)}
                title={[conversation, excerpt.comment]
                  .filter(Boolean)
                  .join(" · ")}
                onMouseEnter={() => setHoveredKey(itemKey)}
                onMouseLeave={() =>
                  setHoveredKey((current) =>
                    current === itemKey ? undefined : current,
                  )
                }
                onFocus={() => setHoveredKey(itemKey)}
                onBlur={() =>
                  setHoveredKey((current) =>
                    current === itemKey ? undefined : current,
                  )
                }
                onClick={
                  onActivate ??
                  (() => requestExcerptEdit({ ownerId, excerptId: excerpt.id }))
                }
              >
                {number}
              </button>
            ),
          )}
        </div>
      ))}
    </div>,
    document.body,
  )
}
