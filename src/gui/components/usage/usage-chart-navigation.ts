import type { KeyboardEvent } from "react"

export function navigateChart(
  event: KeyboardEvent<HTMLButtonElement>,
  index: number,
  calendar = false,
) {
  const field = event.currentTarget.closest("fieldset")
  if (!field) return
  const points = field.querySelectorAll("button")
  let target: number
  switch (event.key) {
    case "Home":
      target = 0
      break
    case "End":
      target = points.length - 1
      break
    case "ArrowLeft":
      target = index - (calendar ? 7 : 1)
      break
    case "ArrowRight":
      target = index + (calendar ? 7 : 1)
      break
    case "ArrowUp":
      if (!calendar) return
      target = index - 1
      break
    case "ArrowDown":
      if (!calendar) return
      target = index + 1
      break
    default:
      return
  }
  event.preventDefault()
  points[Math.max(0, Math.min(points.length - 1, target))]?.focus()
}
