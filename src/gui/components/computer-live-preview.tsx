import { translate, useTranslation } from "../i18n/use-translation.ts"
import {
  Circle,
  Maximize2,
  PanelRightOpen,
  Pause,
  PictureInPicture2,
  Play,
  RefreshCw,
  Square,
} from "lucide-react"
import { useEffect, useId, useRef, useState } from "react"
import type {
  ComputerPreviewCatalog,
  ComputerPreviewFrame,
} from "../../protocol/computer-preview.ts"
import { getAppRpcClient } from "../lib/rpc-client.ts"
import { usePreviewRecording } from "../use-preview-recording.ts"
import { floatPicture, supportsComputerPicture } from "./computer-picture.tsx"
import { ImageLightbox } from "./image-lightbox.tsx"
import { Button } from "./ui/button.tsx"
import { Field, FieldGroup, FieldLabel } from "./ui/field.tsx"
import { Select } from "./ui/select.tsx"

function stopPreview(apiBase: string, viewerId: string): void {
  void getAppRpcClient(apiBase)
    .request("computer/preview/stop", { viewerId })
    .catch((cause: unknown) => {
      console.error("Computer preview cleanup failed", cause)
    })
}

export function ComputerLivePreview({
  apiBase,
  active,
  enabled,
  suspended = false,
}: {
  apiBase: string
  active: boolean
  enabled: boolean
  suspended?: boolean
}) {
  const { locale, t } = useTranslation()
  const labelId = useId()
  const [visible, setVisible] = useState(document.visibilityState === "visible")
  const [targets, setTargets] = useState<ComputerPreviewCatalog["targets"]>([])
  const [viewerId, setViewerId] = useState<string>()
  const [selectedId, setSelectedId] = useState("")
  const selected = useRef("")
  const generation = useRef(0)
  const [loading, setLoading] = useState(false)
  const [pending, setPending] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const [running, setRunning] = useState(false)
  const [error, setError] = useState<string>()
  const [frame, setFrame] = useState<{
    viewerId: string
    targetId: string
    value: ComputerPreviewFrame
  }>()
  const [enlarged, setEnlarged] = useState(false)
  const available = active && visible && enabled && !suspended
  const selection = targets.find((entry) => entry.id === selectedId)
  const target = selection?.target
  const canFloat = target?.scope === "window" && supportsComputerPicture()
  const image =
    available && frame?.targetId === selectedId && frame.viewerId === viewerId
      ? frame.value
      : undefined
  const recording = usePreviewRecording(
    image,
    available && running,
    `${viewerId}/${selectedId}`,
  )

  useEffect(() => {
    const update = () => setVisible(document.visibilityState === "visible")
    document.addEventListener("visibilitychange", update)
    return () => document.removeEventListener("visibilitychange", update)
  }, [])

  useEffect(() => {
    if (!enabled || suspended) setRunning(false)
  }, [enabled, suspended])

  useEffect(() => {
    // Each visible lifetime owns an identity. Late cleanup from a hidden panel
    // must never stop a newly opened viewer on the same RPC connection.
    setFrame(undefined)
    setViewerId(undefined)
    setLoading(false)
    setPending(false)
    if (!available) return
    const id = `preview_${refresh}_${crypto.randomUUID()}`
    let stopped = false
    setViewerId(id)
    setLoading(true)
    setError(undefined)
    void getAppRpcClient(apiBase)
      .request("computer/preview/catalog", { viewerId: id })
      .then((catalog) => {
        if (stopped) return
        setTargets(catalog.targets)
        const previous = selected.current
        if (
          previous &&
          !catalog.targets.some((entry) => entry.id === previous)
        ) {
          selected.current = ""
          setSelectedId("")
          setRunning(false)
          setError(
            translate(
              "The preview target closed or restarted. Choose a target again.",
            ),
          )
        } else {
          const window = catalog.targets.find(
            (entry) => entry.target.scope === "window",
          )
          const next = previous || window?.id || catalog.targets[0]?.id || ""
          selected.current = next
          setSelectedId(next)
        }
      })
      .catch((cause: unknown) => {
        if (!stopped) {
          setError(cause instanceof Error ? cause.message : String(cause))
          setRunning(false)
        }
      })
      .finally(() => {
        if (!stopped) setLoading(false)
      })
    return () => {
      stopped = true
      generation.current++
      stopPreview(apiBase, id)
    }
  }, [apiBase, available, refresh])

  useEffect(() => {
    if (!available || !running || loading || !viewerId || !target) return
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const epoch = ++generation.current
    const capture = async () => {
      if (stopped || generation.current !== epoch) return
      setPending(true)
      let completed = false
      try {
        const value = await getAppRpcClient(apiBase).request(
          "computer/preview/capture",
          { viewerId, target },
        )
        if (!stopped && generation.current === epoch) {
          setFrame({ viewerId, targetId: selectedId, value })
          setError(undefined)
          completed = true
        }
      } catch (cause) {
        if (!stopped && generation.current === epoch) {
          setError(cause instanceof Error ? cause.message : String(cause))
          setRunning(false)
        }
      } finally {
        if (!stopped && generation.current === epoch) {
          setPending(false)
          // Bound capture CPU and RPC bandwidth, with no overlapping frames or
          // timer catch-up after a slow native capture. This is not a frame quota.
          if (completed)
            timer = setTimeout(() => {
              void capture()
            }, 750)
        }
      }
    }
    void capture()
    return () => {
      stopped = true
      clearTimeout(timer)
      if (generation.current === epoch) generation.current++
      stopPreview(apiBase, viewerId)
    }
  }, [apiBase, available, running, loading, viewerId, target, selectedId])

  if (!enabled || suspended) return null
  const pointer = image?.pointer
  const pointerVisible =
    image &&
    pointer &&
    pointer.x >= image.frame.x &&
    pointer.y >= image.frame.y &&
    pointer.x < image.frame.x + image.frame.width &&
    pointer.y < image.frame.y + image.frame.height
  return (
    <section
      aria-label={t("Live computer preview")}
      className="flex flex-col gap-3"
    >
      <FieldGroup>
        <Field data-invalid={error !== undefined}>
          <FieldLabel htmlFor={labelId}>{t("Preview target")}</FieldLabel>
          <Select
            id={labelId}
            aria-invalid={error !== undefined}
            value={selectedId}
            disabled={loading || pending}
            options={targets.map((entry) => ({
              value: entry.id,
              label: entry.label,
            }))}
            placeholder={loading ? t("Finding windows…") : t("Choose a target")}
            onValueChange={(id) => {
              generation.current++
              selected.current = id
              setSelectedId(id)
              setFrame(undefined)
              setError(undefined)
            }}
          />
          {error && (
            <p role="alert" className="text-xs text-destructive">
              {error}
            </p>
          )}
        </Field>
        <div className="flex flex-wrap items-center gap-2">
          {canFloat && selection && (
            <Button
              size="sm"
              disabled={loading || !available}
              onClick={() =>
                void floatPicture({
                  apiBase,
                  subject: { target, app: selection.label },
                })
              }
            >
              <PictureInPicture2 />
              {t("Open picture-in-picture")}
            </Button>
          )}
          <Button
            variant={canFloat && !running ? "ghost" : "outline"}
            size={canFloat && !running ? "icon-sm" : "sm"}
            aria-label={running ? t("Stop preview") : t("Start preview")}
            title={running ? t("Stop preview") : t("Preview in panel")}
            disabled={loading || !target || !available}
            onClick={() => {
              generation.current++
              setPending(false)
              setRunning((value) => !value)
            }}
          >
            {running ? (
              <Pause data-icon="inline-start" />
            ) : canFloat ? (
              <PanelRightOpen />
            ) : (
              <Play data-icon="inline-start" />
            )}
            {running ? t("Stop preview") : !canFloat && t("Start preview")}
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={t("Refresh preview targets")}
            disabled={running || loading}
            onClick={() => setRefresh((value) => value + 1)}
          >
            <RefreshCw />
          </Button>
          {(running || image) && (
            <span role="status" className="text-xs text-muted-foreground">
              {running && available
                ? pending
                  ? t("Updating…")
                  : t("Live")
                : image
                  ? t("Paused")
                  : t("Stopped")}
            </span>
          )}
        </div>
      </FieldGroup>
      {image && (
        <>
          <div
            className="relative mx-auto"
            style={{
              width: `min(100%, ${image.width * Math.min(1, 288 / image.height)}px)`,
              aspectRatio: `${image.width}/${image.height}`,
            }}
          >
            <Button
              variant="ghost"
              className="block h-full w-full p-0"
              aria-label={t("Enlarge live computer preview")}
              onClick={() => setEnlarged(true)}
            >
              <img
                src={image.dataUrl}
                alt={t("Live computer preview")}
                className="size-full rounded border object-contain"
              />
            </Button>
            {pointerVisible && (
              <span
                role="img"
                aria-label={t("Pointer position")}
                className="pointer-events-none absolute size-3 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-primary bg-background shadow"
                style={{
                  left: `${((pointer.x - image.frame.x) / image.frame.width) * 100}%`,
                  top: `${((pointer.y - image.frame.y) / image.frame.height) * 100}%`,
                }}
              />
            )}
          </div>
          <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
            <time dateTime={image.receivedAt}>
              {t("Updated")}{" "}
              {new Date(image.receivedAt).toLocaleTimeString(locale)}
            </time>
            <Maximize2 size={12} aria-hidden="true" />
          </div>
        </>
      )}
      {enlarged && image && (
        <ImageLightbox
          src={image.dataUrl}
          name="Live computer preview"
          onClose={() => setEnlarged(false)}
        />
      )}
      {(image || recording.recording || recording.clip || recording.error) && (
        <div className="space-y-3 border-t pt-3">
          <Button
            variant="outline"
            size="sm"
            disabled={
              !recording.recording && (!image || !running || !available)
            }
            onClick={recording.recording ? recording.stop : recording.start}
          >
            {recording.recording ? (
              <Square data-icon="inline-start" />
            ) : (
              <Circle data-icon="inline-start" />
            )}
            {recording.recording ? t("Stop recording") : t("Record preview")}
          </Button>
          <p className="text-xs text-muted-foreground">
            {t(
              "Recording stops when this preview stops, hides, or changes target.",
            )}
          </p>
          {recording.error && (
            <p role="alert" className="text-xs text-destructive">
              {recording.error}
            </p>
          )}
          {recording.notice && (
            <p role="status" className="text-xs text-muted-foreground">
              {recording.notice}
            </p>
          )}
          {recording.clip && (
            <>
              <video
                aria-label={t("Recorded computer preview")}
                src={recording.clip.url}
                controls
                muted
                preload="auto"
                className="w-full rounded border"
              />
              <Button variant="outline" size="sm" asChild>
                <a href={recording.clip.url} download={recording.clip.name}>
                  {t("Save recording")}
                </a>
              </Button>
            </>
          )}
        </div>
      )}
    </section>
  )
}
