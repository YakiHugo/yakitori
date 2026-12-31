import { FileAudio, FileVideo, RotateCw } from "lucide-react"
import { type ReactNode, useEffect, useRef, useState } from "react"
import { useTranslation } from "../i18n/use-translation.ts"
import {
  type ResolvedAssetUrl,
  resolveAssetAccess,
} from "../lib/asset-access.ts"

export function WorkspaceMediaPlayer({
  apiBase,
  cwd,
  path,
  active,
  video,
  revision,
  fallbackActions,
}: Readonly<{
  apiBase: string
  cwd: string
  path: string
  active: boolean
  video: boolean
  revision: string
  fallbackActions: ReactNode
}>) {
  const { t } = useTranslation()
  const [asset, setAsset] = useState<ResolvedAssetUrl | "failed">()
  const [attempt, setAttempt] = useState(0)
  const player = useRef<HTMLMediaElement>(null)
  const resume = useRef<{ revision: string; time: number }>(undefined)

  // A fresh grant has a new URL even for the same file. Replacing a working
  // source on every window focus would rewind the player.
  // biome-ignore lint/correctness/useExhaustiveDependencies: revision and attempt trigger revalidation.
  useEffect(() => {
    if (!active) {
      player.current?.pause()
      return
    }
    let current = true
    void resolveAssetAccess(
      apiBase,
      { kind: "workspace-media", cwd, path },
      { forceRefresh: true },
    ).then(
      (next) => {
        if (!current) return
        setAsset((previous) =>
          previous !== "failed" && previous?.revision === next.revision
            ? previous
            : next,
        )
      },
      () => {
        if (current) setAsset("failed")
      },
    )
    return () => {
      current = false
    }
  }, [active, apiBase, cwd, path, revision, attempt])

  useEffect(() => {
    const element = player.current
    if (!element || !asset || asset === "failed") return
    const pauseIfHidden = () => {
      if (document.hidden && document.fullscreenElement !== element)
        element.pause()
    }
    document.addEventListener("visibilitychange", pauseIfHidden)
    return () => {
      document.removeEventListener("visibilitychange", pauseIfHidden)
      if (element.isConnected) return
      element.pause()
      element.removeAttribute("src")
      element.load()
    }
  }, [asset])

  if (asset === "failed") {
    const Icon = video ? FileVideo : FileAudio
    return (
      <div className="file-preview-empty">
        <Icon size={28} aria-hidden="true" />
        <strong role="alert">
          {video
            ? t("Could not play this video.")
            : t("Could not play this audio.")}
        </strong>
        <div className="flex flex-wrap justify-center gap-2">
          {fallbackActions}
          <button
            type="button"
            className="workspace-empty-action"
            onClick={() => {
              setAsset(undefined)
              setAttempt((value) => value + 1)
            }}
          >
            <RotateCw size={13} aria-hidden="true" />
            {t("Retry")}
          </button>
        </div>
      </div>
    )
  }
  if (!asset)
    return (
      <p role="status" className="px-4 py-3 text-muted-foreground">
        {t("Loading file…")}
      </p>
    )

  const Player = video ? "video" : "audio"
  return (
    <div className="flex h-full items-center justify-center px-3 pb-2">
      <Player
        key={asset.url}
        ref={(element) => {
          player.current = element
        }}
        aria-label={path.split("/").at(-1)}
        controls
        playsInline
        preload="metadata"
        className={
          video
            ? "max-h-full w-full rounded-md bg-black object-contain"
            : "w-full max-w-xl"
        }
        src={asset.url}
        onLoadedMetadata={({ currentTarget }) => {
          if (
            resume.current?.revision === asset.revision &&
            resume.current.time > 0
          )
            currentTarget.currentTime = resume.current.time
        }}
        onLoadedData={() => {
          resume.current = undefined
        }}
        onError={({ currentTarget }) => {
          // A seek after the grant expires can fail even after successful
          // playback. Try a fresh URL once, keeping position only on this revision.
          if (
            !resume.current &&
            currentTarget.error?.code !== MediaError.MEDIA_ERR_DECODE
          ) {
            resume.current = {
              revision: asset.revision,
              time: currentTarget.currentTime,
            }
            setAsset(undefined)
            setAttempt((value) => value + 1)
          } else {
            setAsset("failed")
          }
        }}
      />
    </div>
  )
}
