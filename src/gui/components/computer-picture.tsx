import {
  Maximize2,
  Minimize2,
  PanelRightOpen,
  PictureInPicture2,
  X,
} from "lucide-react"
import { useEffect, useState } from "react"
import { createPortal } from "react-dom"
import { create } from "zustand"
import type {
  ComputerFollowResult,
  ComputerPreviewTurn,
  ComputerPreviewWindow,
} from "../../protocol/computer-preview.ts"
import { computerPictureSizes } from "../../protocol/preferences.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { getAppRpcClient } from "../lib/rpc-client.ts"
import { usePreferencesStore } from "../store/preferences-store.ts"
import {
  selectWorkspacePresentation,
  useWorkspaceStore,
} from "../store/workspace-store.ts"
import styles from "./computer-picture.css?inline"

type PictureSource = Readonly<{
  apiBase: string
  subject: ComputerPreviewTurn | ComputerPreviewWindow
}>

type Picture = Readonly<{
  source: PictureSource
  destination: Window | string
  blocked?: boolean
}>

// One viewer for the whole workbench, independent of virtualized transcripts.
// A docked viewer belongs to the exact tab that received it.
export const useComputerPicture = create<{ picture: Picture | undefined }>(
  () => ({ picture: undefined }),
)

function setPicture(picture: Picture | undefined) {
  const previous = useComputerPicture.getState().picture?.destination
  useComputerPicture.setState({ picture })
  if (
    previous &&
    typeof previous !== "string" &&
    previous !== picture?.destination
  )
    previous.close()
}

export function dockPicture(source: PictureSource, blocked = false) {
  const destination = useWorkspaceStore.getState().addTab("computer")
  setPicture({ source, destination, blocked })
  if (window.yakitoriDesktop) void window.yakitoriDesktop.focusWindow()
  else window.focus()
}

export function supportsComputerPicture() {
  return Boolean(window.yakitoriDesktop || window.documentPictureInPicture)
}

const { small: smallPicture, large: largePicture } = computerPictureSizes
// Browsers can clamp the requested size to the display's work area.
const largeThreshold = (smallPicture.width + largePicture.width) / 2

async function openPictureWindow(): Promise<Window> {
  const large = usePreferencesStore.getState().computerPictureSize === "large"
  if (!window.yakitoriDesktop && window.documentPictureInPicture)
    return window.documentPictureInPicture.requestWindow({
      ...(large ? largePicture : smallPicture),
      preferInitialWindowPlacement: true,
    })
  const url = new URL("/computer-picture.html", location.origin).href
  const popup = window.open(
    url,
    large ? "yakitori-computer-picture-large" : "yakitori-computer-picture",
  )
  if (!popup) throw new Error("Computer picture window was blocked.")
  // window.open initially returns an about:blank document, which navigation
  // replaces. Mount only into the final, same-origin, script-free document.
  while (!popup.closed && (popup.document.URL !== url || !popup.document.body))
    await new Promise(requestAnimationFrame)
  return popup
}

let opening: Promise<Window> | undefined

export async function floatPicture(source: PictureSource) {
  const previous = useComputerPicture.getState().picture?.destination
  if (previous && typeof previous !== "string" && !previous.closed) {
    setPicture({ source, destination: previous })
    return
  }
  if (opening) return
  try {
    opening = openPictureWindow()
    const popup = await opening
    if (popup.closed) return
    popup.document.body.style.margin = "0"
    popup.addEventListener(
      "pagehide",
      () => {
        if (useComputerPicture.getState().picture?.destination === popup)
          setPicture(undefined)
      },
      { once: true },
    )
    setPicture({ source, destination: popup })
  } catch (cause) {
    console.error("Could not open computer picture", cause)
    dockPicture(source, true)
  } finally {
    opening = undefined
  }
}

export function ComputerPictureHost() {
  const picture = useComputerPicture((state) => state.picture)
  const activeTab = useWorkspaceStore((state) => {
    const current = selectWorkspacePresentation(state)
    return current.open ? current.activeId : undefined
  })
  useEffect(() => {
    if (!picture) return
    if (
      typeof picture.destination === "string" &&
      activeTab !== picture.destination
    ) {
      setPicture(undefined)
      return
    }
    const rpc = getAppRpcClient(picture.source.apiBase)
    return rpc.subscribeToComputerStatusChanges((status) => {
      if (!status.connected) setPicture(undefined)
    })
  }, [activeTab, picture])
  if (!picture || typeof picture.destination === "string") return null
  return createPortal(
    <ComputerPictureViewer picture={picture} />,
    picture.destination.document.body,
  )
}

export function ComputerPictureViewer({ picture }: { picture: Picture }) {
  const { t, locale } = useTranslation()
  const { source, destination } = picture
  const floating = typeof destination !== "string"
  const owner = floating ? destination : window
  const [large, setLarge] = useState(owner.innerWidth >= largeThreshold)
  const [visible, setVisible] = useState(
    owner.document.visibilityState === "visible",
  )
  const [value, setValue] = useState<{
    source: PictureSource
    result?: ComputerFollowResult
    error?: string
  }>()
  const frame = value?.source === source ? value.result : undefined
  const error = value?.source === source ? value.error : undefined
  const title = t("Computer preview")
  useEffect(() => {
    if (floating) {
      owner.document.title = title
      owner.document.documentElement.lang = locale
      const resize = () => setLarge(owner.innerWidth >= largeThreshold)
      owner.addEventListener("resize", resize)
      return () => owner.removeEventListener("resize", resize)
    }
  }, [owner, floating, locale, title])
  useEffect(() => {
    const doc = owner.document
    const update = () => setVisible(doc.visibilityState === "visible")
    doc.addEventListener("visibilitychange", update)
    return () => doc.removeEventListener("visibilitychange", update)
  }, [owner])
  useEffect(() => {
    if (!visible) {
      setValue(undefined)
      return
    }
    const rpc = getAppRpcClient(source.apiBase)
    const { subject } = source
    const viewerId = `picture_${crypto.randomUUID()}`
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const capture = async () => {
      if (stopped) return
      if (owner.closed) {
        setPicture(undefined)
        return
      }
      try {
        const result: ComputerFollowResult =
          "turnId" in subject
            ? await rpc.request("computer/preview/follow", {
                viewerId,
                ...subject,
              })
            : {
                state: "ready",
                app: subject.app,
                frame: await rpc.request("computer/preview/capture", {
                  viewerId,
                  target: subject.target,
                }),
              }
        if (stopped || useComputerPicture.getState().picture !== picture) return
        if (result.state === "ended") {
          setPicture(undefined)
          return
        }
        setValue({ source, result })
        timer = setTimeout(capture, 750)
      } catch (cause) {
        if (!stopped)
          setValue({
            source,
            error: cause instanceof Error ? cause.message : String(cause),
          })
      }
    }
    void capture()
    return () => {
      stopped = true
      clearTimeout(timer)
      void rpc
        .request("computer/preview/stop", { viewerId })
        .catch((cause: unknown) => {
          console.error("Computer picture cleanup failed", cause)
        })
    }
  }, [source, owner, visible, picture])
  const action = floating
    ? t("Show in computer panel")
    : t("Open picture-in-picture")
  const close = t("Hide preview")
  const resizeLabel = large
    ? t("Shrink picture-in-picture")
    : t("Enlarge picture-in-picture")
  const live = frame?.state === "ready"
  return (
    <section
      className="computer-picture"
      data-floating={floating}
      aria-label={title}
    >
      <style>{styles}</style>
      <header>
        <span className="computer-picture-dot" data-live={live} />
        <strong>{(live && frame.app) || title}</strong>
        {live && "turnId" in source.subject && (
          <small>{t("Following Mate")}</small>
        )}
        {floating && (
          <button
            type="button"
            aria-label={resizeLabel}
            title={resizeLabel}
            onClick={() => {
              const size = large ? smallPicture : largePicture
              // A browser may add a title bar outside the preview viewport.
              owner.resizeBy(
                size.width - owner.innerWidth,
                size.height - owner.innerHeight,
              )
            }}
          >
            {large ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
          </button>
        )}
        {(floating || supportsComputerPicture()) && (
          <button
            type="button"
            aria-label={action}
            title={action}
            onClick={() =>
              floating ? dockPicture(source) : void floatPicture(source)
            }
          >
            {floating ? (
              <PanelRightOpen size={15} />
            ) : (
              <PictureInPicture2 size={16} />
            )}
          </button>
        )}
        <button
          type="button"
          aria-label={close}
          title={close}
          onClick={() => setPicture(undefined)}
        >
          <X size={16} />
        </button>
      </header>
      {live ? (
        <img
          draggable={false}
          alt={t("Live computer preview")}
          src={frame.frame.dataUrl}
        />
      ) : (
        <p role="status">
          {error ??
            (frame
              ? t("Waiting for Mate to select a window…")
              : t("Loading preview…"))}
        </p>
      )}
    </section>
  )
}
