import { useLayoutEffect, useRef } from "react"

const rowSelector = "[data-sidebar-layout]"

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
          // An insertion or removal changes the available slots. A running
          // translation could otherwise cover a newly mounted row.
          for (const row of before) if (running.has(row)) moves.set(row, 0)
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
        const animation = row.animate(
          [
            { transform: `translateY(${offset}px)` },
            { transform: "translateY(0)" },
          ],
          { duration: 180, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" },
        )
        animation.id = "sidebar-layout"
        running.set(row, animation)
        animation.onfinish = () => {
          if (running.get(row) === animation) running.delete(row)
        }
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
