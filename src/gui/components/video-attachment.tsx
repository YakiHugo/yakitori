import { Play, X } from "lucide-react"
import { useRef, useState } from "react"
import { createPortal } from "react-dom"
import type { VideoAttachment } from "../../protocol/asset-types.ts"
import { attachmentUrl, formatAttachmentBytes } from "../composer-attachments.ts"
import { useTranslation } from "../i18n/use-translation.ts"

export function VideoAttachmentCard({
  attachment,
  apiBase,
  compact,
}: Readonly<{
  attachment: VideoAttachment
  apiBase: string
  compact?: boolean
}>) {
  const { t } = useTranslation()
  const dialog = useRef<HTMLDialogElement>(null)
  const [open, setOpen] = useState(false)
  const [frames, setFrames] = useState(false)
  const source = attachmentUrl(attachment, apiBase)
  const sheet = attachmentUrl(attachment.storyboard, apiBase)
  const seconds = Math.ceil(attachment.durationMs / 1000)
  const duration = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`
  const player = (
    <div className="flex min-w-0 flex-col gap-2">
      {frames ? (
        <img
          src={sheet}
          alt={t("Sampled frames")}
          className="max-h-[65vh] w-full rounded-lg bg-black object-contain"
        />
      ) : (
        <video
          controls
          muted
          playsInline
          preload="metadata"
          aria-label={attachment.name}
          src={source}
          className="max-h-[65vh] w-full rounded-lg bg-black"
        />
      )}
      <div className="flex items-center justify-between gap-3 text-xs">
        <span
          className="truncate text-muted-foreground"
          title={attachment.name}
        >
          {attachment.name} · {duration}
        </span>
        <button
          type="button"
          className="shrink-0 underline underline-offset-2"
          onClick={() => setFrames(!frames)}
        >
          {frames ? t("Original video") : t("Sampled frames")}
        </button>
      </div>
    </div>
  )
  if (!compact) return <div className="w-80 max-w-full p-1">{player}</div>
  return (
    <>
      <button
        type="button"
        aria-label={t("Preview {0}", attachment.name)}
        title={attachment.name}
        onClick={() => {
          setOpen(true)
          dialog.current?.showModal()
        }}
        className="flex h-14 w-full max-w-60 items-center gap-2.5 rounded-xl border bg-muted/60 p-1.5 pr-3 text-left shadow-sm hover:bg-muted"
      >
        <span className="relative grid h-full w-16 shrink-0 place-items-center overflow-hidden rounded-lg bg-black">
          <video
            preload="metadata"
            muted
            playsInline
            src={source}
            tabIndex={-1}
            className="absolute size-full object-cover opacity-80"
          />
          <span className="relative grid size-6 place-items-center rounded-full bg-black/60 text-white">
            <Play className="size-3 fill-current" />
          </span>
        </span>
        <span className="min-w-0">
          <span className="block truncate text-xs font-medium">
            {attachment.name}
          </span>
          <span className="mt-1 block text-[11px] whitespace-nowrap text-muted-foreground">
            {duration} · {formatAttachmentBytes(attachment.sizeBytes)}
          </span>
        </span>
      </button>
      {createPortal(
        <dialog
          ref={dialog}
          aria-label={t("Video attachment {0}", attachment.name)}
          className="m-auto w-[min(90vw,48rem)] rounded-2xl border bg-background p-4 text-foreground shadow-xl backdrop:bg-black/60"
          onClose={() => {
            setOpen(false)
            setFrames(false)
          }}
        >
          {open && (
            <>
              <div className="mb-3 flex items-center justify-between gap-2 text-xs text-muted-foreground">
                <span className="truncate">{attachment.name}</span>
                <button
                  type="button"
                  aria-label={t("Close video preview")}
                  onClick={() => dialog.current?.close()}
                  className="rounded-full p-1 hover:bg-muted"
                >
                  <X size={16} />
                </button>
              </div>
              {player}
            </>
          )}
        </dialog>,
        document.body,
      )}
    </>
  )
}
