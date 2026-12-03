import { clearTimeout, setTimeout } from "node:timers"
import type { BrowserFrameReadCommand } from "./browser-protocol.ts"

export type BrowserObservedInteraction =
  | "click"
  | "hover"
  | "scroll"
  | "press"
  | "drag_drop"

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
  if (action === "scroll") {
    add(window.scrollX)
    add(window.scrollY)
    let node = target
    for (let n = 0; node && n < 16; n++) {
      add(node.scrollLeft)
      add(node.scrollTop)
      const tree: Node = node.getRootNode()
      node =
        node.parentElement ?? (tree instanceof ShadowRoot ? tree.host : null)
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
  ): Promise<() => Promise<"changed" | "none" | undefined>> {
    const { frameId, sessionId, objectId, x, y } = address
    let contextId: number | undefined
    const read = async (wanted: () => boolean) => {
      if (objectId)
        return send(
          "Runtime.callFunctionOn",
          {
            objectId,
            functionDeclaration: sampleInteraction.toString(),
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
      if (initial === undefined) return
      const after = await this.#sample(read)
      if (after !== undefined) return initial === after ? "none" : "changed"
    }
  }

  async #sample(
    read: (wanted: () => boolean) => Promise<unknown>,
  ): Promise<number | undefined> {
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
        typeof reply.result.value === "number"
      )
        return reply.result.value
      throw new Error("Chromium returned an invalid interaction state sample.")
    } finally {
      wanted = false
      clearTimeout(timer)
    }
  }
}
