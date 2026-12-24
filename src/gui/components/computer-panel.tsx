import { Check, LoaderCircle, Monitor, RefreshCw, Unplug } from "lucide-react"
import { useCallback, useEffect, useRef, useState } from "react"
import {
  type ComputerUseStatus,
  computerUseServerName,
} from "../../protocol/connections.ts"
import { attachmentUrl } from "../composer-attachments.ts"
import { executionEntries } from "../execution-view.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { getAppRpcClient } from "../lib/rpc-client.ts"
import { useSessionStore } from "../store/renderer-stores.ts"
import { spinActivityIcon } from "./activity-motion.ts"
import { ComputerLivePreview } from "./computer-live-preview.tsx"
import { ImageLightbox } from "./image-lightbox.tsx"
import { Button } from "./ui/button.tsx"

type ComputerMethod =
  | "computer/status"
  | "computer/connect"
  | "computer/disconnect"
  | "computer/takeover"

export function ComputerPanel({
  apiBase,
  active = true,
  externalSession,
}: {
  apiBase: string
  active?: boolean
  externalSession?: string | null
}) {
  const { t } = useTranslation()
  const [status, setStatus] = useState<ComputerUseStatus>()
  const inFlight = useRef<
    { apiBase: string; method: ComputerMethod } | undefined
  >(undefined)
  const [operation, setOperation] = useState<ComputerMethod>()
  const pending = operation !== undefined
  const takingOver = operation === "computer/takeover"
  const canTakeOver =
    status?.connected ||
    status?.inputOwner ||
    operation === "computer/status" ||
    takingOver
  const ready =
    status?.connected &&
    status.permissions?.accessibility &&
    status.permissions.screenRecording
  const [error, setError] = useState<string>()
  const [preview, setPreview] = useState(false)
  const [offered, setOffered] = useState<boolean>()
  useEffect(() => {
    if (!active || !externalSession || !status?.connected) return
    let current = true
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
  }, [active, apiBase, externalSession, status])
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
  const run = useCallback(
    async (method: ComputerMethod) => {
      // Reopening the panel must not replace a pending takeover with a probe.
      if (
        inFlight.current?.apiBase === apiBase &&
        inFlight.current.method === "computer/takeover"
      )
        return
      const request = { apiBase, method }
      inFlight.current = request
      setOperation(method)
      setError(undefined)
      try {
        const next = await getAppRpcClient(apiBase).request(method, {})
        if (inFlight.current === request) setStatus(next)
      } catch (failure) {
        if (inFlight.current === request)
          setError(failure instanceof Error ? failure.message : String(failure))
      } finally {
        if (inFlight.current === request) {
          inFlight.current = undefined
          setOperation(undefined)
        }
      }
    },
    [apiBase],
  )
  useEffect(() => {
    if (!active) return
    const unsubscribe = getAppRpcClient(
      apiBase,
    ).subscribeToComputerStatusChanges((next) => {
      // A connection change may arrive before an older permission probe.
      if (inFlight.current?.method === "computer/status") {
        inFlight.current = undefined
        setOperation(undefined)
      }
      setStatus(next)
    })
    void run("computer/status")
    return unsubscribe
  }, [active, apiBase, run])

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      <div className="flex items-center justify-between border-b px-4 py-3">
        <span className="flex items-center gap-2 text-xs">
          <span
            className={`size-1.5 rounded-full ${status?.connected ? "bg-emerald-500" : "bg-muted-foreground/40"}`}
          />
          {status?.connected ? t("Connected") : t("Not connected")}
        </span>
        <button
          type="button"
          className="sidebar-icon"
          aria-label={t("Refresh computer connection")}
          disabled={pending}
          onClick={() => void run("computer/status")}
        >
          <RefreshCw size={14} />
        </button>
      </div>
      <div className="flex flex-col gap-5 p-5">
        <div className="flex items-center gap-3">
          <div className="grid size-10 place-items-center rounded-xl border bg-muted/40">
            <Monitor size={21} strokeWidth={1.5} />
          </div>
          <div>
            <h3 className="text-sm font-medium">{t("Computer use")}</h3>
            <p className="mt-1 text-xs text-muted-foreground">
              {t("Work with apps on your Mac")}
            </p>
          </div>
        </div>
        {externalSession !== undefined && status?.connected && !takingOver && (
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
        {externalSession === undefined && ready && !takingOver && (
          <p className="text-xs leading-relaxed text-muted-foreground">
            {t(
              "Let Yakitori inspect apps, click, type, and verify what happens on screen. Describe the app and task in your conversation to get started.",
            )}
          </p>
        )}
        {status?.message && (
          <p className="text-xs leading-relaxed text-muted-foreground">
            {status.message}
          </p>
        )}
        {error && (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        )}
        <button
          type="button"
          disabled={pending || (!status?.available && !status?.connected)}
          onClick={() =>
            void run(
              status?.connected ? "computer/disconnect" : "computer/connect",
            )
          }
          className="flex w-full items-center justify-center gap-2 rounded-lg border px-3 py-2 text-xs font-medium hover:bg-accent disabled:opacity-50"
        >
          {pending ? (
            <LoaderCircle ref={spinActivityIcon} size={14} />
          ) : status?.connected ? (
            <Unplug size={14} />
          ) : (
            <Monitor size={14} />
          )}
          {pending
            ? takingOver
              ? t("Stopping computer input…")
              : t("Checking connection…")
            : status?.connected
              ? t("Disconnect")
              : t("Connect computer")}
        </button>
        {canTakeOver && (
          <Button
            variant="outline"
            size="sm"
            disabled={takingOver}
            onClick={() => void run("computer/takeover")}
          >
            {takingOver
              ? t("Waiting for input release…")
              : t("Take over computer")}
          </Button>
        )}
        {canTakeOver && (
          <p className="text-xs leading-relaxed text-muted-foreground">
            {t(
              "Take over stops the turn using the computer and waits for its input to be released. Reconnect to allow agent control again.",
            )}
          </p>
        )}
        {status?.connected &&
          !takingOver &&
          (externalSession === undefined || !ready) && (
            <div className="space-y-3 border-t pt-4">
              <p className="flex items-center gap-2 text-xs">
                {ready && <Check size={14} />}
                {ready
                  ? t("Ready for your next message")
                  : t("Connected · macOS access required")}
              </p>
              {!ready && !status.message && (
                <p className="text-xs leading-relaxed text-muted-foreground">
                  {t(
                    "If macOS requests access, enable Screen Recording and Accessibility for Yakitori Computer in System Settings.",
                  )}
                </p>
              )}
            </div>
          )}
        {status?.connected && !takingOver && (
          <ComputerLivePreview
            apiBase={apiBase}
            active={active}
            enabled={status.permissions?.screenRecording === true}
          />
        )}
      </div>
      {externalSession === undefined && (
        <div className="mt-auto border-t p-4">
          <p className="mb-3 text-[11px] font-medium text-muted-foreground">
            {t("LATEST CAPTURE · THIS CONVERSATION")}
          </p>
          {image ? (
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
          ) : (
            <div className="rounded-lg border border-dashed px-5 py-9 text-center text-xs leading-relaxed text-muted-foreground">
              {t("Screenshots from computer actions will appear here.")}
            </div>
          )}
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
