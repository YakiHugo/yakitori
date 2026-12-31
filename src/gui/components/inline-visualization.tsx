import { RotateCw, Square } from "lucide-react"
import { useLayoutEffect, useRef, useState } from "react"
import type { VisualizationReference } from "../../protocol/visualization.ts"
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

// The transcript extends behind the composer. Account for its opaque area
// when deciding whether a card can receive input, never for positioning it.
function observeCard(
  element: HTMLElement,
  viewport: HTMLElement,
  visible: (value: boolean) => void,
  release: () => void,
) {
  const dock = viewport
    .closest("[data-conversation-pane]")
    ?.querySelector<HTMLElement>(".conversation-dock")
  let observer: IntersectionObserver | undefined
  let nearby: IntersectionObserver | undefined
  let height: number | undefined
  let inset: number | undefined
  const resize = () => {
    if (inset !== (dock?.offsetHeight ?? 0)) {
      inset = dock?.offsetHeight ?? 0
      observer?.disconnect()
      observer = new IntersectionObserver(
        (entries) => visible(!!entries.at(-1)?.isIntersecting),
        { root: viewport, rootMargin: `0px 0px -${inset}px` },
      )
      observer.observe(element)
    }
    if (height !== viewport.clientHeight) {
      height = viewport.clientHeight
      nearby?.disconnect()
      nearby = new IntersectionObserver(
        (entries) => {
          if (!entries.at(-1)?.isIntersecting) release()
        },
        { root: viewport, rootMargin: `${height}px 0px` },
      )
      nearby.observe(element)
    }
  }
  const sizes = new ResizeObserver(resize)
  sizes.observe(viewport)
  if (dock) sizes.observe(dock)
  resize()
  return () => {
    sizes.disconnect()
    observer?.disconnect()
    nearby?.disconnect()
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
    if (!bridge || !sessionId || !rolloutId || !element || !viewport || paused)
      return
    const request = { sessionId, rolloutId, turnId, id: source.id }
    const scope = { apiBase, threadId, sessionId, rolloutId }
    let active: ReturnType<typeof open> | undefined
    let intersecting = false
    let disposed = false
    const open = () => {
      const id = crypto.randomUUID()
      let current = true
      let requested = false
      const guest = document.createElement("webview")
      guest.className = "absolute inset-0 h-full w-full min-h-0 min-w-0"
      guest.style.visibility = "hidden"
      let connection: ReturnType<typeof connectVisualization> | undefined
      const fail = () => {
        if (!current) return
        connection?.disconnect()
        reconcileVisualizationSelection(scope, source.id)
        setStatus("failed")
      }
      // A rejected attachment has no guest to report failure over IPC.
      guest.addEventListener("destroyed", fail)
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
            guest.style.visibility = "visible"
            break
          case "wheel":
            viewport.dispatchEvent(
              new WheelEvent("wheel", { deltaY: event.value, bubbles: true }),
            )
            viewport.scrollBy(0, event.value)
            break
        }
      })
      const update = () => {
        if (!current || !guest.isConnected) return
        const visible = intersecting && !document.hidden
        if (!visible && document.activeElement === guest) {
          if (!viewport.hasAttribute("tabindex")) viewport.tabIndex = -1
          viewport.focus({ preventScroll: true })
        }
        guest.inert = !visible
        bridge.update(
          id,
          visible,
          document.documentElement.classList.contains("dark"),
        )
      }
      const theme = new MutationObserver(update)
      theme.observe(document.documentElement, { attributeFilter: ["class"] })
      window.addEventListener("resize", update)
      setStatus("loading")
      void getAppRpcClient(apiBase)
        .request("session/visualization/read", request)
        .then(async ({ html, state }) => {
          if (!current) return
          requested = true
          const { partition, src } = await bridge.mount(id, html)
          if (!current) return
          guest.setAttribute("partition", partition)
          guest.setAttribute("src", src)
          element.append(guest)
          update()
          connection = connectVisualization(
            apiBase,
            request,
            state,
            (snapshot, summary) => {
              reconcileVisualizationSelection(scope, source.id, {
                revision: snapshot.revision,
                modelContent: summary,
              })
              bridge.restore(id, snapshot)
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
        })
        .catch(fail)
      return {
        update,
        close() {
          current = false
          theme.disconnect()
          window.removeEventListener("resize", update)
          connection?.disconnect()
          unsubscribe()
          if (requested) bridge.close(id)
          guest.remove()
        },
      }
    }
    // Only fetch visible cards. Retain one viewport on either side for
    // short scroll reversals, keeping the measured slot height on release.
    const visibility = () => {
      if (disposed) return
      if (intersecting && !document.hidden) active ??= open()
      active?.update()
    }
    const disconnect = observeCard(
      element,
      viewport,
      (value) => {
        intersecting = value
        visibility()
      },
      () => {
        intersecting = false
        active?.close()
        active = undefined
      },
    )
    document.addEventListener("visibilitychange", visibility)
    return () => {
      disposed = true
      document.removeEventListener("visibilitychange", visibility)
      disconnect()
      active?.close()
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
      <div className="flex items-center gap-2 px-4 pt-2 pb-1 text-caption text-muted-foreground">
        <span className="truncate" title={source.title}>
          {source.title}
        </span>
        {bridge ? (
          <button
            type="button"
            aria-label={t(
              paused ? "Restart visualization" : "Stop visualization",
            )}
            title={t(paused ? "Restart visualization" : "Stop visualization")}
            className="ms-auto -me-1 grid size-6 shrink-0 place-items-center rounded-md hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => setStatus(paused ? "loading" : "stopped")}
          >
            {paused ? (
              <RotateCw className="size-3.5" />
            ) : (
              <Square className="size-3" />
            )}
          </button>
        ) : null}
      </div>
      {/* The measured inline height belongs to the guest, never its status. */}
      {bridge && !paused ? (
        <div
          key="guest"
          ref={slot}
          className="relative grid h-64 place-items-center text-detail text-muted-foreground"
        >
          {status === "loading" ? (
            <span role="status">{t("Loading visualization…")}</span>
          ) : null}
        </div>
      ) : (
        <div
          role="status"
          className="px-4 pb-3 text-detail text-muted-foreground"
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
