// Only the trusted shell gets this isolated preload. There is no contextBridge
// or Electron preload in the generated document.
const { ipcRenderer } = require("electron")

// Serialized into the first script of the opaque srcdoc. Bind the port before
// running generated code. It has no action for submitting a conversation.
function bootstrap() {
  const { port1, port2 } = new MessageChannel()
  const send = port1.postMessage.bind(port1)
  const body = document.body
  const bounds = body.getBoundingClientRect.bind(body)
  let themed = false
  let lastHeight
  const measure = (observed = false) => {
    if (!themed || document.readyState === "loading") return
    const height = Math.ceil(bounds().height)
    // An inactive frame can still report a zero box before Chromium
    // lays it out. Only the observer can confirm an initially empty document.
    if (height === 0 && lastHeight === undefined && !observed) return
    if (height === lastHeight) return
    lastHeight = height
    send(["height", height])
  }
  let revision = -1
  const switches = "input[type=checkbox][id],input[type=radio][id]"
  const choices = `select[id]:not([multiple]),input[type=range][id],${switches}`
  const local = "details[id],[data-scroll][id]"
  const checked = (node) => node.matches(switches)
  const field = (node) =>
    node.matches("details")
      ? "open"
      : node.hasAttribute("data-scroll")
        ? "scrollTop"
        : checked(node)
          ? "checked"
          : "value"
  const key = (node) => `${field(node)}:${node.id}`
  const capture = (selection) => {
    if (revision < 0) return
    const privateContent = Object.create(null)
    const summary = []
    for (const node of document.querySelectorAll(`${choices},${local}`)) {
      if (!node.id) continue
      privateContent[key(node)] = String(node[field(node)])
      if (
        !selection ||
        !node.matches(choices) ||
        !node.dataset.selection ||
        node.disabled ||
        !node.checkVisibility({
          visibilityProperty: true,
          opacityProperty: true,
        })
      )
        continue
      if (node.type === "radio" && !node.checked) continue
      const value =
        node.selectedOptions?.[0]?.label ??
        (node.type === "checkbox" ? (node.checked ? "✓" : "✗") : node.value)
      summary.push(
        `${node.dataset.selection} · ${value}`.replace(/\s+/gu, " ").trim(),
      )
    }
    send([
      "interaction",
      {
        revision,
        selection,
        content: { privateContent, modelContent: summary.join(" / ") },
      },
    ])
  }
  let scrollRestore
  function restore(state) {
    if (state.revision < revision) return
    revision = state.revision
    scrollRestore?.disconnect()
    scrollRestore = undefined
    if (!Object.keys(state.privateContent).length) return
    const changed = []
    // Install a whole selection before calling the document's change handlers.
    // The handlers may rebuild details or scroll containers.
    for (const selector of [choices, local]) {
      for (const node of document.querySelectorAll(selector)) {
        const name = field(node)
        const saved = state.privateContent[key(node)]
        if (typeof saved !== "string" || String(node[name]) === saved) continue
        if (name === "scrollTop") {
          // Opening a details element does not lay out its contents until
          // the next layout pass. Earlier scroll assignments clamp to zero.
          scrollRestore ??= new ResizeObserver((entries, observer) => {
            for (const { target, contentRect } of entries) {
              if (!contentRect.height) continue
              observer.unobserve(target)
              const offset = state.privateContent[key(target)]
              if (
                revision === state.revision &&
                scrolling !== target &&
                target.isConnected &&
                Number.isFinite(Number(offset))
              )
                target.scrollTop = Number(offset)
            }
          })
          scrollRestore.observe(node)
          continue
        }
        node[name] = name === "value" ? saved : saved === "true"
        if (selector === choices) changed.push(node)
      }
      if (selector === choices)
        for (const node of changed) {
          node.dispatchEvent(new Event("input", { bubbles: true }))
          node.dispatchEvent(new Event("change", { bubbles: true }))
        }
    }
  }
  // Neither JS-driven changes nor replaying a saved form should create a
  // follow-up. Capture native edits only for the field the user operated.
  let editing, toggling, scrolling
  const interact = (event) => {
    if (!event.isTrusted) return
    const node = event.target
    if (!(node instanceof Element)) return
    editing = node.closest(choices) ?? node.closest("label")?.control
    toggling = node.closest("summary")?.closest("details[id]")
    scrolling = node.closest("[data-scroll][id]")
  }
  for (const type of ["pointerdown", "keydown", "click"])
    addEventListener(type, interact, true)
  addEventListener(
    "change",
    (event) => {
      const node = event.target
      if (!event.isTrusted || editing !== node || !node.matches(choices)) return
      editing = undefined
      // A native event can drain the microtask queue between listeners.
      // Let the document update dependent controls before reading the form.
      const selection = Boolean(node.dataset.selection)
      setTimeout(() => capture(selection), 0)
    },
    true,
  )
  addEventListener(
    "toggle",
    (event) => {
      if (event.isTrusted && toggling === event.target) {
        toggling = undefined
        capture(false)
      }
    },
    true,
  )
  addEventListener(
    "scrollend",
    (event) => {
      if (event.isTrusted && scrolling === event.target) {
        scrolling = undefined
        capture(false)
      }
    },
    true,
  )
  parent.postMessage("ready", "*", [port2])
  port1.onmessage = ({ data }) => {
    if (typeof data === "object" && data) {
      if (document.readyState === "loading")
        document.addEventListener("DOMContentLoaded", () => restore(data), {
          once: true,
        })
      else restore(data)
      return
    }
    if (typeof data !== "boolean") return
    themed = true
    document.documentElement.classList.toggle("dark", data)
    // The theme can arrive on either side of DOM readiness.
    measure()
  }
  const prevent = Function.prototype.call.bind(Event.prototype.preventDefault)
  const stop = Function.prototype.call.bind(
    Event.prototype.stopImmediatePropagation,
  )
  for (const name of [
    "dragenter",
    "dragover",
    "drop",
    "paste",
    "copy",
    "cut",
  ]) {
    addEventListener(
      name,
      (event) => {
        prevent(event)
        stop(event)
      },
      true,
    )
  }
  // Ordinary connection directives don't cover peer-to-peer transports.
  for (const name of [
    "RTCPeerConnection",
    "webkitRTCPeerConnection",
    "showOpenFilePicker",
    "showDirectoryPicker",
    "showSaveFilePicker",
  ]) {
    Object.defineProperty(window, name, {
      value: undefined,
      configurable: false,
      writable: false,
    })
  }
  addEventListener("error", () => send(["failed"]))
  addEventListener("unhandledrejection", () => send(["failed"]))
  addEventListener(
    "wheel",
    (event) => {
      if (!event.isTrusted || event.ctrlKey || event.deltaY === 0) return
      const region = event.target.closest?.("[data-scroll][id]")
      if (
        region &&
        (event.deltaY < 0
          ? region.scrollTop > 0
          : region.scrollTop + region.clientHeight < region.scrollHeight)
      ) {
        scrolling = region
        return
      }
      prevent(event)
      send(["wheel", event.deltaY])
    },
    { capture: true, passive: false },
  )
  document.addEventListener("DOMContentLoaded", () => measure(), { once: true })
  new ResizeObserver(() => measure(true)).observe(body)
}

// Runs inside the opaque document after the locally bundled UMD script.
function chartTheme() {
  const { Chart } = window
  // Chart.js copies scale options on first render. Resolve the defaults on
  // each redraw, leaving any per-axis color set by the document intact.
  const { scale } = Chart.defaults
  scale.ticks.color = () => Chart.defaults.color
  scale.title.color = () => Chart.defaults.color
  scale.grid.color = () => Chart.defaults.borderColor
  scale.border.color = () => Chart.defaults.borderColor
  let previous
  const apply = () => {
    const dark = document.documentElement.classList.contains("dark")
    if (dark === previous) return
    previous = dark
    Chart.defaults.color = dark ? "#c8ccd2" : "#495361"
    Chart.defaults.borderColor = dark ? "#ffffff24" : "#17212f1f"
    for (const chart of Object.values(Chart.instances)) chart.update("none")
  }
  apply()
  new MutationObserver(apply).observe(document.documentElement, {
    attributeFilter: ["class"],
  })
}

let port
ipcRenderer.on("restore", (_, state) => port?.postMessage(state))
ipcRenderer.on("theme", (_, dark) => {
  document.documentElement.style.colorScheme = dark ? "dark" : "light"
  port?.postMessage(dark)
})
ipcRenderer.once("mount", (_, html, chart) => {
  const frame = document.createElement("iframe")
  frame.sandbox = "allow-scripts"
  frame.referrerPolicy = "no-referrer"
  frame.style.cssText =
    "position:absolute;inset:0;width:100%;height:100%;border:0"
  window.addEventListener("message", (event) => {
    if (
      port ||
      event.source !== frame.contentWindow ||
      event.origin !== "null" ||
      event.data !== "ready" ||
      event.ports.length !== 1
    )
      return
    port = event.ports[0]
    port.onmessage = ({ data }) => {
      if (!Array.isArray(data)) return
      const [kind, value] = data
      if (kind === "failed") ipcRenderer.send("metric", "failed")
      else if (kind === "interaction") ipcRenderer.send("metric", kind, value)
      else if (
        Number.isFinite(value) &&
        (kind === "height" || kind === "wheel")
      )
        ipcRenderer.send("metric", kind, value)
    }
    ipcRenderer.send("metric", "ready")
  })
  const library =
    chart === undefined
      ? ""
      : `<script>${chart}\n</script><script>(${chartTheme.toString()})()</script>`
  frame.srcdoc = `<!doctype html><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-src 'none'">
<meta http-equiv="x-dns-prefetch-control" content="off">
<style>
  html{overflow:hidden;color-scheme:light;background:transparent}
  html.dark{color-scheme:dark}
  body{margin:0;display:flow-root;font:14px/1.6 system-ui,sans-serif;color:CanvasText}
  button,input,select,textarea{font:inherit}

  /* Opt in per fragment so replayed HTML keeps its original layout. Keep
     specificity low so the fragment can override these chat defaults. */
  :where(main[data-viz]) {
    --viz-bg: light-dark(white, oklch(.205 0 0));
    --viz-text: light-dark(#1a1c1f, oklch(.985 0 0));
    --viz-muted: light-dark(#62666e, #a1a1aa);
    --viz-line: light-dark(oklch(.922 0 0), #ffffff1a);
    --viz-accent: light-dark(#305d9f, #8dbbff);
    background: var(--viz-bg);
    color: var(--viz-text);
    accent-color: var(--viz-accent);
    font: 14px/1.625 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    overflow-wrap: anywhere;
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 12px;
    padding: 4px 16px 16px;

    &, * { box-sizing: border-box }
    :where(h1, h2, h3, p, figure) { margin: 0 }
    :where(h1, h2, h3) { font-size: 16px; line-height: 1.4; font-weight: 600 }
    :where(small) { color: var(--viz-muted); font-size: 12px }
    button, select, input, textarea { max-width: 100%; font-size: 13px }
    :where(button, select, textarea,
      input:not([type=checkbox], [type=radio], [type=range], [type=color], [type=hidden])) {
      color: inherit;
      background: var(--viz-bg);
      border: 1px solid color-mix(in srgb, currentColor 20%, transparent);
      border-radius: 6px;
      padding: 4px 8px;
    }
    :where(summary, :is(button, select, input[type=checkbox], input[type=radio]):enabled) {
      cursor: pointer;
    }
    :where(button:enabled:hover, select:enabled:hover) {
      background: color-mix(in srgb, var(--viz-text) 6%, var(--viz-bg));
    }
    :where(:disabled) { opacity: .55 }
    :where(:focus-visible) { outline: 2px solid var(--viz-accent); outline-offset: 2px }
    :where(summary) { color: var(--viz-muted); font-size: 13px }
    :where(details[open] > summary) { margin-bottom: 8px }
    :where(table) { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums }
    :where(th, td) { padding-block: 6px; text-align: start; border-bottom: 1px solid var(--viz-line) }
    :where(th, td):not(:last-child) { padding-inline-end: 12px }
    :where(th) { color: var(--viz-muted); font-size: 12px; font-weight: 500 }
  }
</style>
<body><script>(${bootstrap.toString()})()</script>${library}${html}`
  document.body.append(frame)
})
window.addEventListener("pagehide", () => port?.close())
