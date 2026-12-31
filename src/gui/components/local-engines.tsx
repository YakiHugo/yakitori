import { ArrowUpRight, PackageSearch, Plus, RefreshCw } from "lucide-react"
import { useCallback, useEffect, useRef, useState } from "react"
import type {
  EngineDiscovery,
  LocalEngineCandidate,
} from "../../protocol/engine.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { openUrlTarget } from "../lib/open-resource.ts"
import { getAppRpcClient } from "../lib/rpc-client.ts"
import { spinActivityIcon } from "./activity-motion.ts"
import { EngineIcon } from "./engine-icon.tsx"
import { EnginePackages } from "./engine-packages.tsx"
import { Button } from "./ui/button.tsx"

export function useLocalEngines(
  apiBase: string,
  revision: number,
  onConnect: (candidate: LocalEngineCandidate) => Promise<void>,
) {
  const { t } = useTranslation()
  const client = getAppRpcClient(apiBase)
  const [discovery, setDiscovery] = useState<EngineDiscovery>()
  const [scanning, setScanning] = useState(false)
  const [connecting, setConnecting] = useState<string>()
  const [error, setError] = useState<string>()
  const request = useRef(0)
  const scan = useCallback(
    async (refresh: boolean) => {
      const current = ++request.current
      if (refresh) {
        setError(undefined)
        setScanning(true)
      }
      try {
        const result = await client.request("engine/discover", { refresh })
        if (current === request.current) setDiscovery(result)
      } catch (cause) {
        if (current === request.current) {
          setDiscovery(undefined)
          setError(String(cause))
        }
      } finally {
        if (current === request.current) setScanning(false)
      }
    },
    [client],
  )

  // biome-ignore lint/correctness/useExhaustiveDependencies: Reconcile cached paths when engine settings change.
  useEffect(() => {
    void scan(false)
    return () => {
      request.current++
    }
  }, [scan, revision])

  async function connect(candidate: LocalEngineCandidate) {
    setConnecting(candidate.templateId)
    setError(undefined)
    try {
      await onConnect(candidate)
    } catch (cause) {
      setError(
        t(
          "Could not connect to {0}: {1}",
          candidate.label,
          cause instanceof Error ? cause.message : String(cause),
        ),
      )
    } finally {
      setConnecting(undefined)
    }
  }

  function update(result: EngineDiscovery) {
    request.current++
    setDiscovery(result)
    setScanning(false)
    setError(undefined)
  }
  return {
    apiBase,
    discovery,
    scanning,
    connecting,
    connect,
    scan,
    error,
    setError,
    update,
  }
}

export function LocalEngines({
  local,
  disabled,
  onManual,
}: Readonly<{
  local: ReturnType<typeof useLocalEngines>
  disabled: boolean
  onManual(): void
}>) {
  const { t } = useTranslation()
  const {
    apiBase,
    discovery,
    scanning,
    connecting,
    connect,
    scan,
    error,
    setError,
    update,
  } = local
  const [registry, setRegistry] = useState<string>()
  const found = discovery?.candidates.filter(
    (item) => item.executable && !item.upgradeFrom,
  )
  const missing = discovery?.candidates.filter((item) => !item.executable)
  const guide = (url: string, label: string) => (
    <Button
      type="button"
      size="sm"
      variant="ghost"
      onClick={() =>
        void openUrlTarget({ kind: "url", url }).catch((cause: unknown) =>
          setError(String(cause)),
        )
      }
    >
      {label}
      <ArrowUpRight aria-hidden="true" />
    </Button>
  )
  return (
    <section className="mt-7" aria-label={t("Local engines")}>
      <div className="mb-1 flex items-center justify-between gap-3">
        <h3 className="text-sm font-medium">{t("Local engines")}</h3>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={scanning || !!connecting}
          onClick={() => void scan(true)}
        >
          <RefreshCw
            aria-hidden="true"
            ref={scanning ? spinActivityIcon : undefined}
          />
          {scanning ? t("Scanning…") : t("Rescan")}
        </Button>
      </div>
      <p className="mb-3 text-xs leading-relaxed text-muted-foreground">
        {t(
          "Scanning only checks PATH. Connect tries the direct connection first, then ACP if needed. Only a verified connection is saved.",
        )}
      </p>
      {error && (
        <p
          role="alert"
          className="mb-3 max-h-40 overflow-auto whitespace-pre-wrap text-sm text-destructive"
        >
          {error}
        </p>
      )}
      {discovery?.shellUnavailable && (
        <p role="status" className="settings-hint mb-3">
          {t(
            "Could not read the login shell. Only the app’s PATH was checked.",
          )}
        </p>
      )}
      {found?.length ? (
        <ul className="settings-group">
          {found.map((candidate) => (
            <li key={candidate.templateId} className="settings-row">
              <div className="flex min-w-0 flex-1 items-center gap-3">
                <EngineIcon
                  engine={{
                    id: candidate.templateId,
                    label: candidate.label,
                    kind: candidate.protocol ?? "acp",
                  }}
                  className="[--engine-icon-size:24px]"
                />
                <div className="min-w-0">
                  <h4>{candidate.label}</h4>
                  <p
                    className="break-all"
                    title={[candidate.executable, ...candidate.args].join(" ")}
                  >
                    {candidate.protocol ? t("Direct") : "ACP"} ·{" "}
                    <code>
                      {[
                        candidate.executable,
                        ...(candidate.protocol ? [] : candidate.args),
                      ].join(" ")}
                    </code>
                  </p>
                  {candidate.fallback && (
                    <p className="break-all">
                      {t(
                        "Fallback: {0}",
                        [
                          candidate.fallback.executable,
                          ...candidate.fallback.args,
                        ].join(" "),
                      )}
                    </p>
                  )}
                </div>
              </div>
              <Button
                type="button"
                size="sm"
                aria-label={t("Connect {0}", candidate.label)}
                disabled={disabled || scanning || !!connecting}
                onClick={() => void connect(candidate)}
              >
                {connecting === candidate.templateId
                  ? t("Connecting…")
                  : t("Connect")}
              </Button>
            </li>
          ))}
        </ul>
      ) : discovery ? (
        <p className="settings-hint">
          {t("No other supported commands found on PATH.")}
        </p>
      ) : error ? null : (
        <p role="status">{t("Scanning…")}</p>
      )}
      <div className="mt-4 flex flex-wrap items-start gap-2">
        <Button size="sm" variant="outline" onClick={() => setRegistry("")}>
          <PackageSearch aria-hidden="true" />
          {t("Browse ACP Registry")}
        </Button>
        <details className="min-w-0 flex-1 basis-32">
          <summary className="cursor-pointer py-1.5 text-sm text-muted-foreground hover:text-foreground">
            {t("Installation guides")}
          </summary>
          <div className="flex flex-wrap gap-1">
            {missing?.map((item) => (
              <span key={item.templateId}>
                {guide(item.guideUrl, item.label)}
              </span>
            ))}
          </div>
        </details>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={disabled}
          onClick={onManual}
        >
          <Plus aria-hidden="true" />
          {t("Add manually")}
        </Button>
      </div>
      {registry !== undefined && (
        <EnginePackages
          apiBase={apiBase}
          query={registry}
          installed={discovery?.installed ?? []}
          disabled={disabled || scanning || !!connecting}
          onChange={update}
          onClose={() => setRegistry(undefined)}
        />
      )}
    </section>
  )
}
