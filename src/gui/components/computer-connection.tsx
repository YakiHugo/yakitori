import { ArrowUpRight, Check, LoaderCircle, RefreshCw } from "lucide-react"
import { useState } from "react"
import type { ComputerUseStatus } from "../../protocol/connections.ts"
import type { useComputerConnection } from "../hooks/use-computer-connection.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { spinActivityIcon } from "./activity-motion.ts"
import { Button } from "./ui/button.tsx"

type Connection = ReturnType<typeof useComputerConnection>

export function ComputerConnectionControls({
  connection,
}: {
  connection: Connection
}) {
  const { t } = useTranslation()
  const { status, operation, disconnecting, canDisconnect, toggle, refresh } =
    connection
  const checking = operation === "computer/status"
  return (
    <div className="flex flex-wrap items-center gap-1">
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label={t("Refresh computer connection")}
        title={t("Refresh computer connection")}
        disabled={!!operation}
        onClick={refresh}
      >
        <RefreshCw ref={checking ? spinActivityIcon : undefined} />
      </Button>
      <Button
        size="sm"
        variant={canDisconnect ? "outline" : "default"}
        disabled={
          canDisconnect
            ? !!operation && !checking
            : !!operation || !status?.available
        }
        onClick={toggle}
        title={
          canDisconnect
            ? t("Disconnecting stops computer use across all conversations.")
            : undefined
        }
      >
        {operation && !checking && <LoaderCircle ref={spinActivityIcon} />}
        {disconnecting
          ? t("Waiting for input release…")
          : canDisconnect
            ? t("Disconnect")
            : operation
              ? t("Checking connection…")
              : t("Connect computer")}
      </Button>
    </div>
  )
}

export function ComputerConnectionNotice({
  connection,
}: {
  connection: Connection
}) {
  const { t } = useTranslation()
  const { error, status } = connection
  if (error)
    return (
      <p role="alert" className="text-xs text-destructive">
        {error === "Unlock this Mac before connecting."
          ? t("Unlock this Mac before connecting.")
          : error}
      </p>
    )
  if (!status?.message) return null
  return (
    <p role="status" className="text-xs leading-relaxed text-muted-foreground">
      {!status.available
        ? t("Yakitori Computer requires macOS and the bundled native helper.")
        : t(
            "The computer helper could not be reached. Connect again to refresh it.",
          )}
    </p>
  )
}

type Permissions = NonNullable<ComputerUseStatus["permissions"]>

export function ComputerPermissions({
  permissions,
  settings = false,
}: {
  permissions: Permissions | undefined
  settings?: boolean
}) {
  const { t } = useTranslation()
  const bridge = window.yakitoriDesktop?.computer
  const [failed, setFailed] = useState(false)
  const items = [
    {
      key: "screenRecording",
      name: t("Screen & System Audio Recording"),
      description: t(
        "Take screenshots and preview windows in picture-in-picture.",
      ),
    },
    {
      key: "accessibility",
      name: t("Accessibility"),
      description: t("Read app controls, click and type."),
    },
  ] as const
  const missing = items.filter(({ key }) => permissions?.[key] === false)
  if (!settings && !missing.length) return null

  async function open(permission: keyof Permissions | "finder") {
    if (!bridge) return
    setFailed(false)
    try {
      if (permission === "finder") await bridge.revealHelper()
      else await bridge.openPrivacySettings(permission)
    } catch {
      setFailed(true)
    }
  }

  return (
    <div className="space-y-3">
      {!settings && (
        <h4 className="text-sm font-medium">
          {missing.length === 2
            ? t("Allow computer access")
            : missing[0]?.key === "screenRecording"
              ? t("Screen Recording required")
              : t("Accessibility required")}
        </h4>
      )}
      {missing.length > 0 && (
        <p className="text-xs leading-relaxed text-muted-foreground">
          {bridge
            ? t(
                "Turn on Yakitori Computer in System Settings, then return here.",
              )
            : t(
                "In System Settings → Privacy & Security, allow Yakitori Computer for each missing permission.",
              )}
        </p>
      )}
      <div className={settings ? "settings-group" : "flex flex-wrap gap-2"}>
        {(settings ? items : missing).map(({ key, name, description }) => {
          const granted = permissions?.[key]
          const label = t("Open {0}", name)
          const action = bridge ? (
            <Button
              key={key}
              size="sm"
              variant={settings || missing.length > 1 ? "outline" : "default"}
              className="h-auto max-w-full whitespace-normal py-1.5 text-xs"
              aria-label={label}
              onClick={() => void open(key)}
            >
              {settings ? t("Open settings") : label}
              <ArrowUpRight className="size-3.5" />
            </Button>
          ) : null
          if (!settings)
            return (
              action ?? (
                <span key={key} className="text-xs font-medium">
                  {name}
                </span>
              )
            )
          return (
            <div key={key} className="settings-row">
              <div>
                <h4>{name}</h4>
                <p>{description}</p>
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-3 text-xs">
                {granted === true ? (
                  <span className="flex items-center gap-1 text-emerald-700 dark:text-emerald-400">
                    <Check size={14} />
                    {t("Allowed")}
                  </span>
                ) : granted === false ? (
                  t("Not allowed")
                ) : (
                  t("Not checked")
                )}
                {action}
              </div>
            </div>
          )
        })}
      </div>
      {bridge && !!missing.length && (
        <details className="text-xs leading-relaxed text-muted-foreground">
          <summary className="cursor-pointer hover:text-foreground">
            {t("Can’t find Yakitori Computer?")}
          </summary>
          <p className="my-2">
            {t(
              "Use + below the list in System Settings to add Yakitori Computer.app.",
            )}
          </p>
          <Button
            size="sm"
            variant="outline"
            onClick={() => void open("finder")}
          >
            {t("Show in Finder")}
          </Button>
        </details>
      )}
      {failed && (
        <p role="alert" className="text-xs text-destructive">
          {t(
            "Could not open the shortcut. Open Privacy & Security in System Settings manually.",
          )}
        </p>
      )}
    </div>
  )
}
