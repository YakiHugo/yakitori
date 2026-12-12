import { useEffect } from "react"
import {
  isAcpEffortControl,
  isAcpModelControl,
  resolveDraftControls,
} from "../../protocol/acp-config.ts"
import { type GoalReviewer, isGoalReviewer } from "../../protocol/goal.ts"
import { sortModelCatalog } from "../../protocol/model-catalog-order.ts"
import { nativeRouteError } from "../hooks/use-composer-route.ts"
import { useModelRoutePreview } from "../hooks/use-model-route-preview.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import {
  refreshDraftEngineCatalog,
  useEngineStore,
} from "../store/engine-store.ts"
import { useProvidersStore } from "../store/renderer-stores.ts"
import { displayEffort } from "./model-selector.tsx"
import { Select } from "./ui/select.tsx"

export type ReviewerDraft =
  | GoalReviewer
  | { kind: "native"; selection?: undefined }
  | { kind: "acp"; engineId: string; model?: undefined; effort?: undefined }

// Reading a goal only needs the cached labels. Opening the editor can refresh
// the engine's catalog and validate the route.
export function GoalReviewerLabel({
  reviewer,
}: {
  reviewer: GoalReviewer | undefined
}) {
  const { t } = useTranslation()
  const providers = useProvidersStore((state) => state.providers)
  const engines = useEngineStore((state) => state.engines)
  if (!reviewer || reviewer.kind === "self") return t("Follow conversation")
  if (reviewer.kind === "native") {
    const { provider, model, effort } = reviewer.selection
    const selected = providers
      .find((entry) => entry.name === provider)
      ?.models.find((entry) => entry.id === model)
    return [
      "Yakitori",
      selected?.displayName ?? model,
      effort && displayEffort(effort, t),
    ]
      .filter(Boolean)
      .join(" · ")
  }
  const engine = engines.find((entry) => entry.id === reviewer.engineId)
  const controls = engine?.catalog
    ? resolveDraftControls(engine.catalog, [reviewer.model])
    : []
  const labels = [reviewer.model, reviewer.effort].map(
    (choice) =>
      choice &&
      (controls
        .find((control) => control.id === choice.configId)
        ?.options.find((option) => option.value === choice.value)?.label ??
        choice.value),
  )
  return [engine?.label ?? reviewer.engineId, ...labels]
    .filter(Boolean)
    .join(" · ")
}

export function useReviewerControls(
  draft: ReviewerDraft,
  onChange: (next: ReviewerDraft) => void,
) {
  const { t } = useTranslation()
  const providers = useProvidersStore((state) => state.providers)
  const engines = useEngineStore((state) => state.engines)
  const native = draft.kind === "native" ? draft.selection : undefined
  const external = draft.kind === "acp" ? draft : undefined
  const engineId = external?.engineId
  const engine = engines.find((entry) => entry.id === engineId)
  const refreshing = useEngineStore((state) =>
    engineId ? state.catalogRefreshing.has(engineId) : false,
  )
  useEffect(() => {
    if (engineId) void refreshDraftEngineCatalog(engineId)
  }, [engineId])

  const route = useModelRoutePreview(native)
  const controls = engine?.catalog
    ? resolveDraftControls(
        engine.catalog,
        external?.model ? [external.model] : [],
      )
    : []
  const modelControl = controls.find(isAcpModelControl)
  const effortControl = controls.find(
    (control) => control !== modelControl && isAcpEffortControl(control),
  )
  const nativeModels = providers
    .filter((provider) => provider.availability !== "requires_login")
    .flatMap((provider) =>
      sortModelCatalog(
        provider.models.filter((model) => model.visible !== false),
      ).map((model) => ({
        value: JSON.stringify([provider.name, model.id]),
        label: model.displayName ?? model.id,
        group: {
          id: provider.name,
          label: provider.displayName ?? provider.name,
        },
        model,
      })),
    )
  const selected = nativeModels.find(
    (item) =>
      item.group.id === native?.provider && item.model.id === native.model,
  )
  const models = external ? (modelControl?.options ?? []) : nativeModels
  const modelValue = external ? external.model?.value : selected?.value
  const effortValue = external?.effort?.value ?? native?.effort
  const efforts = external
    ? (effortControl?.options ?? [])
    : (
        route?.preview?.efforts ??
        (selected?.model.effortStyle === "none"
          ? []
          : (selected?.model.efforts ?? []))
      ).map((value) => ({ value, label: displayEffort(value, t) }))
  const pending = native ? !route : !!engineId && refreshing
  const invalidModel =
    (native && !selected) ||
    (external &&
      (!engine?.available ||
        (external.model &&
          (modelControl?.id !== external.model.configId ||
            !models.some((item) => item.value === modelValue)))))
  const invalidEffort =
    (external?.effort && external.effort.configId !== effortControl?.id) ||
    (effortValue && !efforts.some((item) => item.value === effortValue))
  const error =
    route?.error ??
    nativeRouteError(route?.preview, t) ??
    (invalidModel || invalidEffort
      ? t("This review selection is unavailable. Choose another one.")
      : draft.kind !== "self" && !models.length
        ? t("No models available to choose.")
        : undefined)

  return {
    reviewer: !pending && !error && isGoalReviewer(draft) ? draft : undefined,
    controls: (
      <fieldset className="flex min-w-0 shrink-0 flex-col gap-2">
        <legend className="mb-2 text-detail font-medium">
          {t("Independent review")}
        </legend>
        <Select
          className="w-full"
          aria-label={t("Review engine")}
          value={engineId ? `acp:${engineId}` : draft.kind}
          placeholder={engineId ?? t("Engine")}
          options={[
            { value: "self", label: t("Self (follow this conversation)") },
            {
              value: "native",
              label: "Yakitori",
              disabled: !nativeModels.length,
            },
            ...engines
              .filter((entry) => entry.kind === "acp" && entry.available)
              .map((entry) => ({
                value: `acp:${entry.id}`,
                label: entry.label,
              })),
          ]}
          onValueChange={(value) => {
            if (value === "self") onChange({ kind: "self" })
            else if (value === "native") onChange({ kind: "native" })
            else onChange({ kind: "acp", engineId: value.slice(4) })
          }}
        />
        {draft.kind !== "self" ? (
          <Select
            className="w-full"
            aria-label={t("Review model")}
            options={models}
            value={modelValue}
            disabled={!models.length}
            placeholder={
              native?.model ?? external?.model?.value ?? t("Select model")
            }
            onValueChange={(value) => {
              if (external && modelControl) {
                onChange({
                  kind: "acp",
                  engineId: external.engineId,
                  model: { configId: modelControl.id, value, explicit: true },
                })
              } else {
                const chosen = nativeModels.find((item) => item.value === value)
                if (chosen)
                  onChange({
                    kind: "native",
                    selection: {
                      provider: chosen.group.id,
                      model: chosen.model.id,
                    },
                  })
              }
            }}
          />
        ) : null}
        {(native || external?.model) && (efforts.length > 0 || effortValue) ? (
          <div className="flex items-center justify-between gap-2">
            <span className="shrink-0 text-xs text-muted-foreground">
              {t("Reasoning effort")}
            </span>
            <Select
              aria-label={t("Reasoning effort")}
              size="sm"
              options={[{ value: "", label: t("Default") }, ...efforts]}
              value={effortValue ?? ""}
              placeholder={effortValue ?? t("Default")}
              onValueChange={(value) => {
                if (native)
                  onChange({
                    kind: "native",
                    selection: {
                      provider: native.provider,
                      model: native.model,
                      ...(value ? { effort: value } : {}),
                    },
                  })
                if (external?.model)
                  onChange({
                    kind: "acp",
                    engineId: external.engineId,
                    model: external.model,
                    ...(value && effortControl
                      ? {
                          effort: {
                            configId: effortControl.id,
                            value,
                            explicit: true,
                          },
                        }
                      : {}),
                  })
              }}
            />
          </div>
        ) : null}
        <p className="text-xs text-muted-foreground">
          {draft.kind === "self"
            ? t(
                "A separate review uses this conversation’s model and reasoning effort.",
              )
            : t(
                "The selected engine will receive the goal, execution results, and relevant workspace evidence.",
              )}
        </p>
        {pending ? (
          <span className="text-xs text-muted-foreground">
            {t("Loading models…")}
          </span>
        ) : error ? (
          <span role="alert" className="text-xs text-destructive">
            {error}
          </span>
        ) : null}
      </fieldset>
    ),
  }
}
