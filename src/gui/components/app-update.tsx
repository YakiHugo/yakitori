import {
  ArrowDownToLine,
  LoaderCircle,
  RotateCw,
  TriangleAlert,
} from "lucide-react"
import { useEffect, useId, useRef, useState } from "react"
import { createPortal } from "react-dom"
import type { DesktopUpdateState } from "../../protocol/desktop-update.ts"
import { translate, useTranslation } from "../i18n/use-translation.ts"
import { isUnmodifiedEscape } from "../lib/escape-key.ts"
import { spinActivityIcon, sweepActivityBar } from "./activity-motion.ts"
import "../styles/app-update.css"

type UpdateAction = "getState" | "check" | "build" | "install"
type TransportError = { message: string; retry: UpdateAction }

export function AppUpdate({
  sidebarTarget,
}: Readonly<{ sidebarTarget?: HTMLElement | null }>) {
  const { t } = useTranslation()
  const bridge = window.yakitoriDesktop?.updates
  const [state, setState] = useState<DesktopUpdateState>()
  const [error, setError] = useState<TransportError>()
  const [pending, setPending] = useState<UpdateAction>()
  const [open, setOpen] = useState(false)
  const revision = useRef(0)
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const titleId = useId()

  useEffect(() => {
    if (!bridge) return
    let active = true
    const unsubscribe = bridge.onState((next) => {
      revision.current += 1
      setState(next)
      setError(undefined)
    })
    const requestedRevision = revision.current
    void bridge.getState().then(
      (next) => {
        if (active && revision.current === requestedRevision) setState(next)
      },
      (failure: unknown) => {
        if (active && revision.current === requestedRevision)
          setError({
            message:
              failure instanceof Error
                ? failure.message
                : translate("Could not load update status."),
            retry: "getState",
          })
      },
    )
    return () => {
      active = false
      unsubscribe()
    }
  }, [bridge])

  const visible =
    bridge !== undefined &&
    (error !== undefined ||
      (state !== undefined &&
        state.phase !== "idle" &&
        state.phase !== "checking" &&
        state.phase !== "unavailable"))

  useEffect(() => {
    if (!visible) setOpen(false)
  }, [visible])

  useEffect(() => {
    if (!open || !visible) return
    panel.current?.focus()
    const dismissOutside = (event: Event) => {
      if (
        event.target instanceof Node &&
        !panel.current?.contains(event.target) &&
        !trigger.current?.contains(event.target)
      )
        setOpen(false)
    }
    const dismissEscape = (event: KeyboardEvent) => {
      if (!isUnmodifiedEscape(event)) return
      event.preventDefault()
      event.stopPropagation()
      setOpen(false)
      trigger.current?.focus()
    }
    const dismissResize = () => setOpen(false)
    document.addEventListener("pointerdown", dismissOutside)
    document.addEventListener("focusin", dismissOutside)
    document.addEventListener("keydown", dismissEscape)
    window.addEventListener("resize", dismissResize)
    return () => {
      document.removeEventListener("pointerdown", dismissOutside)
      document.removeEventListener("focusin", dismissOutside)
      document.removeEventListener("keydown", dismissEscape)
      window.removeEventListener("resize", dismissResize)
    }
  }, [open, visible])

  if (!visible || !bridge) return null

  const run = async (action: UpdateAction) => {
    const requestedRevision = revision.current
    setPending(action)
    try {
      const next = await bridge[action]()
      if (revision.current === requestedRevision) {
        setError(undefined)
        if (action === "getState" && next) setState(next)
      }
    } catch (failure) {
      // Bridge rejections are transport failures; updater failures arrive as state.
      if (revision.current === requestedRevision)
        setError({
          message:
            failure instanceof Error
              ? failure.message
              : t("Could not complete the update request."),
          retry: action,
        })
    } finally {
      setPending(undefined)
    }
  }

  const failed = error !== undefined || state?.phase === "error"
  const message =
    error?.message ?? (state?.phase === "error" ? state.message : "")
  const retry =
    error?.retry ?? (state?.phase === "error" ? state.retry : undefined)
  const ready = state?.phase === "ready"
  const busy =
    pending !== undefined ||
    state?.phase === "building" ||
    state?.phase === "installing"
  const title = failed
    ? t("Update failed")
    : ready
      ? t("Restart to update")
      : state?.phase === "building"
        ? t("Building update")
        : state?.phase === "installing"
          ? t("Installing update")
          : t("Update available")
  const current = state && "current" in state ? state.current : undefined
  const release = state && "release" in state ? state.release : undefined

  // Move just the button so a layout change preserves pending requests and retries.
  const button = (
    <button
      ref={trigger}
      type="button"
      className="sidebar-icon app-update-trigger"
      data-error={failed}
      aria-label={title}
      title={title}
      aria-haspopup="dialog"
      aria-expanded={open}
      disabled={state?.phase === "installing"}
      onClick={() => setOpen(!open)}
    >
      {failed ? (
        <TriangleAlert size={17} />
      ) : busy ? (
        <LoaderCircle ref={spinActivityIcon} size={17} />
      ) : ready ? (
        <RotateCw size={17} />
      ) : (
        <ArrowDownToLine size={17} />
      )}
    </button>
  )
  return (
    <>
      {sidebarTarget ? createPortal(button, sidebarTarget) : button}
      {open &&
        createPortal(
          <div
            ref={panel}
            role="dialog"
            aria-labelledby={titleId}
            tabIndex={-1}
            className="app-update-popover"
          >
            <h2 id={titleId}>{title}</h2>
            {current && (
              <dl className="app-update-builds">
                <div>
                  <dt>{t("Current")}</dt>
                  <dd>
                    <code>{current.commit.slice(0, 7)}</code>
                    {current.dirty && ` · ${t("Uncommitted changes")}`}
                  </dd>
                </div>
                {release && (
                  <div>
                    <dt>{t("New")}</dt>
                    <dd>
                      <code>{release.commit.slice(0, 7)}</code>
                    </dd>
                  </div>
                )}
              </dl>
            )}
            {current?.dirty && (
              <p className="app-update-warning">
                {t(
                  "This local build has uncommitted changes. Updating replaces this local build.",
                )}
              </p>
            )}
            {failed ? (
              <>
                <p role="alert" className="app-update-warning">
                  {message}
                </p>
                <button
                  type="button"
                  className="app-update-action"
                  disabled={pending !== undefined}
                  onClick={() => {
                    if (retry) void run(retry)
                  }}
                >
                  {pending ? t("Retrying…") : t("Retry")}
                </button>
              </>
            ) : ready ? (
              <>
                <p>
                  {t(
                    "The update is ready. Restart Yakitori to finish installing.",
                  )}
                </p>
                <button
                  type="button"
                  className="app-update-action"
                  disabled={pending !== undefined}
                  onClick={() => void run("install")}
                >
                  {t("Restart and update")}
                </button>
              </>
            ) : busy ? (
              <div className="app-update-progress">
                <p role="status">
                  {state?.phase === "installing"
                    ? t("Restarting Yakitori…")
                    : t("Building update…")}
                </p>
                <div
                  className="app-update-track"
                  role="progressbar"
                  aria-label={title}
                >
                  <span ref={sweepActivityBar} className="activity-bar" />
                </div>
              </div>
            ) : (
              <button
                type="button"
                className="app-update-action"
                onClick={() => void run("build")}
              >
                {t("Build update")}
              </button>
            )}
          </div>,
          document.body,
        )}
    </>
  )
}
