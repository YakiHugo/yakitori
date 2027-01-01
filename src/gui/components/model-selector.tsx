import { Check, ChevronLeft, MessageSquare, Zap } from "lucide-react"
import {
  type CSSProperties,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react"
import {
  type AcpConfigControl,
  isAcpEffortControl,
  isAcpModeControl,
  isAcpModelControl,
} from "../../protocol/acp-config.ts"
import type { ApiProviderModel } from "../../protocol/application.ts"
import type { ModelSelection } from "../../protocol/events.ts"
import { sortModelCatalog } from "../../protocol/model-catalog-order.ts"
import type { ModelRoutePreview } from "../../protocol/model-routing.ts"
import { useModelRoutePreview } from "../hooks/use-model-route-preview.ts"
import type { Message, Translate } from "../i18n/messages.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { isUnmodifiedEscape } from "../lib/escape-key.ts"
import { cn } from "../lib/utils.ts"
import {
  useProvidersStore,
  useSessionStore,
  useUiOverlayStore,
} from "../store/renderer-stores.ts"
import { resolveEffectiveModel } from "../store/session-state.ts"
import { MateModeOptions } from "./mate-mode-options.tsx"
import { ProviderLogo } from "./provider-logo.tsx"
import { Select } from "./ui/select.tsx"

const effortLabels = new Map<string, Message>([
  ["none", "None"],
  ["minimal", "Minimal"],
  ["low", "Low"],
  ["medium", "Medium"],
  ["high", "High"],
  ["xhigh", "Xhigh"],
  ["max", "Max"],
  ["ultra", "Ultra"],
])

export function displayEffort(effort: string, t: Translate): string {
  const label = effortLabels.get(effort)
  if (label !== undefined) return t(label)
  return effort
    .split(/[-_]/)
    .map((part) => `${part.charAt(0).toUpperCase()}${part.slice(1)}`)
    .join(" ")
}

function hasEffortControls(model: ApiProviderModel | undefined): boolean {
  return (
    (model?.effortStyle !== "none" && (model?.efforts?.length ?? 0) > 0) ||
    model?.speeds !== undefined
  )
}

type EngineModelControls = Readonly<{
  controls: readonly AcpConfigControl[]
  selectedModel?: string | undefined
  disabled?: boolean
  onConfigure(configId: string, value: string): void
}>

type NativeModelSelectorProps = Readonly<{
  routePreview?: Readonly<{ value: ModelRoutePreview | undefined }>
  selection?: ModelSelection | undefined
  onChange?: (selection: ModelSelection | undefined) => void
}>

export function ModelSelector({
  engine,
  ...native
}: NativeModelSelectorProps & Readonly<{ engine?: EngineModelControls }> = {}) {
  return engine ? (
    <EngineModelSelector {...engine} />
  ) : (
    <NativeModelSelector {...native} />
  )
}

function NativeModelSelector({
  selection,
  onChange,
  routePreview,
}: NativeModelSelectorProps) {
  const { t } = useTranslation()
  const sessionId = useSessionStore((state) => state.selection.sessionId)
  const apiBase = useSessionStore((state) => state.apiBase)
  const providers = useProvidersStore((state) => state.providers)
  const defaultProvider = useProvidersStore((state) => state.defaultProvider)
  const defaultModel = useProvidersStore((state) => state.defaultModel)
  const userPreference = useProvidersStore((state) => state.userPreference)
  const sessionCurrent = useSessionStore((state) =>
    state.selection.sessionId === undefined
      ? state.draftModelSelection
      : state.modelSelections[state.selection.sessionId],
  )
  const setModelSelection = useSessionStore((state) => state.setModelSelection)
  const modelPickerRevision = useUiOverlayStore(
    (state) => state.modelPickerRevision,
  )
  const current = onChange === undefined ? sessionCurrent : selection
  const changeSelection = (value: ModelSelection | undefined) => {
    if (onChange) onChange(value)
    else setModelSelection(sessionId, value)
  }
  const [menu, setMenu] = useState<PickerMenu>()
  const lastPickerRevision = useRef(modelPickerRevision)

  useEffect(() => {
    if (lastPickerRevision.current === modelPickerRevision) return
    lastPickerRevision.current = modelPickerRevision
    if (onChange === undefined) setMenu("model")
  }, [modelPickerRevision, onChange])

  const availableProviders = providers
    .filter((provider) => provider.availability !== "requires_login")
    .map((provider) => ({
      ...provider,
      models: sortModelCatalog(
        provider.models.filter((model) => model.visible !== false),
      ),
    }))
  const effective = resolveEffectiveModel({
    sessionCurrent: current,
    userPreference,
    defaultProvider,
    defaultModel,
  })
  const ownPreview = useModelRoutePreview(
    routePreview === undefined ? effective : undefined,
    {},
    onChange === undefined ? sessionId : undefined,
  )
  const preview = routePreview?.value ?? ownPreview?.preview
  const effectiveEntry =
    effective === undefined
      ? undefined
      : providers
          .find(
            (provider) =>
              provider.name === effective.provider &&
              provider.availability !== "requires_login",
          )
          ?.models.find((model) => model.id === effective.model)
  const chatOnly =
    (preview === undefined
      ? effectiveEntry?.toolPolicy
      : preview.toolPolicy) === "chat_only"
  const modelLabel =
    effectiveEntry?.displayName ?? effectiveEntry?.id ?? t("Select model")
  const hasAvailableModels = availableProviders.some(
    (provider) => provider.models.length > 0,
  )
  const efforts =
    preview?.efforts ??
    (effectiveEntry?.effortStyle === "none"
      ? undefined
      : effectiveEntry?.efforts)
  const speeds = preview?.speeds ?? effectiveEntry?.speeds
  const fast = effectiveEntry !== undefined && effective?.speed === "fast"
  const effortMenuAvailable =
    fast || (efforts?.length ?? 0) > 0 || (speeds?.length ?? 0) > 0
  // Side chats own their model selection. Only the main picker uses the
  // selected native session, and the server decides whether it has a Mate.
  const mateOptions =
    onChange === undefined && sessionId && menu !== undefined ? (
      <MateModeOptions
        key={`${apiBase}:${sessionId}`}
        apiBase={apiBase}
        sessionId={sessionId}
      />
    ) : null
  // An unpinned effort runs at the model's catalog default; show that stop
  // instead of an empty slider.
  const defaultEffort =
    preview === undefined
      ? effectiveEntry?.defaultEffort
      : preview.defaultEffort
  const currentEffort =
    effectiveEntry === undefined
      ? undefined
      : (effective?.effort ??
        (defaultEffort !== undefined && efforts?.includes(defaultEffort)
          ? defaultEffort
          : undefined))

  const peak =
    currentEffort !== undefined &&
    efforts !== undefined &&
    currentEffort === efforts[efforts.length - 1]

  const update = (patch: {
    provider: string
    model: string
    effort?: string
    speed?: string
  }) => {
    changeSelection({
      provider: patch.provider,
      model: patch.model,
      ...(patch.effort === undefined ? {} : { effort: patch.effort }),
      ...(patch.speed === undefined ? {} : { speed: patch.speed }),
    })
  }

  const selectModel = (provider: string, model: string) => {
    const entry = providers
      .find((candidate) => candidate.name === provider)
      ?.models.find((candidate) => candidate.id === model)
    if (effective?.provider === provider && effective.model === model) {
      setMenu(hasEffortControls(entry) ? "effort" : undefined)
      return
    }
    const keepEffort =
      effective?.effort !== undefined &&
      entry?.effortStyle !== "none" &&
      (entry?.efforts?.includes(effective.effort) ?? false)
    const keepSpeed =
      effective?.speed !== undefined &&
      (entry?.speeds?.includes(effective.speed) ?? false)
    update({
      provider,
      model,
      ...(keepEffort && effective?.effort !== undefined
        ? { effort: effective.effort }
        : {}),
      ...(keepSpeed && effective?.speed !== undefined
        ? { speed: effective.speed }
        : {}),
    })
    setMenu(hasEffortControls(entry) ? "effort" : undefined)
  }

  const selectEffort = (effort: string | undefined) => {
    if (effective === undefined) return
    update({
      provider: effective.provider,
      model: effective.model,
      ...(effort === undefined ? {} : { effort }),
      ...(effective.speed === undefined ? {} : { speed: effective.speed }),
    })
  }

  const toggleSpeed = () => {
    if (effective === undefined) return
    update({
      provider: effective.provider,
      model: effective.model,
      ...(effective.effort === undefined ? {} : { effort: effective.effort }),
      ...(fast ? {} : { speed: "fast" }),
    })
  }

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      {chatOnly ? (
        <span
          role="status"
          title={t("No tools or file access")}
          className="inline-flex items-center gap-1 rounded-full bg-muted/70 px-2 py-0.5 text-[11px] text-muted-foreground"
        >
          <MessageSquare className="size-3 shrink-0" aria-hidden="true" />
          {t("Chat only")}
        </span>
      ) : null}
      <ModelPicker
        menu={menu}
        setMenu={setMenu}
        firstMenu={
          effective !== undefined && effortMenuAvailable ? "effort" : "model"
        }
        modelLabel={modelLabel}
        effortLabel={
          currentEffort === undefined
            ? undefined
            : displayEffort(currentEffort, t)
        }
        peak={peak}
        fast={fast}
        backLabel={effortMenuAvailable ? t("Back to effort") : undefined}
        showModelLink
        settingsLead={
          fast || speeds?.includes("fast") ? (
            <button
              type="button"
              aria-label={fast ? t("Use standard speed") : t("Use fast speed")}
              title={fast ? t("Fast speed") : t("Standard speed")}
              data-speed-toggle=""
              onClick={toggleSpeed}
              className="grid size-8 place-items-center rounded-full transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <Zap
                className={cn(
                  "size-4",
                  fast
                    ? "fill-blue-500 text-blue-500"
                    : "text-muted-foreground",
                )}
              />
            </button>
          ) : undefined
        }
        settings={
          effective === undefined ? undefined : (
            <>
              {efforts?.length ? (
                <EffortSlider
                  efforts={efforts}
                  current={currentEffort}
                  fast={fast}
                  onChange={selectEffort}
                />
              ) : (
                <p className="px-2 pt-4 pb-2 text-center text-xs text-muted-foreground">
                  {t("This model has no reasoning effort levels.")}
                </p>
              )}
              {mateOptions}
            </>
          )
        }
        models={
          menu === undefined ? undefined : (
            <>
              <div className="space-y-2">
                {availableProviders
                  .filter((provider) => provider.models.length > 0)
                  .map((provider) => (
                    <fieldset key={provider.name} className="min-w-0">
                      <legend className="flex w-full items-center gap-2 px-2.5 py-1.5 text-xs font-medium text-muted-foreground">
                        <ProviderLogo preset={provider.name} size={14} />
                        <span className="truncate">
                          {provider.displayName ?? provider.name}
                        </span>
                      </legend>
                      {provider.models.map((model) => (
                        <ModelChoice
                          key={model.id}
                          selected={
                            effective?.provider === provider.name &&
                            effective.model === model.id
                          }
                          trailing={
                            model.toolPolicy === "chat_only"
                              ? t("Chat only")
                              : undefined
                          }
                          onClick={() => selectModel(provider.name, model.id)}
                        >
                          {model.displayName ?? model.id}
                        </ModelChoice>
                      ))}
                    </fieldset>
                  ))}
              </div>
              {!hasAvailableModels ? (
                <div className="px-2.5 py-2">
                  <p className="mb-2 text-xs text-muted-foreground">
                    {t("No models available to choose.")}
                  </p>
                  <button
                    type="button"
                    className="text-xs underline"
                    onClick={() => {
                      setMenu(undefined)
                      useUiOverlayStore.getState().openSettings("providers")
                    }}
                  >
                    {t("Manage accounts")}
                  </button>
                </div>
              ) : null}
              {availableProviders.some((provider) => provider.catalogError) ? (
                <button
                  type="button"
                  className="px-2.5 py-2 text-xs underline"
                  onClick={() => {
                    setMenu(undefined)
                    useUiOverlayStore.getState().openSettings("providers")
                  }}
                >
                  {t("Some accounts need attention")}
                </button>
              ) : null}
              {!effortMenuAvailable && mateOptions}
            </>
          )
        }
      />
    </div>
  )
}

function EngineModelSelector({
  controls,
  selectedModel,
  disabled = false,
  onConfigure,
}: EngineModelControls) {
  const { t } = useTranslation()
  const [menu, setMenu] = useState<PickerMenu>()
  const model = controls.find(isAcpModelControl)
  const effort = controls.find(
    (control) => control !== model && isAcpEffortControl(control),
  )
  const extraControls = controls.filter(
    (control) =>
      control !== model && control !== effort && !isAcpModeControl(control),
  )
  const firstControl = model ?? effort ?? extraControls[0]
  if (!firstControl) return null

  const currentModelLabel = firstControl.options.find(
    (option) => option.value === firstControl.value,
  )?.label
  const restoreFailed =
    model !== undefined &&
    selectedModel !== undefined &&
    selectedModel !== model.value
  const modelLabel =
    restoreFailed &&
    (!model?.options.some((option) => option.value === selectedModel) ||
      currentModelLabel === undefined)
      ? t("Choose another model")
      : (currentModelLabel ?? firstControl.value)
  const effortLabels = new Map(
    effort?.options.map(({ value, label }) => [value, label]),
  )
  const effortLabel =
    effort === undefined
      ? undefined
      : (effortLabels.get(effort.value) ?? effort.value)
  const hasSettings = effort !== undefined || extraControls.length > 0

  const configure = (control: AcpConfigControl, value: string) => {
    // A failed restore can be repaired by explicitly picking the engine's current model.
    if (
      !disabled &&
      (value !== control.value || (control === model && restoreFailed))
    )
      onConfigure(control.id, value)
  }

  const modelGroups = new Map<
    string | undefined,
    {
      label: string | undefined
      options: AcpConfigControl["options"][number][]
    }
  >()
  if (menu === "model") {
    for (const option of model?.options ?? []) {
      const key = option.group?.id
      const group = modelGroups.get(key)
      if (group) group.options.push(option)
      else
        modelGroups.set(key, { label: option.group?.label, options: [option] })
    }
  }

  return (
    <ModelPicker
      menu={menu}
      setMenu={setMenu}
      firstMenu={hasSettings ? "effort" : "model"}
      modelLabel={modelLabel}
      effortLabel={firstControl === effort ? undefined : effortLabel}
      peak={
        effort !== undefined && effort.value === effort.options.at(-1)?.value
      }
      triggerLabel={model ? t("Select model and effort") : t("Engine settings")}
      backLabel={
        effort
          ? t("Back to effort")
          : hasSettings
            ? t("Engine settings")
            : undefined
      }
      showModelLink={model !== undefined}
      disabled={disabled}
      keepTriggerLabel
      settings={
        <>
          {effort !== undefined ? (
            effort.options.length <= 6 ? (
              <EffortSlider
                efforts={effort.options.map(({ value }) => value)}
                current={effort.value}
                optionLabel={(value) => effortLabels.get(value) ?? value}
                disabled={disabled}
                commitOnRelease
                onChange={(value) => configure(effort, value)}
              />
            ) : (
              <Select
                size="sm"
                className="mt-3 w-full"
                aria-label={effort.label}
                value={effort.value}
                options={effort.options}
                disabled={disabled}
                onValueChange={(value) => configure(effort, value)}
              />
            )
          ) : null}
          {extraControls.length > 0 ? (
            <div className="mt-3 space-y-2.5 border-t border-border pt-2.5">
              {extraControls.map((control) => (
                <fieldset
                  key={control.id}
                  className="min-w-0"
                  disabled={disabled}
                >
                  <legend className="mb-1 text-xs font-medium text-muted-foreground">
                    {control.label}
                  </legend>
                  {control.options.length <= 3 ? (
                    <div className="flex gap-0.5 rounded-lg bg-muted p-0.5">
                      {control.options.map((option) => (
                        <button
                          key={option.value}
                          type="button"
                          aria-pressed={option.value === control.value}
                          title={option.label}
                          className="min-w-0 flex-1 truncate rounded-md px-1.5 py-1 text-xs text-muted-foreground outline-ring hover:text-foreground focus-visible:outline-2 aria-pressed:bg-background aria-pressed:text-foreground disabled:opacity-50"
                          onClick={() => configure(control, option.value)}
                        >
                          {option.label}
                        </button>
                      ))}
                    </div>
                  ) : (
                    <Select
                      size="sm"
                      className="w-full"
                      aria-label={control.label}
                      value={control.value}
                      options={control.options}
                      disabled={disabled}
                      onValueChange={(value) => configure(control, value)}
                    />
                  )}
                </fieldset>
              ))}
            </div>
          ) : null}
        </>
      }
      models={
        <div className="space-y-2">
          {model &&
            Array.from(modelGroups, ([id, group]) => {
              const choices = group.options.map((option) => (
                <ModelChoice
                  key={option.value}
                  selected={!restoreFailed && option.value === model.value}
                  disabled={disabled}
                  onClick={() => {
                    setMenu(hasSettings ? "effort" : undefined)
                    configure(model, option.value)
                  }}
                >
                  {option.label}
                </ModelChoice>
              ))
              return group.label === undefined ? (
                <div key="ungrouped">{choices}</div>
              ) : (
                <fieldset key={`group:${id}`} className="min-w-0">
                  <legend className="w-full truncate px-2.5 py-1.5 text-xs font-medium text-muted-foreground">
                    {group.label}
                  </legend>
                  {choices}
                </fieldset>
              )
            })}
        </div>
      }
    />
  )
}

type PickerMenu = "model" | "effort"

function ModelPicker({
  menu,
  setMenu,
  firstMenu,
  modelLabel,
  effortLabel,
  fast = false,
  peak,
  triggerLabel,
  backLabel,
  disabled = false,
  keepTriggerLabel = false,
  showModelLink,
  settingsLead,
  settings,
  models,
}: Readonly<{
  menu: PickerMenu | undefined
  setMenu(menu: PickerMenu | undefined): void
  firstMenu: PickerMenu
  modelLabel: string
  effortLabel: string | undefined
  fast?: boolean
  peak: boolean
  triggerLabel?: string
  backLabel: string | undefined
  disabled?: boolean
  keepTriggerLabel?: boolean
  showModelLink: boolean
  settingsLead?: ReactNode
  settings: ReactNode
  models: ReactNode
}>) {
  const { t } = useTranslation()
  const previousMenu = useRef(menu)
  const selectorRef = useRef<HTMLDivElement>(null)
  const popoverRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const settingsOpen = menu === "effort" && settings !== undefined

  useLayoutEffect(() => {
    const previous = previousMenu.current
    previousMenu.current = menu
    if (previous === undefined || menu === undefined || previous === menu)
      return
    const panel = popoverRef.current
    const target =
      menu === "effort"
        ? (panel?.querySelector<HTMLElement>(
            '[role="slider"]:not([aria-disabled="true"])',
          ) ??
          panel?.querySelector<HTMLElement>(
            "[data-speed-toggle], [data-model-link]:not(:disabled)",
          ))
        : panel?.querySelector<HTMLElement>(
            "[data-effort-back], [aria-pressed]",
          )
    target?.focus()
  }, [menu])

  useLayoutEffect(() => {
    if (menu === undefined) return
    const popover = popoverRef.current
    const content = popover?.firstElementChild
    const selector = selectorRef.current
    if (!popover || !(content instanceof HTMLElement) || !selector) return
    const measure = () => {
      popover.style.height = `${content.offsetHeight + popover.clientTop * 2}px`
      const anchor = selector.getBoundingClientRect()
      const center = anchor.left + anchor.width / 2
      const halfWidth = popover.offsetWidth / 2
      const visibleCenter = Math.max(
        16 + halfWidth,
        Math.min(center, window.innerWidth - 16 - halfWidth),
      )
      popover.style.left = `calc(50% + ${visibleCenter - center}px)`
    }
    measure()
    const observer =
      typeof ResizeObserver === "undefined"
        ? undefined
        : new ResizeObserver(measure)
    observer?.observe(content)
    observer?.observe(selector)
    window.addEventListener("resize", measure)
    window.addEventListener("scroll", measure, true)
    return () => {
      observer?.disconnect()
      window.removeEventListener("resize", measure)
      window.removeEventListener("scroll", measure, true)
    }
  }, [menu])

  useEffect(() => {
    if (menu === undefined) return
    const closeOnEscape = (event: KeyboardEvent) => {
      if (
        !isUnmodifiedEscape(event) ||
        (keepTriggerLabel &&
          (event.defaultPrevented ||
            !triggerRef.current?.getClientRects().length))
      )
        return
      event.preventDefault()
      event.stopPropagation()
      setMenu(undefined)
      if (keepTriggerLabel) triggerRef.current?.focus()
    }
    document.addEventListener("keydown", closeOnEscape)
    return () => document.removeEventListener("keydown", closeOnEscape)
  }, [menu, setMenu, keepTriggerLabel])

  const showCurrent = menu === undefined || keepTriggerLabel
  const heading = (
    <>
      <span
        className={cn(
          "max-w-full truncate text-[14px] leading-5 font-semibold text-blue-600 dark:text-blue-400",
          peak && "effort-peak-label",
        )}
      >
        {effortLabel ?? (!keepTriggerLabel ? t("Automatic") : null)}
      </span>
      <span className="mt-0.5 block max-w-full truncate text-center text-[13px] font-normal text-muted-foreground">
        {modelLabel}
      </span>
    </>
  )

  return (
    <div ref={selectorRef} className="relative flex min-w-0 items-center">
      {menu !== undefined ? (
        <div
          aria-hidden="true"
          className="fixed inset-0 z-10"
          onClick={() => setMenu(undefined)}
        />
      ) : null}
      <button
        ref={triggerRef}
        type="button"
        aria-label={triggerLabel ?? t("Select model and effort")}
        aria-expanded={menu !== undefined}
        data-size="sm"
        data-variant="ghost"
        disabled={disabled}
        onClick={() => setMenu(menu === undefined ? firstMenu : undefined)}
        className={cn(
          "ui-select-trigger relative z-20 max-w-64",
          keepTriggerLabel && "shrink",
          showCurrent
            ? "flex"
            : "grid w-40 grid-cols-[0.875rem_minmax(0,1fr)_0.875rem] text-center",
        )}
      >
        {showCurrent ? (
          <>
            {fast ? (
              <Zap className="size-3.5 shrink-0 fill-blue-500 text-blue-500" />
            ) : null}
            <span className="min-w-0 truncate">{modelLabel}</span>
            {effortLabel === undefined ? null : (
              <span
                className={
                  keepTriggerLabel
                    ? "max-w-24 min-w-0 shrink-2 truncate text-muted-foreground"
                    : "shrink-0 text-muted-foreground"
                }
              >
                {effortLabel}
              </span>
            )}
          </>
        ) : (
          <>
            <span aria-hidden="true" />
            <span className="min-w-0 truncate text-muted-foreground">
              {menu === "effort" ? t("Select effort") : t("Select model")}
            </span>
          </>
        )}
      </button>
      {menu !== undefined ? (
        <div
          ref={popoverRef}
          data-model-picker=""
          className="ui-select-panel composer-control-popover absolute bottom-full left-1/2 z-20 mb-2 text-sm"
        >
          {settingsOpen ? (
            <div
              className={
                keepTriggerLabel
                  ? "max-h-[min(27rem,50vh)] overflow-y-auto p-3.5"
                  : "max-h-[65vh] overflow-y-auto p-3.5"
              }
            >
              <div className="grid grid-cols-[2.25rem_1fr_2.25rem] items-start">
                {settingsLead ?? <span />}
                {showModelLink ? (
                  <button
                    type="button"
                    aria-label={t("Select model")}
                    data-model-link={keepTriggerLabel ? "" : undefined}
                    disabled={disabled}
                    onClick={() => setMenu("model")}
                    className="mx-auto flex max-w-full flex-col items-center rounded-lg px-2 py-0.5 text-center transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                  >
                    {heading}
                  </button>
                ) : (
                  <div className="min-w-0 text-center">{heading}</div>
                )}
                <span />
              </div>
              {settings}
            </div>
          ) : (
            <div className="max-h-[min(27rem,50vh)] overflow-y-auto p-2">
              <div className="flex items-center gap-1 px-1 pt-0.5 pb-1.5">
                {backLabel === undefined ? null : (
                  <button
                    type="button"
                    aria-label={backLabel}
                    data-effort-back=""
                    onClick={() => setMenu("effort")}
                    className="grid size-7 place-items-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <ChevronLeft className="size-4" />
                  </button>
                )}
                <span className="px-1 text-xs font-medium text-muted-foreground">
                  {t("Select model")}
                </span>
              </div>
              {models}
            </div>
          )}
        </div>
      ) : null}
    </div>
  )
}

function ModelChoice({
  selected,
  disabled = false,
  trailing,
  onClick,
  children,
}: Readonly<{
  selected: boolean
  disabled?: boolean
  trailing?: string | undefined
  onClick(): void
  children: ReactNode
}>) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      disabled={disabled}
      onClick={onClick}
      className="ui-select-choice w-full gap-2 text-left disabled:opacity-50"
    >
      <span className="min-w-0 flex-1 truncate">{children}</span>
      {trailing ? (
        <span className="shrink-0 text-[11px] text-muted-foreground">
          {trailing}
        </span>
      ) : null}
      {selected ? (
        <Check aria-hidden="true" className="ui-select-indicator size-3.5" />
      ) : null}
    </button>
  )
}

const particleSeeds = Array.from({ length: 16 }, (_, index) => ({
  id: `effort-particle-${index}`,
  index,
}))

function EffortSlider({
  efforts,
  current,
  fast = false,
  optionLabel,
  disabled = false,
  commitOnRelease = false,
  onChange,
}: Readonly<{
  efforts: readonly string[]
  current: string | undefined
  fast?: boolean
  optionLabel?: (effort: string) => string
  disabled?: boolean
  commitOnRelease?: boolean
  onChange(effort: string): void
}>) {
  const { locale, t } = useTranslation()
  const track = useRef<HTMLDivElement>(null)
  const [pointerEffort, setPointerEffort] = useState<string>()
  const displayedEffort =
    !disabled && pointerEffort !== undefined ? pointerEffort : current
  const index =
    displayedEffort === undefined ? -1 : efforts.indexOf(displayedEffort)
  const last = efforts.length - 1
  const peak = index >= 0 && index === last
  const particleCount = Math.round((16 * (index + 1)) / efforts.length)
  const position = (stop: number) =>
    last === 0 ? "50%" : `calc(14px + (100% - 28px) * ${stop / last})`
  const label = (effort: string) =>
    optionLabel?.(effort) ??
    (locale === "en" ? effort : displayEffort(effort, t))

  const effortAtPointer = (clientX: number) => {
    const rect = track.current?.getBoundingClientRect()
    if (!rect || rect.width === 0) return
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width))
    const stop = Math.round(ratio * last)
    return efforts[stop]
  }
  const pickFromPointer = (clientX: number) => {
    const effort = effortAtPointer(clientX)
    if (commitOnRelease) setPointerEffort(effort)
    else if (effort !== undefined && effort !== current) onChange(effort)
  }

  return (
    <div className="px-1 pt-4 pb-0.5">
      <div
        ref={track}
        role="slider"
        aria-label={t("Reasoning effort")}
        aria-disabled={disabled || undefined}
        aria-valuemin={0}
        aria-valuemax={last}
        aria-valuenow={index < 0 ? undefined : index}
        aria-valuetext={
          displayedEffort === undefined
            ? t("Automatic (provider default)")
            : label(displayedEffort)
        }
        data-peak={peak}
        tabIndex={disabled ? -1 : 0}
        onKeyDown={(event) => {
          if (disabled) return
          const step =
            event.key === "ArrowRight" || event.key === "ArrowUp"
              ? 1
              : event.key === "ArrowLeft" || event.key === "ArrowDown"
                ? -1
                : 0
          if (step === 0) return
          event.preventDefault()
          const next = Math.min(
            last,
            Math.max(0, (index < 0 ? 0 : index) + step),
          )
          const effort = efforts[next]
          if (effort !== undefined) onChange(effort)
        }}
        onPointerDown={(event) => {
          if (disabled || (commitOnRelease && event.button !== 0)) return
          event.currentTarget.setPointerCapture(event.pointerId)
          pickFromPointer(event.clientX)
        }}
        onPointerMove={(event) => {
          if (
            !disabled &&
            event.currentTarget.hasPointerCapture(event.pointerId)
          )
            pickFromPointer(event.clientX)
        }}
        onPointerUp={
          commitOnRelease
            ? (event) => {
                if (
                  disabled ||
                  !event.currentTarget.hasPointerCapture(event.pointerId)
                )
                  return
                // External engines accept one configuration request at a time.
                const effort = effortAtPointer(event.clientX)
                if (effort !== undefined && effort !== current) onChange(effort)
              }
            : undefined
        }
        onLostPointerCapture={
          commitOnRelease ? () => setPointerEffort(undefined) : undefined
        }
        className={cn(
          "effort-slider-track relative h-6 w-full cursor-pointer rounded-full bg-muted outline-none ring-1 ring-foreground/5 focus-visible:ring-2 focus-visible:ring-ring aria-disabled:cursor-default aria-disabled:opacity-50",
          commitOnRelease && "touch-none",
        )}
      >
        {index >= 0 ? (
          <div
            data-peak={peak}
            className="effort-slider-fill absolute inset-y-0 left-0 rounded-full transition-[width] duration-300 ease-out"
            style={{
              width: peak ? "100%" : `calc(${position(index)} + 14px)`,
            }}
          >
            {fast || peak
              ? particleSeeds
                  .slice(0, particleCount)
                  .map(({ id, index: particle }) => {
                    const size =
                      particle % 5 === 0 ? 3 : particle % 3 === 0 ? 2.5 : 2
                    const duration =
                      (3.2 + ((particle * 7) % 6) * 0.35) * (peak ? 0.85 : 1)
                    return (
                      <span
                        key={id}
                        aria-hidden="true"
                        className="effort-slider-particle"
                        style={
                          {
                            left: `${4 + ((particle + 0.5 + (((particle * 7) % 5) - 2) * 0.1) / particleCount) * 87}%`,
                            top: `${4 + ((particle * 11) % 15)}px`,
                            width: size,
                            height: size,
                            animationDuration: `${duration}s`,
                            animationDelay: `-${(particle * 1.27) % duration}s`,
                            "--particle-x": `${((particle * 13) % 15) - 7}px`,
                            "--particle-y": `${((particle * 7) % 9) - 4}px`,
                          } as CSSProperties
                        }
                      />
                    )
                  })
              : null}
          </div>
        ) : null}
        {efforts.map((effort, stop) => (
          <button
            key={effort}
            type="button"
            aria-label={label(effort)}
            aria-pressed={stop === index}
            tabIndex={-1}
            disabled={disabled}
            onClick={(event) => {
              if (!commitOnRelease || event.detail === 0) onChange(effort)
            }}
            className="absolute top-1/2 grid size-7 -translate-x-1/2 -translate-y-1/2 place-items-center rounded-full"
            style={{ left: position(stop) }}
          >
            <span
              aria-hidden="true"
              className={cn(
                "size-1.5 rounded-full transition-colors",
                stop <= index ? "bg-white/65" : "bg-muted-foreground/45",
              )}
            />
          </button>
        ))}
        {index >= 0 ? (
          <span
            aria-hidden="true"
            className="absolute top-1/2 size-7 -translate-x-1/2 -translate-y-1/2 rounded-full border border-black/5 bg-white shadow-[0_1px_4px_#0003] transition-[left] duration-200 ease-out"
            style={{ left: position(index) }}
          />
        ) : null}
      </div>
    </div>
  )
}
