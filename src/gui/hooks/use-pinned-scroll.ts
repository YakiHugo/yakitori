import { useCallback, useLayoutEffect, useRef, useState } from "react"
import {
  readThreadScopeValue,
  writeThreadScopeValue,
} from "../store/thread-scope-store.ts"

// Codex's thread scroll controller distinguishes layout restoration, following,
// and a cancelable 260ms user jump. Native scroll events alone cannot tell them apart.
export type ScrollPosition = Readonly<{ top: number; follow: boolean }>

export function usePinnedScroll(
  sessionId?: string,
  historyRevision = 0,
  {
    active = true,
    initialPosition,
    onPositionChange,
  }: Readonly<{
    active?: boolean
    initialPosition?: ScrollPosition | undefined
    onPositionChange?: ((position: ScrollPosition) => void) | undefined
  }> = {},
) {
  const viewportRef = useRef<HTMLDivElement | null>(null)
  const contentRef = useRef<HTMLDivElement | null>(null)
  const following = useRef(true)
  const followingPaused = useRef(false)
  const animation = useRef<number | undefined>(undefined)
  const lastScrollTop = useRef(0)
  const [atBottom, setAtBottom] = useState(true)
  const current = useRef({
    sessionId,
    historyRevision,
    active,
    initialPosition,
    onPositionChange,
  })
  current.current = {
    sessionId,
    historyRevision,
    active,
    initialPosition,
    onPositionChange,
  }
  const hasLayout = useRef(false)

  const cancelAnimation = useCallback(() => {
    if (animation.current !== undefined) cancelAnimationFrame(animation.current)
    animation.current = undefined
  }, [])
  // Programmatic writes keep lastScrollTop in sync, so the scroll observer's
  // direction check attributes only native motion to the user.
  const writeScrollTop = useCallback(
    (viewport: HTMLDivElement, value: number) => {
      viewport.scrollTop = value
      lastScrollTop.current = viewport.scrollTop
    },
    [],
  )
  const onScroll = useCallback(() => {
    const viewport = viewportRef.current
    if (!viewport || !current.current.active || !viewport.clientHeight) return
    hasLayout.current = true
    const bottom =
      viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= 24
    setAtBottom(bottom)
    // Re-follow only on downward motion into the bottom threshold. An upward
    // gesture inside the threshold must never re-pin: the next render would
    // snap back to the bottom and the two fight every frame.
    const downward = viewport.scrollTop > lastScrollTop.current
    lastScrollTop.current = viewport.scrollTop
    if (animation.current === undefined && !followingPaused.current) {
      if (!bottom) following.current = false
      else if (downward) following.current = true
    }
    if (animation.current === undefined)
      current.current.onPositionChange?.({
        top: viewport.scrollTop,
        follow: following.current,
      })
  }, [])
  const pauseFollowing = useCallback(() => {
    cancelAnimation()
    following.current = false
    followingPaused.current = true
  }, [cancelAnimation])

  const scrollTo = useCallback(
    (target: () => number, follow: boolean) => {
      cancelAnimation()
      const viewport = viewportRef.current
      if (!viewport || !current.current.active || !viewport.clientHeight) return
      hasLayout.current = true
      following.current = false
      followingPaused.current = !follow
      const start = viewport.scrollTop
      const startedAt = performance.now()
      const reduced = window.matchMedia(
        "(prefers-reduced-motion: reduce)",
      ).matches
      const step = (now: number) => {
        const progress = reduced
          ? 1
          : Math.max(0, Math.min(1, (now - startedAt) / 260))
        const end = Math.max(
          0,
          Math.min(target(), viewport.scrollHeight - viewport.clientHeight),
        )
        writeScrollTop(
          viewport,
          start + (end - start) * (1 - (1 - progress) ** 3),
        )
        if (progress < 1) animation.current = requestAnimationFrame(step)
        else {
          animation.current = undefined
          following.current = follow
          onScroll()
        }
      }
      animation.current = requestAnimationFrame(step)
    },
    [cancelAnimation, onScroll, writeScrollTop],
  )
  const jumpToBottom = useCallback(() => {
    scrollTo(() => viewportRef.current?.scrollHeight ?? 0, true)
  }, [scrollTo])
  const jumpToElement = useCallback(
    (node: HTMLElement) => {
      const viewport = viewportRef.current
      if (!viewport) return
      scrollTo(
        () =>
          viewport.scrollTop +
          node.getBoundingClientRect().top -
          viewport.getBoundingClientRect().top -
          24,
        false,
      )
    },
    [scrollTo],
  )
  const jumpToFindMatch = useCallback(
    (target: Range | HTMLElement) => {
      const viewport = viewportRef.current
      if (!viewport || !current.current.active || !hasLayout.current) return
      const viewportRect = viewport.getBoundingClientRect()
      const targetRect = target.getBoundingClientRect()
      const dockHeight =
        Number.parseFloat(
          getComputedStyle(viewport).getPropertyValue(
            "--conversation-dock-height",
          ),
        ) || 0
      const topClearance = 80
      const visibleTop = viewportRect.top + topClearance
      const visibleBottom = viewportRect.bottom - dockHeight - 24
      if (visibleBottom > visibleTop) {
        const visible =
          targetRect.height > visibleBottom - visibleTop
            ? targetRect.top >= visibleTop && targetRect.top < visibleBottom
            : targetRect.top >= visibleTop && targetRect.bottom <= visibleBottom
        if (visible) return
      }
      const nextScrollTop = Math.max(
        0,
        Math.min(
          viewport.scrollHeight - viewport.clientHeight,
          viewport.scrollTop + targetRect.top - viewportRect.top - topClearance,
        ),
      )
      if (Math.abs(nextScrollTop - viewport.scrollTop) < 1) return
      // Find navigation is immediate: syntax highlighting can replace text
      // nodes and invalidate a Range during an animated jump.
      pauseFollowing()
      writeScrollTop(viewport, nextScrollTop)
      onScroll()
    },
    [pauseFollowing, onScroll, writeScrollTop],
  )
  const onLayoutChange = useCallback(() => {
    const viewport = viewportRef.current
    if (!viewport || !current.current.active || viewport.clientHeight === 0)
      return
    if (!hasLayout.current) {
      // Restore after display:none gives way to measurable geometry again.
      hasLayout.current = true
      if (!following.current) writeScrollTop(viewport, lastScrollTop.current)
    }
    if (following.current && animation.current === undefined)
      writeScrollTop(viewport, viewport.scrollHeight)
    setAtBottom(
      viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= 24,
    )
  }, [writeScrollTop])

  useLayoutEffect(() => {
    const scopeId = sessionId ?? "draft"
    const saved = readThreadScopeValue<
      | Readonly<{
          historyRevision: number
          scrollTop: number
          following: boolean
          followingPaused: boolean
        }>
      | undefined
    >(scopeId, "scroll.position", undefined)
    const position =
      saved?.historyRevision === historyRevision ? saved : undefined
    const initial =
      historyRevision === 0 ? current.current.initialPosition : undefined
    cancelAnimation()
    hasLayout.current = false
    following.current = position?.following ?? initial?.follow ?? true
    followingPaused.current = position?.followingPaused ?? false
    lastScrollTop.current = position?.scrollTop ?? initial?.top ?? 0
    onLayoutChange()
    return () => {
      // A history replacement may clear the scope before React cleans up the
      // old effect. Never put that old position back into the new history.
      if (
        current.current.sessionId === sessionId &&
        current.current.historyRevision !== historyRevision
      )
        return
      const viewport = viewportRef.current
      writeThreadScopeValue(scopeId, "scroll.position", {
        historyRevision,
        scrollTop:
          current.current.active && hasLayout.current && viewport?.clientHeight
            ? viewport.scrollTop
            : lastScrollTop.current,
        following: following.current,
        followingPaused: followingPaused.current,
      })
    }
  }, [sessionId, historyRevision, cancelAnimation, onLayoutChange])

  useLayoutEffect(() => {
    const viewport = viewportRef.current
    const content = contentRef.current
    if (!active || !viewport || !content) return
    const interrupt = (away: boolean) => {
      cancelAnimation()
      followingPaused.current = false
      following.current =
        !away &&
        viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= 24
    }
    const wheelInterrupt = (event: WheelEvent) => {
      if (event.deltaY !== 0) interrupt(event.deltaY < 0)
    }
    let touchY: number | undefined
    const touchStart = (event: TouchEvent) => {
      touchY = event.touches[0]?.clientY
    }
    const touchMove = (event: TouchEvent) => {
      const nextY = event.touches[0]?.clientY
      if (touchY !== undefined && nextY !== undefined && nextY !== touchY)
        interrupt(nextY > touchY)
      touchY = nextY
    }
    let draggingScrollbar = false
    const pointerInterrupt = (event: PointerEvent) => {
      if (
        event.target instanceof Element &&
        event.target.closest("button[aria-expanded][aria-controls]")
      ) {
        // A disclosure must grow below its stationary trigger. Remaining pinned
        // would move the trigger upward on every animated height change.
        pauseFollowing()
        return
      }
      // Outside a disclosure, only scrollbar interaction implies scrolling.
      // Selecting transcript text must not detach a reader at the bottom.
      if (
        event.target instanceof Element &&
        event.target.closest('[data-slot="scroll-area-scrollbar"]')
      ) {
        draggingScrollbar = true
        pauseFollowing()
      }
    }
    const pointerEnd = () => {
      if (!draggingScrollbar) return
      draggingScrollbar = false
      interrupt(false)
    }
    const keyInterrupt = (event: globalThis.KeyboardEvent) => {
      if (
        ["Enter", " "].includes(event.key) &&
        event.target instanceof Element &&
        event.target.closest("button[aria-expanded][aria-controls]")
      ) {
        pauseFollowing()
        return
      }
      if (
        event.defaultPrevented ||
        (event.target instanceof HTMLElement &&
          (event.target.isContentEditable ||
            event.target.closest("input, textarea, select") ||
            (event.key === " " && event.target.closest("button"))))
      )
        return
      if (
        [
          "ArrowUp",
          "ArrowDown",
          "PageUp",
          "PageDown",
          "Home",
          "End",
          " ",
        ].includes(event.key)
      )
        interrupt(
          ["ArrowUp", "PageUp", "Home"].includes(event.key) ||
            (event.key === " " && event.shiftKey),
        )
    }
    viewport.addEventListener("wheel", wheelInterrupt, { passive: true })
    viewport.addEventListener("touchstart", touchStart, { passive: true })
    viewport.addEventListener("touchmove", touchMove, { passive: true })
    viewport.parentElement?.addEventListener("pointerdown", pointerInterrupt)
    document.addEventListener("pointerup", pointerEnd)
    document.addEventListener("pointercancel", pointerEnd)
    viewport.addEventListener("keydown", keyInterrupt)
    onLayoutChange()
    const observer = new ResizeObserver(onLayoutChange)
    observer.observe(viewport)
    observer.observe(content)
    return () => {
      observer.disconnect()
      hasLayout.current = false
      cancelAnimation()
      viewport.removeEventListener("wheel", wheelInterrupt)
      viewport.removeEventListener("touchstart", touchStart)
      viewport.removeEventListener("touchmove", touchMove)
      viewport.parentElement?.removeEventListener(
        "pointerdown",
        pointerInterrupt,
      )
      viewport.removeEventListener("keydown", keyInterrupt)
      document.removeEventListener("pointerup", pointerEnd)
      document.removeEventListener("pointercancel", pointerEnd)
    }
  }, [active, pauseFollowing, cancelAnimation, onLayoutChange])

  useLayoutEffect(() => {
    onLayoutChange()
  })
  return {
    viewportRef,
    contentRef,
    onScroll,
    atBottom,
    jumpToBottom,
    jumpToElement,
    jumpToFindMatch,
    pauseFollowing,
    onLayoutChange,
  }
}
