import { useLayoutEffect, useRef } from "react"

const rowSelector = "[data-sidebar-layout]"
const fillTiming = { duration: 150, easing: "ease-out" }
const removing = new WeakMap<
  HTMLElement,
  { row: HTMLElement; height: number; positions: Map<HTMLElement, number> }
>()

// React detaches the ref before removing the row. Sample only this list, in
// its own coordinates, including any unfinished motion from the last removal.
export function trackSessionRemoval(row: HTMLDivElement | null) {
  if (!row) return
  return () => {
    const parent = row.parentElement
    if (
      !parent ||
      !row.isConnected ||
      !parent.closest("[data-sidebar-scroll-viewport]") ||
      typeof parent.animate !== "function" ||
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    )
      return
    const pending = removing.get(parent)
    if (pending && !pending.row.isConnected) return
    const { top, height } = parent.getBoundingClientRect()
    const positions = new Map<HTMLElement, number>()
    for (const child of parent.querySelectorAll<HTMLElement>(
      ":scope > .sidebar-session",
    ))
      positions.set(child, child.getBoundingClientRect().top - top)
    removing.set(parent, { row, height, positions })
  }
}

function containsRows(node: Node) {
  return (
    node instanceof HTMLElement &&
    (node.matches(rowSelector) || node.querySelector(rowSelector) !== null)
  )
}

// Keep only the order of mounted siblings. Absolute positions go stale when
// selection, Show more or a disclosure changes the height of a preceding group.
export function useSidebarMotion() {
  const ref = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    const nav = ref.current
    if (!nav || typeof nav.animate !== "function") return
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)")
    const running = new Map<HTMLElement, Animation>()
    const play = (
      node: HTMLElement,
      frames: Keyframe[],
      options: KeyframeAnimationOptions,
    ) => {
      running.get(node)?.cancel()
      const animation = node.animate(frames, options)
      animation.id = "sidebar-layout"
      running.set(node, animation)
      animation.onfinish = () => {
        if (running.get(node) === animation) running.delete(node)
      }
    }
    const lists = () =>
      Map.groupBy(
        nav.querySelectorAll<HTMLElement>(rowSelector),
        (row) => row.parentElement,
      )
    let previous = lists()
    const observer = new MutationObserver((records) => {
      if (
        !records.some(({ addedNodes, removedNodes }) =>
          [...addedNodes, ...removedNodes].some(containsRows),
        )
      )
        return
      const next = lists()
      const moves = new Map<HTMLElement, number>()
      for (const [parent, before] of previous) {
        if (!parent) continue
        const removal = removing.get(parent)
        removing.delete(parent)
        const after = next.get(parent)
        if (
          after?.length === before.length &&
          before.every((row, index) => row === after[index])
        )
          continue
        const members = new Set(after)
        if (
          !after ||
          reducedMotion.matches ||
          members.size !== before.length ||
          !before.every((row) => members.has(row))
        ) {
          for (const node of [parent, ...before]) {
            running.get(node)?.cancel()
            running.delete(node)
          }
          if (
            !removal ||
            removal.row.isConnected ||
            !parent.isConnected ||
            parent.closest('[data-state="closed"]') ||
            reducedMotion.matches
          )
            continue
          // Only a tail refill can follow a removal. For example, a new
          // session at the top can also push a row out of the visible range.
          const survivors = before.filter((row) => members.has(row))
          if (survivors.some((row, index) => row !== after?.[index])) continue
          const { top, height } = parent.getBoundingClientRect()
          const offsets = new Map<HTMLElement, number>()
          let tailOffset = 0
          for (const node of after ?? []) {
            const oldTop = removal.positions.get(node)
            // Refill from below the last moving row even on rapid deletes.
            tailOffset =
              oldTop === undefined
                ? Math.max(tailOffset, node.offsetHeight)
                : oldTop - (node.getBoundingClientRect().top - top)
            if (tailOffset > 0) offsets.set(node, tailOffset)
          }
          // Shrink the list together with its rows so the last row isn't
          // clipped and following projects (and the scroll limit) move once.
          if (height < removal.height)
            play(
              parent,
              [{ height: `${removal.height}px` }, { height: `${height}px` }],
              fillTiming,
            )
          for (const [node, offset] of offsets)
            play(
              node,
              [
                { transform: `translateY(${offset}px)` },
                { transform: "translateY(0)" },
              ],
              fillTiming,
            )
          continue
        }
        // Reconstruct the old order in the current layout. Projects and
        // sections can have different heights, but the gaps stay in place.
        let heightDelta = 0
        for (const [index, row] of before.entries()) {
          const slot = after[index]
          if (!slot) continue
          const delta = slot.offsetTop + heightDelta - row.offsetTop
          heightDelta += row.offsetHeight - slot.offsetHeight
          if (!delta) continue
          const offset = running.has(row)
            ? new DOMMatrixReadOnly(getComputedStyle(row).transform).m42
            : 0
          moves.set(row, delta + offset)
        }
      }
      previous = next
      for (const [row, offset] of moves) {
        running.get(row)?.cancel()
        running.delete(row)
        if (Math.abs(offset) < 1) continue
        play(
          row,
          [
            { transform: `translateY(${offset}px)` },
            { transform: "translateY(0)" },
          ],
          { duration: 180, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" },
        )
      }
    })
    observer.observe(nav, { childList: true, subtree: true })
    return () => {
      observer.disconnect()
      for (const animation of running.values()) animation.cancel()
    }
  }, [])
  return ref
}
