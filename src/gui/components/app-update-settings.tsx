import { LoaderCircle, RefreshCw } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import packageJson from "../../../package.json" with { type: "json" }
import type { DesktopBuildInfo } from "../../protocol/desktop-update.ts"
import { useAppUpdate } from "../hooks/use-app-update.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { writeClipboardText } from "../lib/clipboard.ts"
import { spinActivityIcon, sweepActivityBar } from "./activity-motion.ts"
import { Button } from "./ui/button.tsx"
import "../styles/app-update.css"

const defaultUnavailableReason =
  "Updates are available in the installed macOS app."

function versionSummaryText(
  version: string,
  current: DesktopBuildInfo | undefined,
): string {
  if (!current) return `v${version}`
  const commit = current.commit.slice(0, 7)
  return current.dirty
    ? `v${current.version} (${commit}, dirty)`
    : `v${current.version} (${commit})`
}

export function AppUpdateSettings() {
  const { t } = useTranslation()
  const { bridge, state, error, pending, checkedAt, run } = useAppUpdate()
  const [copied, setCopied] = useState(false)
  const copyTimer = useRef<ReturnType<typeof setTimeout>>(undefined)

  useEffect(
    () => () => {
      if (copyTimer.current !== undefined) clearTimeout(copyTimer.current)
    },
    [],
  )

  const current = state && "current" in state ? state.current : undefined
  const release = state && "release" in state ? state.release : undefined
  const version = current?.version ?? packageJson.version
  const versionLabel = current
    ? `v${current.version} · ${current.commit.slice(0, 7)}`
    : `v${version}`

  const unavailable = bridge === undefined || state?.phase === "unavailable"
  const failed = error !== undefined || state?.phase === "error"
  const errorMessage =
    error?.message ?? (state?.phase === "error" ? state.message : "")
  const retry =
    error?.retry ?? (state?.phase === "error" ? state.retry : undefined)
  const checking = pending === "check" || state?.phase === "checking"
  const building = pending === "build" || state?.phase === "building"
  const installing = pending === "install" || state?.phase === "installing"

  const copyVersion = async () => {
    try {
      await writeClipboardText(versionSummaryText(version, current))
      setCopied(true)
      if (copyTimer.current !== undefined) clearTimeout(copyTimer.current)
      copyTimer.current = setTimeout(() => {
        setCopied(false)
        copyTimer.current = undefined
      }, 1500)
    } catch {
      // Clipboard write failures are non-fatal for a convenience copy action.
    }
  }

  return (
    <>
      <h3 className="settings-section-heading">{t("About")}</h3>
      <div className="settings-group">
        <div className="settings-row">
          <div>
            <div className="settings-version-heading">
              <h4>{t("Version")}</h4>
              <button
                type="button"
                className="settings-version-copy"
                aria-label={copied ? t("Copied") : t("Copy version")}
                title={copied ? t("Copied") : t("Copy version")}
                onClick={() => void copyVersion()}
              >
                <code>{versionLabel}</code>
              </button>
              {copied && (
                <span role="status" className="settings-version-copied">
                  {t("Copied")}
                </span>
              )}
            </div>
            {unavailable ? (
              <p>
                {state?.phase === "unavailable" &&
                state.reason !== defaultUnavailableReason
                  ? state.reason
                  : t("Updates are available in the installed macOS app.")}
              </p>
            ) : failed ? (
              <p role="alert" className="settings-update-warning">
                {errorMessage}
              </p>
            ) : state === undefined ? (
              <p role="status">{t("Loading update status…")}</p>
            ) : checking ? (
              <p role="status">{t("Checking for updates…")}</p>
            ) : building ? (
              <>
                <p role="status">
                  {t("Building update…")}
                  {release && (
                    <>
                      {" "}
                      <code className="settings-version-commit">
                        {release.commit.slice(0, 7)}
                      </code>
                    </>
                  )}
                </p>
                <div
                  className="app-update-track settings-update-track"
                  role="progressbar"
                  aria-label={t("Building update")}
                >
                  <span ref={sweepActivityBar} className="activity-bar" />
                </div>
              </>
            ) : installing ? (
              <p role="status">{t("Restarting Yakitori…")}</p>
            ) : state.phase === "ready" ? (
              <p>
                {t(
                  "The update is ready. Restart Yakitori to finish installing.",
                )}
                {release && (
                  <>
                    {" "}
                    <code className="settings-version-commit">
                      {release.commit.slice(0, 7)}
                    </code>
                  </>
                )}
              </p>
            ) : state.phase === "available" ? (
              <>
                <p>
                  {t("Update available")}
                  {release && (
                    <>
                      {" "}
                      <code className="settings-version-commit">
                        {release.commit.slice(0, 7)}
                      </code>
                    </>
                  )}
                </p>
                {current?.dirty && (
                  <p className="settings-update-warning">
                    {t(
                      "This local build has uncommitted changes. Updating replaces this local build.",
                    )}
                  </p>
                )}
              </>
            ) : checkedAt ? (
              <p role="status">{t("You’re up to date.")}</p>
            ) : (
              <p>
                {current?.dirty
                  ? t("Local build with uncommitted changes.")
                  : t("Current version of the application.")}
              </p>
            )}
          </div>
          {!unavailable && (
            <div className="settings-update-action">
              {failed ? (
                <Button
                  key="retry"
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={pending !== undefined || retry === undefined}
                  onClick={() => {
                    if (retry) void run(retry)
                  }}
                >
                  {pending ? t("Retrying…") : t("Retry")}
                </Button>
              ) : installing ? (
                <Button key="installing" type="button" size="sm" disabled>
                  <LoaderCircle ref={spinActivityIcon} aria-hidden="true" />
                  {t("Restarting…")}
                </Button>
              ) : building ? (
                <Button
                  key="building"
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled
                >
                  <LoaderCircle ref={spinActivityIcon} aria-hidden="true" />
                  {t("Building…")}
                </Button>
              ) : checking ? (
                <Button
                  key="checking"
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled
                >
                  <LoaderCircle ref={spinActivityIcon} aria-hidden="true" />
                  {t("Checking…")}
                </Button>
              ) : state?.phase === "ready" ? (
                <Button
                  key="install"
                  type="button"
                  size="sm"
                  disabled={pending !== undefined}
                  onClick={() => void run("install")}
                >
                  {t("Restart and update")}
                </Button>
              ) : state?.phase === "available" ? (
                <Button
                  key="build"
                  type="button"
                  size="sm"
                  disabled={pending !== undefined}
                  onClick={() => void run("build")}
                >
                  {t("Build update")}
                </Button>
              ) : (
                <Button
                  key="check"
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={state === undefined || pending !== undefined}
                  onClick={() => void run("check")}
                >
                  <RefreshCw aria-hidden="true" />
                  {t("Check for updates")}
                </Button>
              )}
            </div>
          )}
        </div>
      </div>
    </>
  )
}
