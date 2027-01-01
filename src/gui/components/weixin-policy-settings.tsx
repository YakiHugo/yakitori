import { ChevronDown, RefreshCw, X } from "lucide-react"
import { useState } from "react"
import {
  isAcpEffortControl,
  isAcpModelControl,
} from "../../protocol/acp-config.ts"
import type { EngineDescriptor } from "../../protocol/engine.ts"
import type {
  WeixinAccountState,
  WeixinPolicy,
  WeixinRpcParams,
  WeixinTarget,
} from "../../protocol/weixin.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import {
  refreshDraftEngineCatalog,
  useEngineStore,
} from "../store/engine-store.ts"
import { useProvidersStore, useSidebarStore } from "../store/renderer-stores.ts"
import { EngineIcon, resolveEngineIdentity } from "./engine-icon.tsx"
import { Button } from "./ui/button.tsx"
import { Select } from "./ui/select.tsx"

const defaultPolicy: WeixinPolicy = {
  primary: { engineId: "yakitori" },
  allowedTargets: [],
  projects: [],
  allowDesktopSessions: false,
  allowDelegation: false,
}

function engineOptions(
  engines: readonly EngineDescriptor[],
  selected?: string,
) {
  return engines
    .filter((item) => !item.preferredEngineId || item.id === selected)
    .map((item) => ({
      value: item.id,
      label: item.label,
      disabled: !item.available || !!item.requiresSignIn,
    }))
}

function TargetFields({
  label,
  target,
  inherit,
  onChange,
}: Readonly<{
  label: string
  target: WeixinTarget | undefined
  inherit?: () => void
  onChange(target: WeixinTarget): void
}>) {
  const { t } = useTranslation()
  const engines = useEngineStore((s) => s.engines)
  const providers = useProvidersStore((s) => s.providers)
  const engineId = target?.engineId ?? ""
  const engine = engines.find((item) => item.id === engineId)
  const identity = resolveEngineIdentity(engineId, engines)
  const native = engineId === "yakitori"
  const refreshing = useEngineStore((s) => s.catalogRefreshing.has(engineId))
  const [error, setError] = useState<string>()
  const options = engineOptions(engines, engineId)
  if (!engine && target)
    options.push({ value: engineId, label: identity.label, disabled: true })
  if (inherit)
    options.unshift({ value: "", label: t("Use main agent"), disabled: false })

  const model = target?.model ?? ""
  const catalog = engine?.catalog
  const external = catalog?.controls.find(isAcpModelControl)
  const nativeModels = native
    ? providers.flatMap((provider) =>
        provider.models
          .filter((item) => item.visible !== false)
          .map((item) => ({
            value: `${provider.name}/${item.id}`,
            label: item.displayName ?? item.id,
            group: {
              id: provider.name,
              label: provider.displayName ?? provider.name,
            },
            efforts: item.efforts,
          })),
      )
    : []
  const models = native ? nativeModels : (external?.options ?? [])
  const efforts = native
    ? nativeModels
        .find((item) => item.value === model)
        ?.efforts?.map((value) => ({
          value,
          label: value,
        }))
    : catalog && Object.hasOwn(catalog.modelOptions, model)
      ? catalog.modelOptions[model]?.find(isAcpEffortControl)?.options
      : undefined
  const effort = target?.reasoningEffort

  return (
    <fieldset className="weixin-target" aria-label={label}>
      <Select
        aria-label={t("Engine")}
        value={engineId}
        options={options}
        triggerContent={
          <>
            {target && <EngineIcon engine={identity} />}
            <span className="min-w-0 flex-1 truncate">
              {target ? identity.label : t("Use main agent")}
            </span>
            <ChevronDown size={14} className="ui-select-chevron" />
          </>
        }
        onValueChange={(id) => {
          if (id === engineId) return
          setError(undefined)
          if (!id) return inherit?.()
          onChange({ engineId: id })
          if (id !== "yakitori") void refreshDraftEngineCatalog(id)
        }}
      />
      {target && (
        <Select
          aria-label={t("Model")}
          value={model}
          maxVisibleOptions={8}
          options={[
            { value: "", label: t("Default model") },
            ...models,
            ...(model && !models.some((m) => m.value === model)
              ? [{ value: model, label: model, disabled: true }]
              : []),
          ]}
          onValueChange={(id) => {
            if (id !== model)
              onChange(id ? { engineId, model: id } : { engineId })
          }}
        />
      )}
      {model && (efforts?.length || effort) ? (
        <Select
          aria-label={t("Reasoning effort")}
          value={effort ?? ""}
          options={[
            { value: "", label: t("Default") },
            ...(efforts ?? []),
            ...(effort && !efforts?.some((e) => e.value === effort)
              ? [{ value: effort, label: effort, disabled: true }]
              : []),
          ]}
          onValueChange={(value) =>
            onChange({
              engineId,
              model,
              ...(value && { reasoningEffort: value }),
            })
          }
        />
      ) : null}
      {engine?.available && !native && !engine.requiresSignIn && (
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          title={t("Refresh models and settings")}
          aria-label={t("Refresh models and settings")}
          disabled={refreshing}
          onClick={() => {
            setError(undefined)
            void refreshDraftEngineCatalog(engineId, true).catch(
              (cause: unknown) => setError(String(cause)),
            )
          }}
        >
          <RefreshCw className={refreshing ? "animate-spin" : undefined} />
        </Button>
      )}
      {error || (target && (!engine?.available || engine.requiresSignIn)) ? (
        <p className="basis-full" role="alert">
          {error ?? t("Check this engine’s connection in Settings.")}
        </p>
      ) : null}
    </fieldset>
  )
}

export function WeixinPolicySettings({
  account,
  pending,
  updateSettings,
}: Readonly<{
  account: WeixinAccountState
  pending: boolean
  updateSettings(patch: WeixinRpcParams["weixin/updateSettings"]): Promise<void>
}>) {
  const { t } = useTranslation()
  const saved = account.policy ?? defaultPolicy
  const [policy, setPolicy] = useState(saved)
  const { allowedTargets, projects } = policy
  const engines = useEngineStore((s) => s.engines)
  const availableProjects = useSidebarStore((s) => s.projects)
  const remaining = availableProjects.filter(
    (project) =>
      project.roots.length &&
      !projects.some((row) => row.projectId === project.id),
  )
  const changed = JSON.stringify(saved) !== JSON.stringify(policy)
  const toggle = (
    key: "allowDesktopSessions" | "allowDelegation",
    label: string,
  ) => (
    <input
      type="checkbox"
      role="switch"
      className="settings-switch"
      aria-label={label}
      aria-checked={policy[key]}
      checked={policy[key]}
      disabled={key === "allowDesktopSessions" && !projects.length}
      onChange={(event) =>
        setPolicy({ ...policy, [key]: event.target.checked })
      }
    />
  )

  return (
    <section>
      <h3 className="settings-section-heading">{t("Super Agent")}</h3>
      <fieldset className="settings-group weixin-policy" disabled={pending}>
        <div className="settings-row weixin-policy-block">
          <h4>{t("Main agent")}</h4>
          <TargetFields
            label={t("Main agent")}
            target={policy.primary}
            onChange={(primary) => setPolicy({ ...policy, primary })}
          />
          <p>
            {t(
              "Each engine controls its own tools and approvals. Check its settings before giving WeChat access.",
            )}
          </p>
        </div>
        <div className="settings-row weixin-policy-block">
          <div className="weixin-policy-line">
            <h4>{t("Additional engines and models")}</h4>
            <Select
              aria-label={t("Add engine")}
              placeholder={t("Add engine")}
              size="sm"
              value={undefined}
              options={engineOptions(engines)}
              onValueChange={(engineId) => {
                setPolicy({
                  ...policy,
                  allowedTargets: [...allowedTargets, { engineId }],
                })
                if (engineId !== "yakitori")
                  void refreshDraftEngineCatalog(engineId)
              }}
            />
          </div>
          <p>
            {t(
              "Only the main agent’s engine and engines you allow here can handle WeChat messages, resume desktop conversations or receive delegated tasks.",
            )}
          </p>
          {allowedTargets.map((target, index) => {
            const label = t("Allowed engine {0}", index + 1)
            return (
              <div key={label} className="weixin-policy-line">
                <TargetFields
                  label={label}
                  target={target}
                  onChange={(next) =>
                    setPolicy({
                      ...policy,
                      allowedTargets: allowedTargets.with(index, next),
                    })
                  }
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t("Remove {0}", label)}
                  onClick={() =>
                    setPolicy({
                      ...policy,
                      allowedTargets: allowedTargets.toSpliced(index, 1),
                    })
                  }
                >
                  <X />
                </Button>
              </div>
            )
          })}
        </div>
        <div className="settings-row weixin-policy-block">
          <div className="weixin-policy-line">
            <h4>{t("WeChat projects")}</h4>
            <Select
              aria-label={t("Add project")}
              size="sm"
              placeholder={t("Add project")}
              disabled={!remaining.length}
              value={undefined}
              options={remaining.map((project) => ({
                value: project.id,
                label: `${project.name} · ${project.roots[0]}`,
              }))}
              onValueChange={(projectId) =>
                setPolicy({ ...policy, projects: [...projects, { projectId }] })
              }
            />
          </div>
          <p>
            {projects.length
              ? t(
                  "When you save, WeChat stays in the current project if it’s still listed. Otherwise, it switches to the first project.",
                )
              : t("WeChat uses the default workspace until you add a project.")}
          </p>
          {projects.map(({ projectId, primary }, index) => {
            const project = availableProjects.find((p) => p.id === projectId)
            const name = project?.name ?? projectId
            return (
              <div
                key={projectId}
                className="weixin-policy-line weixin-project"
              >
                <span
                  title={project?.roots[0] ?? name}
                  className="truncate text-xs"
                >
                  {name}
                </span>
                <TargetFields
                  label={name}
                  target={primary}
                  inherit={() =>
                    setPolicy({
                      ...policy,
                      projects: projects.with(index, { projectId }),
                    })
                  }
                  onChange={(next) =>
                    setPolicy({
                      ...policy,
                      projects: projects.with(index, {
                        projectId,
                        primary: next,
                      }),
                    })
                  }
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t("Remove {0}", name)}
                  onClick={() =>
                    setPolicy({
                      ...policy,
                      projects: projects.toSpliced(index, 1),
                      allowDesktopSessions:
                        projects.length > 1 && policy.allowDesktopSessions,
                    })
                  }
                >
                  <X />
                </Button>
              </div>
            )
          })}
        </div>
        <div className="settings-row">
          <div>
            <h4>{t("Resume desktop conversations")}</h4>
            <p>
              {t(
                "WeChat can read and continue eligible conversations in the selected projects.",
              )}
            </p>
          </div>
          {toggle("allowDesktopSessions", t("Resume desktop conversations"))}
        </div>
        <div className="settings-row">
          <div>
            <h4>{t("Cross-engine delegation")}</h4>
            <p>
              {t(
                "Let Yakitori share tasks with other allowed engines. Each engine’s own tools are managed separately.",
              )}
            </p>
          </div>
          {toggle("allowDelegation", t("Cross-engine delegation"))}
        </div>
        <div className="settings-row">
          <p>
            {t(
              "WeChat continues the current conversation if the new settings allow it. Otherwise, your next message starts a new one.",
            )}
          </p>
          <div className="weixin-actions">
            {changed && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => setPolicy(saved)}
              >
                {t("Discard changes")}
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              disabled={!changed}
              onClick={() =>
                void updateSettings({
                  policy,
                  expectedAccountId: account.accountId,
                  expectedOwnerUserId: account.ownerUserId,
                })
              }
            >
              {t("Save")}
            </Button>
          </div>
        </div>
      </fieldset>
    </section>
  )
}
