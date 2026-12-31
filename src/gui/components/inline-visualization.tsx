import { ChartNoAxesCombined, RotateCw, Square } from "lucide-react"
import { useLayoutEffect, useRef, useState } from "react"
import type {
  VisualizationLayout,
  VisualizationReference,
  VisualizationRestore,
} from "../../protocol/visualization.ts"
import type { visualizationText } from "../../shared/markdown-visible-text.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { getAppRpcClient } from "../lib/rpc-client.ts"
import {
  offerVisualizationSelection,
  reconcileVisualizationSelection,
} from "../visualization-selection.ts"
import { connectVisualization } from "../visualization-state.ts"
import { useConversationScope } from "./conversation-scope.tsx"

export type VisualizationPlacement = Readonly<{
  turnId: string
  messageId: string
  multiple: boolean
}> &
  ReturnType<typeof visualizationText>

const overlays =
  'dialog[open],[role="dialog"],[role="menu"],[role="listbox"],[role="tooltip"],.conversation-find,[data-radix-popper-content-wrapper]'

// Composer tooltips stay in the DOM while hidden. Only painted overlays
// may displace a view or keep focus when it scrolls away.
function visibleOverlays() {
  return Array.from(document.querySelectorAll(overlays)).filter((element) =>
    element.checkVisibility({
      visibilityProperty: true,
      opacityProperty: true,
    }),
  )
}

function cardLayout(
  slot: HTMLElement,
  viewport: HTMLElement,
  pane: HTMLElement,
): VisualizationLayout {
  const box = slot.getBoundingClientRect()
  const bounds = viewport.getBoundingClientRect()
  const dock = pane.querySelector(".conversation-dock")?.getBoundingClientRect()
  const jump = pane
    .querySelector('.conversation-jump[data-visible="true"]')
    ?.getBoundingClientRect()
  const top = Math.max(0, box.top, bounds.top)
  const left = Math.max(0, box.left, bounds.left)
  const bottom = Math.min(
    innerHeight,
    box.bottom,
    bounds.bottom,
    dock?.top ?? Infinity,
    jump?.top ?? Infinity,
  )
  const right = Math.min(innerWidth, box.right, bounds.right)
  // Native views sit above all DOM layers, including portal menus.
  const covered = visibleOverlays().some((element) => {
    const rect = element.getBoundingClientRect()
    return (
      rect.top < bottom &&
      rect.bottom > top &&
      rect.left < right &&
      rect.right > left
    )
  })
  return {
    top,
    left,
    right,
    bottom,
    x: box.x,
    y: box.y,
    width: box.width,
    height: box.height,
    dark: document.documentElement.classList.contains("dark"),
    visible: !covered && right > left && bottom > top && !document.hidden,
  }
}

type Status = "loading" | "ready" | "failed" | "stopped"

export function InlineVisualization({
  source,
  placements: { turnId, messageId, multiple },
}: Readonly<{
  source: VisualizationReference
  placements: VisualizationPlacement
}>) {
  const { t } = useTranslation()
  const { threadId, sessionId, rolloutId, apiBase, engineId } =
    useConversationScope()
  const slot = useRef<HTMLDivElement>(null)
  const [status, setStatus] = useState<Status>("loading")
  const bridge =
    !engineId && sessionId && rolloutId
      ? window.yakitoriDesktop?.visualization
      : undefined
  const paused = status === "failed" || status === "stopped"

  useLayoutEffect(() => {
    const element = slot.current
    const viewport = element?.closest<HTMLElement>(
      ".conversation-transcript-viewport",
    )
    const pane = viewport?.closest<HTMLElement>("[data-conversation-pane]")
    if (
      !bridge ||
      !sessionId ||
      !rolloutId ||
      !element ||
      !viewport ||
      !pane ||
      paused
    )
      return
    const request = { sessionId, rolloutId, turnId, id: source.id }
    const scope = { apiBase, threadId, sessionId, rolloutId }
    let release: (() => void) | undefined
    let disposed = false
    const open = () => {
      const id = crypto.randomUUID()
      let current = true
      let frame = 0
      let mounted = false
      let connection: ReturnType<typeof connectVisualization> | undefined
      let previous = ""
      const fail = () => {
        if (!current) return
        connection?.disconnect()
        reconcileVisualizationSelection(scope, source.id)
        setStatus("failed")
      }
      const unsubscribe = bridge.subscribe((event) => {
        if (!current || event.id !== id) return
        switch (event.kind) {
          case "interaction":
            void connection?.save(event)
            break
          case "ready":
            setStatus("ready")
            break
          case "failed":
            fail()
            break
          case "height":
            element.style.height = `${event.value}px`
            break
          case "wheel":
            viewport.dispatchEvent(
              new WheelEvent("wheel", { deltaY: event.value, bubbles: true }),
            )
            viewport.scrollBy(0, event.value)
            break
          case "focus":
            if (!visibleOverlays().length) {
              if (!viewport.hasAttribute("tabindex")) viewport.tabIndex = -1
              viewport.focus({ preventScroll: true })
            }
        }
      })
      const update = () => {
        if (!current) return
        const box = cardLayout(element, viewport, pane)
        // Keep one screen on either side so a short scroll back restores
        // the controls and a focused view can hand focus to the transcript.
        if (box.y + box.height < -innerHeight || box.y > 2 * innerHeight) {
          release?.()
          release = undefined
          return
        }
        const serialized = JSON.stringify(box)
        if (serialized !== previous) {
          previous = serialized
          bridge.layout(id, box)
        }
        frame = requestAnimationFrame(update)
      }
      setStatus("loading")
      void getAppRpcClient(apiBase)
        .request("session/visualization/read", request)
        .then(async ({ html, state }) => {
          if (!current) return
          let pending: VisualizationRestore | undefined
          let ready = false
          connection = connectVisualization(
            apiBase,
            request,
            state,
            (snapshot, summary) => {
              reconcileVisualizationSelection(scope, source.id, {
                revision: snapshot.revision,
                modelContent: summary,
              })
              if (ready) bridge.restore(id, snapshot)
              else pending = snapshot
            },
            (modelContent, revision) =>
              offerVisualizationSelection({
                ...request,
                threadId,
                apiBase,
                messageId,
                multiple,
                title: source.title,
                modelContent,
                revision,
              }),
            fail,
          )
          mounted = true
          await bridge.mount(id, html)
          if (!current) {
            bridge.close(id)
            return
          }
          ready = true
          if (pending) bridge.restore(id, pending)
          update()
        })
        .catch(fail)
      return () => {
        current = false
        connection?.disconnect()
        unsubscribe()
        cancelAnimationFrame(frame)
        if (mounted) bridge.close(id)
      }
    }
    // A long history should not start a renderer or fetch the HTML of every
    // turn. Keep the measured slot height when a document is released.
    const observer = new IntersectionObserver((entries) => {
      if (disposed) return
      if (entries.at(-1)?.isIntersecting) release ??= open()
    })
    observer.observe(element)
    return () => {
      disposed = true
      observer.disconnect()
      release?.()
    }
  }, [
    bridge,
    threadId,
    sessionId,
    rolloutId,
    apiBase,
    source.id,
    source.title,
    turnId,
    messageId,
    multiple,
    paused,
  ])

  return (
    <section
      className="my-3 min-w-0 overflow-hidden rounded-xl border bg-card"
      aria-label={source.title}
    >
      <div className="flex items-center gap-2 px-3 py-2 text-detail">
        <ChartNoAxesCombined
          className="size-4 shrink-0 text-muted-foreground"
          aria-hidden
        />
        <span className="truncate font-medium" title={source.title}>
          {source.title}
        </span>
        {bridge ? (
          <button
            type="button"
            aria-label={t(
              paused ? "Restart visualization" : "Stop visualization",
            )}
            title={t(paused ? "Restart visualization" : "Stop visualization")}
            className="ms-auto rounded-md p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
            onClick={() => setStatus(paused ? "loading" : "stopped")}
          >
            {paused ? (
              <RotateCw className="size-4" />
            ) : (
              <Square className="size-3.5" />
            )}
          </button>
        ) : null}
      </div>
      {bridge && !paused ? (
        <div
          ref={slot}
          className="grid h-64 place-items-center text-detail text-muted-foreground"
        >
          {status === "loading" ? (
            <span role="status">{t("Loading visualization…")}</span>
          ) : null}
        </div>
      ) : (
        <div
          role="status"
          className="px-3 pb-3 text-detail text-muted-foreground"
        >
          {t(
            !bridge
              ? "Open in the desktop app to interact."
              : status === "failed"
                ? "Visualization unavailable."
                : "Visualization stopped.",
          )}
        </div>
      )}
    </section>
  )
}
