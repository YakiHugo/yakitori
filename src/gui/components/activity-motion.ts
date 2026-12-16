// Share the sidebar's ten frames per second. Independent CSS animations still
// wake Chromium at display refresh rate, even with a stepped timing function.
const frameMs = 100
type Draw = (frame: number) => void

function createActivityClock() {
  const motion = window.matchMedia("(prefers-reduced-motion: reduce)")
  const targets = new Map<Element, Draw>()
  const visible = new Map<Draw, number>()
  let timer: number | undefined

  function sync() {
    if (visible.size && !document.hidden && !motion.matches) {
      timer ??= window.setInterval(() => {
        for (const [draw, frame] of visible) {
          visible.set(draw, frame + 1)
          draw(frame + 1)
        }
      }, frameMs)
    } else if (timer !== undefined) {
      window.clearInterval(timer)
      timer = undefined
      for (const draw of visible.keys()) {
        visible.set(draw, 0)
        draw(0)
      }
    }
  }

  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const draw = targets.get(entry.target)
      if (!draw) continue
      if (entry.isIntersecting) visible.set(draw, 0)
      else if (visible.delete(draw)) draw(0)
    }
    sync()
  })
  document.addEventListener("visibilitychange", sync)
  motion.addEventListener("change", sync)

  return (node: Element, draw: Draw) => {
    targets.set(node, draw)
    observer.observe(node)
    return () => {
      observer.unobserve(node)
      targets.delete(node)
      visible.delete(draw)
      sync()
      if (targets.size === 0) {
        observer.disconnect()
        document.removeEventListener("visibilitychange", sync)
        motion.removeEventListener("change", sync)
        clock = undefined
      }
    }
  }
}

let clock: ReturnType<typeof createActivityClock> | undefined

export function animateActivity(node: Element, draw: Draw) {
  clock ??= createActivityClock()
  return clock(node, draw)
}

export function sweepActivityLabel(node: HTMLSpanElement | null) {
  if (!node) return
  // Wait 600ms for short actions, then sweep for one second every three.
  const stop = animateActivity(node, (frame) => {
    const phase = ((frame * frameMs) % 3000) - 600
    if (frame === 0 || phase === 1000)
      node.style.removeProperty("background-position")
    else if (phase >= 0 && phase < 1000)
      node.style.backgroundPosition = `${150 - 200 * (phase / 1000)}% 50%`
  })
  return () => {
    stop()
    node.style.removeProperty("background-position")
  }
}

export function spinActivityIcon(node: SVGSVGElement | null) {
  if (!node) return
  const stop = animateActivity(node, (frame) => {
    node.style.rotate = `${(frame % 10) * 36}deg`
  })
  return () => {
    stop()
    node.style.removeProperty("rotate")
  }
}
