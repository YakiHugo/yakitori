import { FileText } from "lucide-react"
import { useState } from "react"
import type { PdfAttachment } from "../../protocol/asset-types.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { openUrlTarget } from "../lib/open-resource.ts"
import { rolloutAssetUrl } from "../rollout-asset-url.ts"

function formatAttachmentBytes(sizeBytes: number): string {
  if (sizeBytes < 1024) return `${sizeBytes} B`
  if (sizeBytes < 1024 * 1024) return `${(sizeBytes / 1024).toFixed(1)} KB`
  if (sizeBytes < 1024 * 1024 * 1024)
    return `${(sizeBytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(sizeBytes / (1024 * 1024 * 1024)).toFixed(1)} GB`
}

export async function openPdfAttachment(
  attachment: PdfAttachment,
  apiBase: string,
): Promise<void> {
  const url = rolloutAssetUrl(attachment.file, apiBase)
  if (url === undefined) throw new Error("PDF asset reference is invalid.")
  await openUrlTarget({ kind: "url", url })
}

export function PdfAttachmentCard({
  attachment,
  apiBase,
  compact = false,
  onError,
}: Readonly<{
  attachment: PdfAttachment
  apiBase: string
  compact?: boolean
  onError?: (error: string | undefined) => void
}>) {
  const { t } = useTranslation()
  const [error, setError] = useState<string>()
  const url = rolloutAssetUrl(attachment.file, apiBase)
  const downloadUrl = url === undefined ? undefined : new URL(url)
  downloadUrl?.searchParams.set("download", attachment.name)
  const reportError = (message: string | undefined) => {
    setError(message)
    onError?.(message)
  }
  const activate = () => {
    reportError(undefined)
    if (url === undefined) {
      reportError("PDF asset reference is invalid.")
      return
    }
    void openUrlTarget({ kind: "url", url }).catch((reason: unknown) => {
      reportError(
        reason instanceof Error ? reason.message : t("Could not open PDF."),
      )
    })
  }
  if (compact) {
    return (
      <button
        type="button"
        aria-label={t("PDF attachment {0}", attachment.name)}
        title={`${attachment.name} · ${t("Open PDF")}`}
        onClick={activate}
        className="flex h-14 max-w-60 items-center gap-2.5 rounded-xl border bg-muted/60 pr-3 pl-2.5 text-left shadow-sm transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span
          aria-hidden="true"
          className="grid size-8 shrink-0 place-items-center rounded-lg bg-destructive/15 text-destructive"
        >
          <FileText className="size-4" />
        </span>
        <span className="min-w-0">
          <span className="block truncate text-xs font-medium leading-4 text-foreground">
            {attachment.name}
          </span>
          <span className="mt-0.5 block truncate text-[11px] leading-4 text-muted-foreground">
            PDF · {formatAttachmentBytes(attachment.sizeBytes)}
          </span>
        </span>
      </button>
    )
  }
  return (
    <section
      aria-label={t("PDF attachment {0}", attachment.name)}
      className="rounded-lg border p-3 text-sm"
    >
      <p className="break-words font-medium">{attachment.name}</p>
      <p className="text-xs text-muted-foreground">
        PDF · {new Intl.NumberFormat().format(attachment.sizeBytes)} bytes
      </p>
      <div className="mt-2 flex gap-3">
        <button
          type="button"
          className="underline underline-offset-2"
          onClick={activate}
        >
          {t("Open PDF")}
        </button>
        {downloadUrl === undefined ? (
          <span>{t("Download unavailable")}</span>
        ) : (
          <a
            className="underline underline-offset-2"
            href={downloadUrl.toString()}
            download={attachment.name}
          >
            {t("Download PDF")}
          </a>
        )}
      </div>
      {error === undefined ? null : (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
    </section>
  )
}
