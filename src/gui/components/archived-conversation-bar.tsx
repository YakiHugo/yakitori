import { LoaderCircle, Square } from "lucide-react"
import { useTranslation } from "../i18n/use-translation.ts"
import { spinActivityIcon } from "./activity-motion.ts"

export function ArchivedConversationBar({
  restoring,
  stopping,
  onRestore,
  onInterrupt,
}: Readonly<{
  restoring: boolean
  stopping: boolean
  onRestore(): void
  onInterrupt?: (() => void) | undefined
}>) {
  const { t } = useTranslation()
  return (
    <div className="mx-auto mb-5 flex w-full max-w-3xl flex-wrap items-center justify-between gap-4 rounded-xl border bg-background px-4 py-3 text-sm">
      <span>{t("This conversation is archived.")}</span>
      <div className="flex min-w-0 items-center gap-2">
        {onInterrupt && (
          <button
            type="button"
            className="inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5"
            disabled={stopping}
            title={t("Interrupt (Esc)")}
            onClick={onInterrupt}
          >
            {stopping ? (
              <LoaderCircle ref={spinActivityIcon} className="size-4" />
            ) : (
              <Square className="size-4" />
            )}
            {stopping ? t("Stopping…") : t("Interrupt")}
          </button>
        )}
        <button
          type="button"
          className="rounded-md bg-primary px-3 py-1.5 text-primary-foreground"
          disabled={restoring}
          onClick={onRestore}
        >
          {t("Restore conversation")}
        </button>
      </div>
    </div>
  )
}
