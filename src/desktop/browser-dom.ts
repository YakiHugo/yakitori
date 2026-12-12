import type { BrowserDomControl } from "./browser-accessibility.ts"
import type { BrowserProtocolCommand } from "./browser-protocol.ts"

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("Chromium returned invalid DOM observation data.")
  return value as Record<string, unknown>
}

export async function scanBrowserControls(
  command: BrowserProtocolCommand,
  frameId: string,
  group: string,
  sessionId?: string,
): Promise<BrowserDomControl[]> {
  const world = record(
    await command(
      "Page.createIsolatedWorld",
      {
        frameId,
        worldName: "yakitori-browser-observation",
      },
      sessionId,
    ),
  )
  if (typeof world.executionContextId !== "number")
    throw new Error("Missing browser observation world.")
  const evaluated = record(
    await command(
      "Runtime.evaluate",
      {
        contextId: world.executionContextId,
        objectGroup: group,
        expression: `(() => {
      const nodes = [], roots = [document];
      let visited = 0;
      for (const root of roots) {
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
        for (let element; (element = walker.nextNode());) {
          if (++visited > 4096 || nodes.length >= 96) return nodes;
          if (element.shadowRoot) roots.push(element.shadowRoot);
          const style = getComputedStyle(element);
          if (style.visibility !== 'visible' || !element.getClientRects().length || element.matches(':disabled, [inert]')) continue;
          const editable = element.isContentEditable && !element.parentElement?.isContentEditable;
          const nativeField = element instanceof HTMLInputElement && ['email','number','date','time','month','week','datetime-local'].includes(element.type);
          const pointer = style.cursor === 'pointer' && (!element.parentElement || getComputedStyle(element.parentElement).cursor !== 'pointer');
          if (editable || nativeField || pointer || element.hasAttribute('onclick') || element.hasAttribute('tabindex')) nodes.push(element);
        }
      }
      return nodes;
    })()`,
      },
      sessionId,
    ),
  )
  const objectId = record(evaluated.result).objectId
  if (typeof objectId !== "string")
    throw new Error("Missing DOM control scan result.")
  const descriptors = record(
    await command(
      "Runtime.getProperties",
      {
        objectId,
        ownProperties: true,
      },
      sessionId,
    ),
  ).result
  if (!Array.isArray(descriptors))
    throw new Error("Missing DOM control descriptors.")
  const controls: BrowserDomControl[] = []
  for (const descriptor of descriptors.slice(0, 96)) {
    const property = record(descriptor)
    if (
      typeof property.name !== "string" ||
      !/^\d+$/.test(property.name) ||
      !property.value
    )
      continue
    const id = record(property.value).objectId
    if (typeof id !== "string") continue
    const node = record(
      record(
        await command(
          "DOM.describeNode",
          { objectId: id, depth: 0 },
          sessionId,
        ),
      ).node,
    )
    if (typeof node.backendNodeId !== "number") continue
    const attrs = new Map<string, string>()
    if (Array.isArray(node.attributes))
      for (let index = 0; index + 1 < node.attributes.length; index += 2) {
        const name: unknown = node.attributes[index],
          value: unknown = node.attributes[index + 1]
        if (typeof name === "string" && typeof value === "string")
          attrs.set(name, value)
      }
    const tag = node.localName,
      inputType = (attrs.get("type") ?? "text").toLowerCase()
    const editable =
      (attrs.has("contenteditable") &&
        attrs.get("contenteditable") !== "false") ||
      tag === "textarea" ||
      (tag === "input" &&
        [
          "text",
          "search",
          "email",
          "tel",
          "url",
          "number",
          "date",
          "time",
          "week",
          "month",
          "datetime-local",
          "password",
        ].includes(inputType))
    controls.push({
      backendNodeId: node.backendNodeId,
      editable,
      role:
        attrs.get("role")?.slice(0, 80) ??
        (editable ? "textbox" : tag === "a" ? "link" : "button"),
      name: (
        attrs.get("aria-label") ??
        attrs.get("title") ??
        attrs.get("placeholder") ??
        attrs.get("id") ??
        ""
      ).slice(0, 384),
    })
  }
  return controls
}

export function readBrowserTextBlocks(offset: number, limit: number) {
  const blocks: string[] = []
  const encoder = new TextEncoder()
  const tags = new Set([
    "H1",
    "H2",
    "H3",
    "H4",
    "H5",
    "H6",
    "P",
    "LI",
    "TABLE",
    "PRE",
    "BLOCKQUOTE",
    "DT",
    "DD",
  ])
  const root = document.body ?? document.documentElement
  const walker = document.createTreeWalker(
    root,
    NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
  )
  const tagged = [...tags].join(",")
  const range = document.createRange()
  let visited = 0,
    position = 0,
    bytes = 0
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (++visited > 16_000) return { blocks, truncated: true }
    const plain = node.nodeType === Node.TEXT_NODE
    const element = plain ? node.parentElement : node
    if (!(element instanceof HTMLElement)) continue
    if (
      (plain ? element.closest(tagged) : !tags.has(element.tagName)) ||
      element.parentElement?.closest("li, table, pre, blockquote") ||
      (!plain && !element.getClientRects().length) ||
      getComputedStyle(element).visibility !== "visible"
    )
      continue
    const raw = (plain ? (node.textContent ?? "") : element.innerText).trim()
    if (!raw) continue
    if (plain) {
      range.selectNodeContents(node)
      if (!range.getClientRects().length) continue
    }
    if (position++ < offset) continue
    const tag = element.tagName
    const heading = /^H[1-6]$/.test(tag) ? `${"#".repeat(Number(tag[1]))} ` : ""
    const prefix = tag === "LI" ? "- " : tag === "BLOCKQUOTE" ? "> " : heading
    const text =
      prefix +
      (tag === "PRE" || tag === "TABLE" ? raw : raw.replace(/\s+/g, " ")).slice(
        0,
        4096,
      )
    const size = encoder.encode(text).byteLength + 2
    if (blocks.length >= limit || bytes + size > 64 * 1024)
      return { blocks, nextOffset: offset + blocks.length, truncated: false }
    blocks.push(text)
    bytes += size
  }
  return { blocks, truncated: false }
}

// Runs in Chromium's isolated observation world. Keep the body self-contained.
export function readBrowserTextPage(input: {
  selector?: string
  offset: number
  maxChars: number
}) {
  let root = document.body as HTMLElement | null
  let hint: string | undefined
  if (input.selector !== undefined) {
    try {
      const selected = document.querySelector(input.selector)
      if (selected instanceof HTMLElement) root = selected
      else
        hint =
          "Selector did not match an HTML element. Returned the whole page."
    } catch (cause) {
      if (!(cause instanceof DOMException) || cause.name !== "SyntaxError")
        throw cause
      hint = "Invalid CSS selector. Returned the whole page."
    }
  }
  // An unrendered root's innerText falls back to textContent, including hidden descendants.
  let box = root
  while (box && getComputedStyle(box).display === "contents")
    box = box.parentElement
  const source = (root && box?.checkVisibility() ? root.innerText : "")
    .trim()
    .replace(/\n(?:[ \t]*\n){2,}/g, "\n\n")
  let start = 0,
    end = 0,
    position = 0
  // Count Unicode code points without allocating an array for the whole document.
  // The read contract's 16 Ki code-point ceiling also bounds UTF-8 output to 64 KiB.
  for (const character of source) {
    if (position < input.offset) start += character.length
    else if (position - input.offset >= input.maxChars) break
    end += character.length
    position++
  }
  return {
    text: source.slice(start, end),
    offset: input.offset,
    ...(end < source.length ? { nextOffset: position } : {}),
    ...(hint ? { hint } : {}),
  }
}

export function sampleBrowserPageContent(includeText: boolean) {
  const text = includeText ? (document.body?.innerText.trim() ?? "") : ""
  return {
    state: document.readyState,
    length: text.length,
    // Only defer short interstitials; a real article can mention these phrases.
    placeholder:
      text.length < 256 && /^(?:loading\b|just a moment\b)/i.test(text),
  }
}
