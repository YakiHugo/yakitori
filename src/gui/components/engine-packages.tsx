import { ArrowUpRight, RefreshCw, Trash2 } from "lucide-react"
import { useEffect, useState } from "react"
import type {
  AcpRegistryEntry,
  EngineDiscovery,
  InstalledEngine,
} from "../../protocol/engine.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { openUrlTarget } from "../lib/open-resource.ts"
import { getAppRpcClient } from "../lib/rpc-client.ts"
import { EngineIcon } from "./engine-icon.tsx"
import { SidebarDialog } from "./sidebar-surfaces.tsx"
import { Button } from "./ui/button.tsx"
import { Input } from "./ui/field.tsx"

export function EnginePackages({
  apiBase,
  query,
  installed,
  disabled,
  onClose,
  onChange,
}: Readonly<{
  apiBase: string
  query: string
  installed: readonly InstalledEngine[]
  disabled: boolean
  onClose(): void
  onChange(result: EngineDiscovery): void
}>) {
  const { t } = useTranslation()
  const client = getAppRpcClient(apiBase)
  const [search, setSearch] = useState(query)
  const [entries, setEntries] = useState<readonly AcpRegistryEntry[]>([])
  const [revision, setRevision] = useState(0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string>()
  const [feedback, setFeedback] = useState<string>()
  const [pending, setPending] = useState(false)
  const [confirm, setConfirm] = useState<string>()
  // biome-ignore lint/correctness/useExhaustiveDependencies: Only opening the dialog and explicit checks fetch the registry.
  useEffect(() => {
    let active = true
    setLoading(true)
    setError(undefined)
    void client
      .request("engine/registry", {})
      .then(
        (result) => {
          if (active) setEntries(result.entries)
        },
        (cause: unknown) => {
          if (active) setError(t("Registry unavailable. {0}", String(cause)))
        },
      )
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [client, revision])

  async function change(
    templateId: string,
    label: string,
    release?: AcpRegistryEntry,
    previous?: InstalledEngine,
  ) {
    setPending(true)
    setConfirm(undefined)
    setError(undefined)
    setFeedback(release ? t("Installing and verifying…") : t("Uninstalling…"))
    try {
      if (release) {
        onChange(
          await client.request("engine/install", {
            templateId,
            version: release.version,
            ...(previous && { installedVersion: previous.version }),
          }),
        )
        setFeedback(
          t("Installed {0} {1}. ACP v1 verified.", label, release.version),
        )
      } else if (previous) {
        onChange(
          await client.request("engine/uninstall", {
            templateId,
            version: previous.version,
          }),
        )
        setFeedback(t("Uninstalled {0}.", label))
      }
    } catch (cause) {
      setFeedback(undefined)
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setPending(false)
    }
  }

  const rows = [
    ...installed.map((local) => ({
      local,
      release: entries.find((item) => item.templateId === local.templateId),
    })),
    ...entries
      .filter(
        (item) =>
          !installed.some((local) => item.templateId === local.templateId),
      )
      .map((release) => ({ release, local: undefined })),
  ].filter(({ local, release }) =>
    [
      local?.label,
      release?.id,
      release?.name,
      release?.description,
      release?.source,
    ]
      .join(" ")
      .toLowerCase()
      .includes(search.trim().toLowerCase()),
  )
  return (
    <SidebarDialog
      title={t("ACP Registry")}
      onClose={onClose}
      className="engine-packages"
    >
      <div className="flex items-center gap-2">
        <Input
          type="search"
          data-autofocus
          aria-label={t("Search engines and adapters")}
          placeholder={t("Search engines and adapters")}
          value={search}
          onChange={(event) => {
            setSearch(event.target.value)
            setConfirm(undefined)
          }}
        />
        <Button
          size="sm"
          variant="ghost"
          disabled={loading || pending}
          onClick={() => {
            setFeedback(undefined)
            setRevision((value) => value + 1)
          }}
        >
          <RefreshCw aria-hidden="true" />
          {t("Check for updates")}
        </Button>
      </div>
      <p className="my-3 text-xs leading-relaxed text-muted-foreground">
        {t(
          "Installation downloads and runs the selected release to verify ACP v1. It does not change your system installation or connect an account.",
        )}
      </p>
      {error && (
        <p
          className="mb-3 max-h-24 overflow-auto text-sm text-destructive"
          role="alert"
        >
          {error}
        </p>
      )}
      {(loading || feedback) && (
        <p className="mb-3 text-sm" role="status">
          {loading ? t("Checking the registry…") : feedback}
        </p>
      )}
      {!rows.length && !loading && !error && (
        <p className="settings-hint">{t("No matching engines.")}</p>
      )}
      {rows.length > 0 && (
        <ul className="settings-group">
          {rows.map(({ local, release }) => {
            const templateId = local?.templateId ?? release?.templateId
            const id = templateId ?? release?.id ?? ""
            const name = local?.label ?? release?.name ?? id
            const update =
              local &&
              release &&
              release.version.localeCompare(local.version, "en", {
                numeric: true,
              }) > 0
            const removable = local && !local.usage
            const installable =
              release?.source && templateId && (!local || update)
            return (
              <li
                key={templateId ? `managed:${templateId}` : `registry:${id}`}
                className="settings-row flex-wrap"
              >
                <div className="flex min-w-0 flex-[1_1_210px] items-start gap-3">
                  <EngineIcon
                    engine={{ id, label: name, kind: "acp" }}
                    className="[--engine-icon-size:22px]"
                  />
                  <div className="min-w-0">
                    <h4>
                      {name}{" "}
                      <span className="text-muted-foreground">
                        {local?.version ?? release?.version}
                        {update && ` → ${release.version}`}
                      </span>
                    </h4>
                    {local && (
                      <p>{t("Managed by Yakitori · {0}", local.version)}</p>
                    )}
                    {release && <p>{release.source ?? release.description}</p>}
                    {local?.usage && (
                      <p>
                        {update && local.usage === "enabled"
                          ? t("Disable this engine before updating.")
                          : t(
                              "Remove the engine configuration before uninstalling.",
                            )}
                      </p>
                    )}
                  </div>
                </div>
                <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
                  {installable && release && templateId ? (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={
                        disabled ||
                        loading ||
                        pending ||
                        local?.usage === "enabled"
                      }
                      aria-label={t(
                        local
                          ? "Update {0} and verify ACP"
                          : "Install {0} and verify ACP",
                        name,
                      )}
                      onClick={() =>
                        void change(templateId, name, release, local)
                      }
                    >
                      {t(local ? "Update and verify" : "Install and verify")}
                    </Button>
                  ) : !local && release?.website ? (
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() =>
                        void openUrlTarget({
                          kind: "url",
                          url: release.website ?? "",
                        }).catch((cause: unknown) => setError(String(cause)))
                      }
                    >
                      {t("Manual installation")}{" "}
                      <ArrowUpRight aria-hidden="true" />
                    </Button>
                  ) : null}
                  {removable &&
                    (confirm === id ? (
                      <>
                        <span className="text-xs">
                          {t(
                            "Uninstall the Yakitori copy of {0} {1}?",
                            name,
                            local.version,
                          )}
                        </span>
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => setConfirm(undefined)}
                        >
                          {t("Cancel")}
                        </Button>
                        <Button
                          size="sm"
                          variant="destructive"
                          disabled={disabled || pending}
                          onClick={() =>
                            void change(id, name, undefined, local)
                          }
                        >
                          {t("Uninstall {0}", name)}
                        </Button>
                      </>
                    ) : (
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        disabled={disabled || pending}
                        aria-label={t("Uninstall {0}", name)}
                        title={t("Uninstall {0}", name)}
                        onClick={() => setConfirm(id)}
                      >
                        <Trash2 aria-hidden="true" />
                      </Button>
                    ))}
                </div>
              </li>
            )
          })}
        </ul>
      )}
    </SidebarDialog>
  )
}
