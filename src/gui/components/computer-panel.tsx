import { Monitor, PictureInPicture2 } from "lucide-react"
import { useEffect, useState } from "react"
import { computerUseServerName } from "../../protocol/connections.ts"
import { attachmentUrl } from "../composer-attachments.ts"
import { executionEntries } from "../../shared/execution-view.ts"
import { useComputerConnection } from "../hooks/use-computer-connection.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { getAppRpcClient } from "../lib/rpc-client.ts"
import { useSessionStore } from "../store/renderer-stores.ts"
import {
  ComputerConnectionControls,
  ComputerConnectionNotice,
  ComputerPermissions,
} from "./computer-connection.tsx"
import { ComputerLivePreview } from "./computer-live-preview.tsx"
import {
  ComputerPictureViewer,
  dockPicture,
  floatPicture,
  supportsComputerPicture,
  useComputerPicture,
} from "./computer-picture.tsx"
import { ImageLightbox } from "./image-lightbox.tsx"
import { Button } from "./ui/button.tsx"

export function ComputerPanel({
  apiBase,
  active = true,
  tabId,
  activeTurnId,
  externalSession,
}: {
  apiBase: string
  active?: boolean
  tabId?: string
  activeTurnId?: string | undefined
  externalSession?: string | null
}) {
  const { t } = useTranslation()
  const nativeSession = useSessionStore((state) => state.selection.sessionId)
  const sessionId =
    externalSession === undefined ? nativeSession : externalSession
  const picture = useComputerPicture(({ picture }) =>
    picture?.source.apiBase === apiBase &&
    (typeof picture.destination !== "string" || picture.destination === tabId)
      ? picture
      : undefined,
  )
  const connection = useComputerConnection(apiBase, active)
  const { status, connected } = connection
  const permissions = status?.permissions
  const ready =
    connected && permissions?.accessibility && permissions.screenRecording
  const [error, setError] = useState<string>()
  const [preview, setPreview] = useState(false)
  const [offered, setOffered] = useState<boolean>()
  useEffect(() => {
    if (!active || !externalSession || !ready) return
    let current = true
    setError(undefined)
    setOffered(undefined)
    void getAppRpcClient(apiBase)
      .request("mcp/status", { sessionId: externalSession })
      .then(
        ({ servers }) => {
          if (current)
            setOffered(
              servers.some(
                (server) =>
                  server.name === computerUseServerName && server.enabled,
              ),
            )
        },
        (cause: unknown) => {
          if (current)
            setError(cause instanceof Error ? cause.message : String(cause))
        },
      )
    return () => {
      current = false
    }
  }, [active, apiBase, externalSession, ready])
  const screenshot = useSessionStore((state) => {
    if (externalSession !== undefined) return
    for (
      let index = executionEntries(state.execution).length - 1;
      index >= 0;
      index--
    ) {
      const entry = executionEntries(state.execution)[index]
      if (
        entry &&
        entry.kind === "tool" &&
        entry.execution.name.startsWith(`${computerUseServerName}__`) &&
        entry.resultContent?.some(
          (part) => part.type === "image" && part.file !== undefined,
        )
      )
        return entry
    }
    return undefined
  })
  const part =
    screenshot?.kind === "tool"
      ? screenshot.resultContent?.filter((part) => part.type === "image").at(-1)
      : undefined
  const image =
    part?.type === "image" && part.file !== undefined
      ? {
          ...part,
          name:
            part.name ??
            ("url" in part.file
              ? undefined
              : part.file.path.split("/").at(-1)) ??
            t("Screenshot"),
        }
      : undefined
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-3">
        <div className="flex items-center gap-2">
          <Monitor size={17} />
          <h3 className="text-sm font-medium">{t("Computer use")}</h3>
          {ready && (
            <span
              role="status"
              className="inline-flex items-center gap-1.5 text-xs text-muted-foreground"
            >
              <span className="size-1.5 rounded-full bg-emerald-500" />
              {t("Ready")}
            </span>
          )}
        </div>
        <ComputerConnectionControls connection={connection} />
      </div>
      <div className="flex flex-col gap-4 p-4">
        <ComputerConnectionNotice connection={connection} />
        {status?.available &&
          !connection.canDisconnect &&
          !status.message &&
          !connection.error && (
            <p className="text-xs leading-relaxed text-muted-foreground">
              {t(
                "Connect this Mac to check permissions and let Mate work with apps.",
              )}
            </p>
          )}
        {connected && !ready && (
          <ComputerPermissions permissions={permissions} />
        )}
        {active &&
          ready &&
          picture &&
          (typeof picture.destination === "string" ? (
            <>
              {picture.blocked && (
                <p role="status" className="text-xs text-muted-foreground">
                  {t(
                    "Picture-in-picture was blocked. Showing the preview here.",
                  )}
                </p>
              )}
              <ComputerPictureViewer picture={picture} />
            </>
          ) : (
            <button
              type="button"
              className="rounded-lg border px-3 py-2 text-xs font-medium hover:bg-accent"
              onClick={() => dockPicture(picture.source)}
            >
              {t("Show in computer panel")}
            </button>
          ))}
        {externalSession !== undefined && ready && (
          <p className="text-xs leading-relaxed text-muted-foreground">
            {externalSession === null
              ? t(
                  "Computer tools are negotiated when the engine session starts.",
                )
              : offered === undefined
                ? t("Checking engine access…")
                : offered
                  ? t(
                      "Computer tools offered to this engine. Desktop access requires approval.",
                    )
                  : t(
                      "Computer tools unavailable in this session. Check the engine settings and start a new session after connecting.",
                    )}
          </p>
        )}
        {externalSession && ready && error && (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        )}
        {ready &&
          !picture &&
          activeTurnId &&
          sessionId &&
          (externalSession === undefined || offered) && (
            <Button
              size="sm"
              onClick={() => {
                const source = {
                  apiBase,
                  subject: { sessionId, turnId: activeTurnId },
                }
                if (supportsComputerPicture()) void floatPicture(source)
                else dockPicture(source)
              }}
            >
              <PictureInPicture2 />
              {t("Follow Mate’s window")}
            </Button>
          )}
        {connected && (
          <ComputerLivePreview
            apiBase={apiBase}
            active={active}
            suspended={Boolean(picture)}
            enabled={Boolean(ready)}
          />
        )}
        {ready && (
          <p className="text-xs leading-relaxed text-muted-foreground">
            {t(
              "Click, type or scroll in the target window to pause that task. Disconnecting stops computer use across all conversations.",
            )}
          </p>
        )}
      </div>
      {externalSession === undefined && image && (
        <div className="mt-auto border-t p-4">
          <p className="mb-3 text-[11px] font-medium text-muted-foreground">
            {t("LATEST CAPTURE · THIS CONVERSATION")}
          </p>
          <button
            type="button"
            aria-label={t("Enlarge computer screenshot")}
            onClick={() => setPreview(true)}
            className="block w-full rounded-lg border bg-muted/30 p-1"
          >
            <img
              src={attachmentUrl(image, apiBase)}
              alt={image.name}
              className="max-h-72 w-full rounded object-contain"
            />
          </button>
        </div>
      )}
      {preview && image && (
        <ImageLightbox
          src={attachmentUrl(image, apiBase)}
          name={image.name}
          onClose={() => setPreview(false)}
        />
      )}
    </div>
  )
}
