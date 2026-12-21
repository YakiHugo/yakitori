import { AlertCircle, CircleX, Info, LoaderCircle, X } from "lucide-react"
import { useEffect, useRef } from "react"
import { useTranslation } from "../i18n/use-translation.ts"
import type { NoticeTone } from "../store/notice-store.ts"
import { spinActivityIcon } from "./activity-motion.ts"

export type NoticeAction = Readonly<{
  label: string
  kind?: "button" | "link"
  disabled?: boolean
  title?: string
  onClick(): void
}>

export type NoticeItem = Readonly<{
  id: string
  tone: NoticeTone
  role?: "alert" | "status"
  spinning?: boolean
  message: string
  detail?: string
  action?: NoticeAction
  dismissLabel?: string
  dismissTitle?: string
  onDismiss?: () => void
  onMouseEnter?: () => void
  onMouseLeave?: () => void
}>

function NoticeIcon({
  tone,
  spinning,
}: Readonly<{ tone: NoticeTone; spinning?: boolean | undefined }>) {
  if (spinning) {
    return (
      <LoaderCircle
        aria-hidden="true"
        ref={spinActivityIcon}
        className="size-3.5"
      />
    )
  }
  if (tone === "warning")
    return <AlertCircle aria-hidden="true" className="size-3.5" />
  if (tone === "error")
    return <CircleX aria-hidden="true" className="size-3.5" />
  return <Info aria-hidden="true" className="size-3.5" />
}

export function NoticeRow({ item }: Readonly<{ item: NoticeItem }>) {
  const { t } = useTranslation()
  const role =
    item.role ??
    (item.tone === "error" || item.tone === "warning" ? "alert" : "status")
  return (
    <div className="notice-row" data-tone={item.tone} role={role}>
      <div className="notice-row-main">
        <span className="notice-row-icon">
          <NoticeIcon tone={item.tone} spinning={item.spinning} />
        </span>
        <div className="notice-row-copy">
          {item.detail ? (
            <p className="notice-row-detail">{item.detail}</p>
          ) : null}
          <p className="notice-row-text" title={item.message}>
            {item.message}
          </p>
        </div>
      </div>
      {(item.action || item.onDismiss) && (
        <div className="notice-row-actions">
          {item.action && (
            <button
              type="button"
              disabled={item.action.disabled}
              title={item.action.title}
              className={
                item.action.kind === "button"
                  ? "notice-row-btn"
                  : "notice-row-link"
              }
              onClick={item.action.onClick}
            >
              {item.action.label}
            </button>
          )}
          {item.onDismiss && (
            <button
              type="button"
              className="notice-row-dismiss"
              aria-label={item.dismissLabel ?? t("Dismiss")}
              title={item.dismissTitle ?? item.dismissLabel ?? t("Dismiss")}
              onClick={item.onDismiss}
            >
              <X aria-hidden="true" className="size-3" />
            </button>
          )}
        </div>
      )}
    </div>
  )
}

export function ComposerNoticeTray({
  items,
  detached = false,
  embedded = false,
}: Readonly<{
  items: readonly NoticeItem[]
  detached?: boolean
  embedded?: boolean
}>) {
  const { t } = useTranslation()
  if (items.length === 0) return null
  return (
    <section
      className="composer-notice-tray"
      data-detached={detached ? "true" : "false"}
      data-embedded={embedded ? "true" : undefined}
      aria-label={t("Input notices")}
    >
      {items.map((item) => (
        <NoticeRow key={item.id} item={item} />
      ))}
    </section>
  )
}

function CornerNoticeCard({ item }: Readonly<{ item: NoticeItem }>) {
  const ref = useRef<HTMLDivElement>(null)
  const { onMouseEnter, onMouseLeave } = item
  useEffect(() => {
    const node = ref.current
    if (!node || (!onMouseEnter && !onMouseLeave)) return
    const pause = () => onMouseEnter?.()
    const resume = () => onMouseLeave?.()
    node.addEventListener("pointerenter", pause)
    node.addEventListener("pointerleave", resume)
    node.addEventListener("focusin", pause)
    node.addEventListener("focusout", resume)
    return () => {
      node.removeEventListener("pointerenter", pause)
      node.removeEventListener("pointerleave", resume)
      node.removeEventListener("focusin", pause)
      node.removeEventListener("focusout", resume)
    }
  }, [onMouseEnter, onMouseLeave])
  return (
    <div ref={ref} className="corner-notice-card">
      <NoticeRow item={item} />
    </div>
  )
}

export function CornerNoticeStack({
  items,
}: Readonly<{
  items: readonly NoticeItem[]
}>) {
  const { t } = useTranslation()
  if (items.length === 0) return null
  return (
    <section
      className="corner-notice-stack"
      aria-label={t("System notices")}
    >
      {items.map((item) => (
        <CornerNoticeCard key={item.id} item={item} />
      ))}
    </section>
  )
}
