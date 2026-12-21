import { animateActivity } from "./activity-motion.ts"

// Move a strip of braille glyphs instead of laying out new text every 100ms.
const frames = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"
const strip = [...frames].join("\n")

function spin(node: HTMLSpanElement | null) {
  if (!node) return
  return animateActivity(node, (clockMs) => {
    const index = Math.floor(clockMs / 100) % frames.length
    node.style.translate = `0 -${index}em`
    return 100 - (clockMs % 100)
  })
}

export function ActivitySpinner({
  label = "Working",
}: Readonly<{ label?: string }> = {}) {
  return (
    <span className="session-activity-spinner" role="status" aria-label={label}>
      <span ref={spin} aria-hidden="true">
        {strip}
      </span>
    </span>
  )
}
