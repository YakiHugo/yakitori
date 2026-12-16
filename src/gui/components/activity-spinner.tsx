import { animateActivity } from "./activity-motion.ts"

// Codex's terminal-title spinner: ten braille frames at 100ms. It is the one
// codex UI spinner whose frame sequence ships in the reference source.
const FRAMES = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"

function spin(node: HTMLSpanElement | null) {
  if (!node) return
  node.textContent = FRAMES.charAt(0)
  return animateActivity(node, (frame) => {
    node.textContent = FRAMES.charAt(frame % FRAMES.length)
  })
}

export function ActivitySpinner({
  label = "Working",
}: Readonly<{ label?: string }> = {}) {
  return (
    <span
      ref={spin}
      className="session-activity-spinner"
      role="status"
      aria-label={label}
    />
  )
}
