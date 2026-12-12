import { clearTimeout, setTimeout } from "node:timers"
import { isJsonObject, type JsonObject } from "../protocol/json.ts"
import type { BrowserFrameReadCommand } from "./browser-protocol.ts"

export type BrowserObservedInteraction =
  | "click"
  | "hover"
  | "scroll"
  | "press"
  | "drag_drop"

// Runs in the isolated world for both viewport scrolling and a wheel event.
// A wheel can bubble from a control to a parent scroller or the document.
export function sampleBrowserScroll(this: Element | null) {
  const root = document.scrollingElement
  let node = this instanceof Element ? this : null
  if (!root || (node && !node.isConnected)) return []
  function position(element: Element, depth: number) {
    const viewport = element === root
    const style = getComputedStyle(element)
    const x = viewport ? window.scrollX : element.scrollLeft
    const y = viewport ? window.scrollY : element.scrollTop
    const width = Math.max(0, element.scrollWidth - element.clientWidth)
    const height = Math.max(0, element.scrollHeight - element.clientHeight)
    // In right-to-left containers scrollLeft ranges from -width to zero.
    const left = style.direction === "rtl" ? -width : 0
    const top = style.flexDirection === "column-reverse" ? -height : 0
    return {
      depth,
      x,
      y,
      atLeft: x <= left,
      atRight: x >= left + width,
      atTop: y <= top,
      atBottom: y >= top + height,
    }
  }
  const positions = []
  // Use the same bounded ancestor walk as the interaction sampler.
  for (let depth = 0; node && node !== root && depth < 16; depth++) {
    const style = getComputedStyle(node)
    if (
      (node.scrollHeight > node.clientHeight &&
        /^(auto|scroll|overlay)$/.test(style.overflowY)) ||
      (node.scrollWidth > node.clientWidth &&
        /^(auto|scroll|overlay)$/.test(style.overflowX))
    )
      positions.push(position(node, depth))
    const tree = node.getRootNode()
    node = node.parentElement ?? (tree instanceof ShadowRoot ? tree.host : null)
  }
  positions.push(position(root, -1))
  return positions
}

type ScrollPositions = ReturnType<typeof sampleBrowserScroll>

function isScrollPositions(value: unknown): value is ScrollPositions {
  return (
    Array.isArray(value) &&
    value.every(
      (position: unknown) =>
        isJsonObject(position) &&
        ["depth", "x", "y"].every((key) => typeof position[key] === "number") &&
        ["atLeft", "atRight", "atTop", "atBottom"].every(
          (key) => typeof position[key] === "boolean",
        ),
    )
  )
}

export function browserScrollReceipt(
  before: unknown,
  after: unknown,
): JsonObject {
  if (!isScrollPositions(before) || !isScrollPositions(after))
    throw new Error("Invalid browser scroll positions.")
  if (
    !after.length ||
    before.length !== after.length ||
    after.some((position, index) => position.depth !== before[index]?.depth)
  )
    return { scroll: { target: "unknown" } }
  const positions = after.map(({ depth, x, y, ...bounds }, index) => {
    const previous = before[index]
    if (!previous) throw new Error("Missing initial scroll position.")
    return {
      target: depth === -1 ? "viewport" : "container",
      deltaX: x - previous.x,
      deltaY: y - previous.y,
      ...bounds,
    }
  })
  const moved = positions.find(
    ({ deltaX, deltaY }) => deltaX !== 0 || deltaY !== 0,
  )
  return {
    effect: moved ? "changed" : "none",
    scroll: moved ?? positions[0] ?? { target: "unknown" },
  }
}

// This function runs in the target's isolated world. Only the digest crosses CDP.
function sampleInteraction(
  this: Element | null,
  action: BrowserObservedInteraction,
  x?: number,
  y?: number,
): number {
  let hash = 2166136261
  function add(value: string | number | boolean | null) {
    const text = String(value)
    // Cap per-node work even for a single very large text or attribute value.
    hash = Math.imul(hash ^ text.length, 16777619)
    for (let i = 0; i < Math.min(96, text.length); i++)
      hash = Math.imul(hash ^ text.charCodeAt(i), 16777619)
  }
  const target =
    this instanceof Element
      ? this
      : x !== undefined && y !== undefined
        ? document.elementFromPoint(x, y)
        : null
  const root = target?.getRootNode()
  const active =
    root instanceof ShadowRoot ? root.activeElement : document.activeElement
  if (action === "press") {
    add(active === target)
    add(active?.localName ?? "")
    add(active?.id ?? "")
    if (
      active instanceof HTMLTextAreaElement ||
      (active instanceof HTMLInputElement && active.type !== "password")
    ) {
      add(active.value.length)
      add(active.selectionStart)
      add(active.selectionEnd)
    }
  }
  if (action === "hover" && target) {
    const style = getComputedStyle(target)
    add(style.color)
    add(style.backgroundColor)
    add(style.visibility)
  }
  function scan(root: Node, budget: number) {
    const walker = document.createTreeWalker(
      root,
      NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
    )
    let node: Node | null = root
    for (let n = 0; node && n < budget; n++, node = walker.nextNode()) {
      if (node instanceof Text) {
        // Never serialize a document or copy its complete text for a receipt.
        if (!node.parentElement?.matches("script,style")) {
          add(node.length)
          add(node.substringData(0, 96))
        }
      } else if (node instanceof Element) {
        add(node.localName)
        for (const attr of [
          "class",
          "style",
          "hidden",
          "open",
          "aria-expanded",
          "aria-checked",
          "aria-pressed",
          "aria-selected",
        ])
          add(node.getAttribute(attr))
        if (node instanceof HTMLInputElement) add(node.checked)
        if (node instanceof HTMLSelectElement) add(node.selectedIndex)
      }
    }
  }
  // Sample the immediate target as well as the page, including distant controls
  // and elements addressed inside a shadow tree. Never walk an entire large DOM.
  if (target) {
    add(target.isConnected)
    scan(target, 32)
    if (target.parentElement) scan(target.parentElement, 32)
  }
  if (document.body) scan(document.body, 128)
  return hash
}

export class BrowserInteractionEffects {
  #pending = false

  async begin(
    send: BrowserFrameReadCommand,
    address: {
      frameId: string
      sessionId?: string
      objectId?: string
      x?: number
      y?: number
    },
    action: BrowserObservedInteraction,
  ): Promise<() => Promise<JsonObject>> {
    const { frameId, sessionId, objectId, x, y } = address
    let contextId: number | undefined
    const read = async (wanted: () => boolean) => {
      if (objectId)
        return send(
          "Runtime.callFunctionOn",
          {
            objectId,
            functionDeclaration:
              action === "scroll"
                ? sampleBrowserScroll.toString()
                : sampleInteraction.toString(),
            arguments: [{ value: action }],
            returnByValue: true,
            silent: true,
          },
          sessionId,
        )
      if (contextId === undefined) {
        const world = await send(
          "Page.createIsolatedWorld",
          { frameId, worldName: "yakitori-browser-input" },
          sessionId,
        )
        if (world === undefined || !wanted()) return
        if (
          typeof world !== "object" ||
          world === null ||
          !("executionContextId" in world) ||
          typeof world.executionContextId !== "number"
        )
          throw new Error("Missing interaction observation context.")
        contextId = world.executionContextId
      }
      return send(
        "Runtime.evaluate",
        {
          contextId,
          returnByValue: true,
          silent: true,
          expression: `(${sampleInteraction.toString()}).call(null,...${JSON.stringify([action, x, y])})`,
        },
        sessionId,
      )
    }
    const initial = await this.#sample(read)
    return async () => {
      const after = initial === undefined ? undefined : await this.#sample(read)
      if (action === "scroll")
        return Array.isArray(initial) && Array.isArray(after)
          ? browserScrollReceipt(initial, after)
          : { scroll: { target: "unknown" } }
      if (after === undefined) return {}
      return { effect: initial === after ? "none" : "changed" }
    }
  }

  async #sample(
    read: (wanted: () => boolean) => Promise<unknown>,
  ): Promise<number | ScrollPositions | undefined> {
    if (this.#pending) return
    // A native modal can pause the renderer after input was acknowledged. Bound
    // diagnostic latency and allow only one outstanding read on this connection.
    // A rejected CDP query also loses its sample when a target or world goes away.
    let wanted = true
    this.#pending = true
    const pending = read(() => wanted).finally(() => {
      this.#pending = false
    })
    const timeout = Promise.withResolvers<undefined>()
    const timer = setTimeout(() => timeout.resolve(undefined), 200)
    try {
      const reply = await Promise.race([pending, timeout.promise])
      if (reply === undefined) return
      if (
        typeof reply === "object" &&
        reply !== null &&
        "result" in reply &&
        typeof reply.result === "object" &&
        reply.result !== null &&
        "value" in reply.result &&
        (typeof reply.result.value === "number" ||
          isScrollPositions(reply.result.value))
      )
        return reply.result.value
      throw new Error("Chromium returned an invalid interaction state sample.")
    } finally {
      wanted = false
      clearTimeout(timer)
    }
  }
}
