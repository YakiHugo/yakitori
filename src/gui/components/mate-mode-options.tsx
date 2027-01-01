import { Check } from "lucide-react"
import { useEffect, useState } from "react"
import type { MateModeState, MateWorkMode } from "../../protocol/mate-mode.ts"
import type { Message } from "../i18n/messages.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { getAppRpcClient } from "../lib/rpc-client.ts"
import { useSessionStore } from "../store/renderer-stores.ts"

export function MateModeOptions({
  apiBase,
  sessionId,
}: Readonly<{ apiBase: string; sessionId: string }>) {
  const { t } = useTranslation()
  const busy = useSessionStore((state) => !!state.execution.activeTurnId)
  const [current, setCurrent] = useState<MateModeState>()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<Message>()
  const client = getAppRpcClient(apiBase)

  // The picker remounts on open, so changes made in WeChat are read back.
  useEffect(() => {
    let stale = false
    void client.request("session/mateMode", { sessionId }).then(
      (state) => {
        if (!stale) setCurrent(state)
      },
      () => {
        if (!stale) setError("Could not load the Mate work mode.")
      },
    )
    return () => {
      stale = true
    }
  }, [client, sessionId])

  async function changeMode(mode: MateWorkMode) {
    if (saving || mode === current?.mode) return
    setSaving(true)
    try {
      setCurrent(await client.request("session/mateMode", { sessionId, mode }))
    } catch {
      setError(
        "Could not confirm the change. Reopen to check the current mode.",
      )
    } finally {
      setSaving(false)
    }
  }

  if (error) {
    return (
      <p role="alert" className="mt-3 text-xs text-destructive">
        {t(error)}
      </p>
    )
  }
  if (!current?.available) return null
  return (
    <div className="mt-3 border-t border-border pt-2.5 text-xs">
      <fieldset
        className="min-w-0"
        disabled={busy || saving}
        aria-busy={saving}
      >
        <legend className="mb-1.5 flex w-full items-center gap-2">
          <span className="shrink-0 font-medium">{t("Mate work mode")}</span>
          <bdi className="truncate text-muted-foreground">
            {current.mateName}
          </bdi>
        </legend>
        <div className="flex gap-0.5 rounded-lg bg-muted p-0.5">
          {(["normal", "super_agent"] as const).map((mode) => (
            <button
              key={mode}
              type="button"
              aria-pressed={current.mode === mode}
              className="flex flex-1 items-center justify-center gap-1 rounded-md px-1.5 py-1 text-muted-foreground outline-ring hover:text-foreground focus-visible:outline-2 aria-pressed:bg-background aria-pressed:text-foreground disabled:opacity-50"
              onClick={() => void changeMode(mode)}
            >
              {current.mode === mode && <Check aria-hidden="true" size={13} />}
              {mode === "normal" ? t("Normal") : t("Super Agent")}
            </button>
          ))}
        </div>
      </fieldset>
      <p className="mt-1.5 text-muted-foreground">
        {t(
          "Super Agent prioritizes delegating longer tasks so you can keep chatting. Tool permissions stay the same.",
        )}
      </p>
      {busy && (
        <p className="mt-1">
          {t("Wait for the current turn to finish before switching.")}
        </p>
      )}
    </div>
  )
}
