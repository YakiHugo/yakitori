// All repeating status animations share one 30 Hz clock per window. A single
// independent CSS loop can take the whole window back to display refresh rate.
// Finite transitions and direct manipulation stay on the browser's timeline.
const frameMs = 1000 / 30
// Return the delay until this indicator needs another frame. Use clock time
// for synchronized steps and elapsed time for an initial delay on short tasks.
type Draw = (clockMs: number, elapsedMs: number) => number
type Timing = { startFrame: number; nextFrame: number }

function createActivityClock() {
  const motion = window.matchMedia("(prefers-reduced-motion: reduce)")
  const targets = new Map<Element, Draw>()
  const visible = new Map<Draw, Timing | undefined>()
  let timer: number | undefined

  function sync() {
    window.clearTimeout(timer)
    if (!visible.size) return
    if (document.hidden || motion.matches) {
      for (const [draw, timing] of visible) {
        if (!timing) continue
        visible.set(draw, undefined)
        draw(0, 0)
      }
      return
    }

    // Skip missed frames without slowing the rotation or stretching a sweep.
    const frame = Math.floor(performance.now() / frameMs)
    const clockMs = Math.round(frame * frameMs)
    let next = Infinity
    for (const [draw, timing] of visible) {
      const state = timing ?? { startFrame: frame, nextFrame: frame }
      if (!timing) visible.set(draw, state)
      if (frame >= state.nextFrame) {
        const elapsedMs = Math.round((frame - state.startFrame) * frameMs)
        const delay = draw(clockMs, elapsedMs)
        state.nextFrame = frame + Math.max(1, Math.round(delay / frameMs))
      }
      next = Math.min(next, state.nextFrame)
    }
    timer = window.setTimeout(
      sync,
      Math.ceil(next * frameMs - performance.now()),
    )
  }

  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const draw = targets.get(entry.target)
      if (!draw) continue
      if (entry.isIntersecting) visible.set(draw, undefined)
      else if (visible.delete(draw)) draw(0, 0)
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

function sweepActivity(node: HTMLElement, move: (fraction: number) => void) {
  // Wait 600ms for short actions, then sweep for one second every three.
  return animateActivity(node, (_, elapsed) => {
    const phase = (elapsed % 3000) - 600
    if (phase < 0 || phase >= 1000) {
      move(0)
      return phase < 0 ? -phase : 3000 - phase
    }
    move(phase / 1000)
    return frameMs
  })
}

export function sweepActivityLabel(node: HTMLSpanElement | null) {
  if (!node) return
  const stop = sweepActivity(node, (fraction) => {
    if (fraction === 0) node.style.removeProperty("background-position")
    else node.style.backgroundPosition = `${150 - 200 * fraction}% 50%`
  })
  return () => {
    stop()
    node.style.removeProperty("background-position")
  }
}

export function sweepActivityBar(node: HTMLSpanElement | null) {
  // The bar starts outside its clipped track. Observe the stationary track.
  if (!node?.parentElement) return
  const stop = sweepActivity(node.parentElement, (fraction) => {
    node.style.translate = `${-110 + 355 * fraction}%`
  })
  return () => {
    stop()
    node.style.removeProperty("translate")
  }
}

export function spinActivityIcon(node: SVGElement | null) {
  if (!node) return
  const stop = animateActivity(node, (clockMs) => {
    node.style.rotate = `${(clockMs % 1000) / 1000}turn`
    return frameMs
  })
  return () => {
    stop()
    node.style.removeProperty("rotate")
  }
}
