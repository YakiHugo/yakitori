import { isJsonObject } from "./json.ts"

export type EngineConfigChoice = Readonly<{
  configId: string
  value: string
  explicit?: boolean
}>

export type AcpSlashCommand = Readonly<{ name: string; description: string }>

export function applyAcpCommands(
  current: readonly AcpSlashCommand[],
  update: Record<string, unknown>,
): readonly AcpSlashCommand[] {
  if (!Array.isArray(update.availableCommands)) return current
  return update.availableCommands.flatMap((command) =>
    isJsonObject(command) &&
    typeof command.name === "string" &&
    /^[\p{L}\p{N}_-]+$/u.test(command.name)
      ? [
          {
            name: `/${command.name}`,
            description:
              typeof command.description === "string"
                ? command.description
                : "",
          },
        ]
      : [],
  )
}

export type AcpConfigControl = Readonly<{
  id: string
  kind: "config" | "mode" | "model"
  category?: string
  label: string
  value: string
  options: readonly Readonly<{
    value: string
    label: string
    group?: Readonly<{ id: string; label: string }>
  }>[]
}>

export function isAcpModeControl(control: AcpConfigControl): boolean {
  return (
    control.kind === "mode" ||
    control.category === "mode" ||
    ["mode", "collaborationMode", "collaboration_mode"].includes(control.id)
  )
}

export function isAcpModelControl(control: AcpConfigControl): boolean {
  return (
    control.kind === "model" ||
    control.category === "model" ||
    control.id === "model"
  )
}

export function isAcpEffortControl(control: AcpConfigControl): boolean {
  return (
    control.category === "thought_level" ||
    control.category === "thinking" ||
    control.id === "thought_level" ||
    control.id === "reasoning_effort"
  )
}

export function acpModelDependencies(controls: readonly AcpConfigControl[]) {
  return controls.filter(
    (control) => !isAcpModelControl(control) && !isAcpModeControl(control),
  )
}

export function resolveDraftControls(
  catalog: Readonly<{
    controls: readonly AcpConfigControl[]
    modelOptions: Readonly<Record<string, readonly AcpConfigControl[]>>
  }>,
  overrides: readonly EngineConfigChoice[],
): readonly AcpConfigControl[] {
  const choices = new Map(
    overrides.map(({ configId, value }) => [configId, value]),
  )
  const apply = (control: AcpConfigControl) => {
    const value = choices.get(control.id)
    return value !== undefined &&
      control.options.some((option) => option.value === value)
      ? { ...control, value }
      : control
  }
  const model = catalog.controls.find(isAcpModelControl)
  const dependencies =
    model && Object.hasOwn(catalog.modelOptions, apply(model).value)
      ? catalog.modelOptions[apply(model).value]
      : undefined
  const controls =
    dependencies === undefined
      ? catalog.controls
      : [
          ...catalog.controls.filter(
            (control) =>
              isAcpModelControl(control) || isAcpModeControl(control),
          ),
          ...dependencies,
        ]
  return controls.map(apply)
}

function executionOptions(control: AcpConfigControl): AcpConfigControl {
  if (!isAcpModeControl(control)) return control
  const isPlan = /^(?:plan(?:[\s_-]*mode)?|计划(?:模式)?)$/iu
  return {
    ...control,
    options: control.options.filter(
      ({ value, label }) =>
        !isPlan.test(value.trim()) && !isPlan.test(label.trim()),
    ),
  }
}

export const clientBypassMode = "yakitori:bypass"

export const approvalIntents = [
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
] as const

export type ApprovalIntent = (typeof approvalIntents)[number]

export function isApprovalIntent(value: unknown): value is ApprovalIntent {
  return (
    typeof value === "string" &&
    (approvalIntents as readonly string[]).includes(value)
  )
}

export function approvalIntentRank(intent: ApprovalIntent): number {
  return approvalIntents.indexOf(intent)
}

const modeIntentAliases: Readonly<Record<string, ApprovalIntent>> = {
  default: "approval-required",
  ask: "approval-required",
  approvalrequired: "approval-required",
  requestapproval: "approval-required",
  manual: "approval-required",
  onrequest: "approval-required",
  untrusted: "approval-required",
  acceptedits: "auto-accept-edits",
  autoedit: "auto-accept-edits",
  autoacceptedits: "auto-accept-edits",
  auto: "auto",
  "yakitori:bypass": "full-access",
  bypass: "full-access",
  bypasspermissions: "full-access",
  fullaccess: "full-access",
  dangerfullaccess: "full-access",
}

export function approvalIntentForModeOption(
  value: string,
): ApprovalIntent | undefined {
  const trimmed = value.trim().toLowerCase()
  if (trimmed === clientBypassMode) return "full-access"
  return modeIntentAliases[trimmed.replace(/[-_\s]/g, "")]
}

export function isAcpBypassOption(value: string): boolean {
  return [
    clientBypassMode,
    "bypassPermissions",
    "full-access",
    "bypass",
  ].includes(value)
}

export function antigravityPermissionControl(
  controls: readonly AcpConfigControl[],
) {
  return controls.find(
    (control) =>
      control.id === "mode" &&
      isAcpModeControl(control) &&
      control.options.some(({ value }) => value === "default"),
  )
}

export function resolveApprovalIntentFromControls(
  controls: readonly AcpConfigControl[],
  selectedPermissionMode?: string,
): ApprovalIntent | undefined {
  if (selectedPermissionMode !== undefined) {
    const selected = approvalIntentForModeOption(selectedPermissionMode)
    if (selected !== undefined) return selected
  }
  for (const control of controls) {
    if (!isAcpModeControl(control)) continue
    const intent = approvalIntentForModeOption(control.value)
    if (intent !== undefined) return intent
  }
  return undefined
}

// Resolve a requested intent against the target engine's mode options without
// ever escalating past the requested rank. Unknown options are ignored.
export function resolveApprovalIntentChoice(
  controls: readonly AcpConfigControl[],
  intent: ApprovalIntent,
  options?: Readonly<{ includeClientBypass?: boolean }>,
):
  | Readonly<{
      control: AcpConfigControl
      value: string
      intent: ApprovalIntent
    }>
  | undefined {
  const ceiling = approvalIntentRank(intent)
  const agyControl = options?.includeClientBypass
    ? antigravityPermissionControl(controls)
    : undefined
  const modeControls = controls.filter(isAcpModeControl)
  const ordered = agyControl
    ? [agyControl, ...modeControls.filter((control) => control !== agyControl)]
    : modeControls
  for (const control of ordered) {
    const candidates: Array<{ value: string; intent: ApprovalIntent }> = []
    for (const option of control.options) {
      const mapped = approvalIntentForModeOption(option.value)
      if (mapped !== undefined)
        candidates.push({ value: option.value, intent: mapped })
    }
    if (control === agyControl) {
      candidates.push({ value: clientBypassMode, intent: "full-access" })
    }
    if (candidates.length === 0) continue
    let best: { value: string; intent: ApprovalIntent; rank: number } | undefined
    for (const candidate of candidates) {
      const rank = approvalIntentRank(candidate.intent)
      if (rank > ceiling) continue
      if (best === undefined || rank > best.rank) {
        best = { ...candidate, rank }
      }
    }
    if (best !== undefined) {
      return { control, value: best.value, intent: best.intent }
    }
    return undefined
  }
  return undefined
}

export function withClientBypassMode(
  controls: readonly AcpConfigControl[],
  selected?: string,
): readonly AcpConfigControl[] {
  const mode = antigravityPermissionControl(controls)
  if (!mode) return controls
  return controls.map((control) =>
    control === mode
      ? {
          ...mode,
          value: selected === clientBypassMode ? clientBypassMode : mode.value,
          options: [
            ...mode.options,
            { value: clientBypassMode, label: "Bypass" },
          ],
        }
      : control,
  )
}

export function applyAcpConfig(
  current: readonly AcpConfigControl[],
  update: Record<string, unknown>,
): readonly AcpConfigControl[] {
  if (Array.isArray(update.configOptions)) {
    return update.configOptions
      .flatMap((value): AcpConfigControl[] => {
        if (
          !isJsonObject(value) ||
          value.type !== "select" ||
          typeof value.id !== "string" ||
          typeof value.name !== "string" ||
          typeof value.currentValue !== "string" ||
          !Array.isArray(value.options)
        )
          return []
        const options = value.options.flatMap((option) =>
          isJsonObject(option) &&
          Array.isArray(option.options) &&
          typeof option.group === "string" &&
          typeof option.name === "string"
            ? parseOptions(option.options, {
                id: option.group,
                label: option.name,
              })
            : parseOptions([option]),
        )
        return options.length === 0
          ? []
          : [
              executionOptions({
                id: value.id,
                kind: "config",
                ...(typeof value.category === "string"
                  ? { category: value.category }
                  : {}),
                label: value.name,
                value: value.currentValue,
                options,
              }),
            ]
      })
      .filter((control) => control.options.length > 0)
  }
  if (update.sessionUpdate === "session_initialized")
    return [
      ...legacyControl("mode", "Mode", update.modes),
      ...legacyControl("model", "Model", update.models),
    ]
      .map(executionOptions)
      .filter((control) => control.options.length > 0)
  if (
    update.sessionUpdate === "current_mode_update" &&
    typeof update.currentModeId === "string"
  ) {
    const value = update.currentModeId
    return current.map((control) =>
      control.kind === "mode" ? { ...control, value } : control,
    )
  }
  if (
    update.sessionUpdate === "current_model_update" &&
    typeof update.currentModelId === "string"
  ) {
    const value = update.currentModelId
    return current.map((control) =>
      control.kind === "model" ? { ...control, value } : control,
    )
  }
  return current
}

function parseOptions(
  input: readonly unknown[],
  group?: AcpConfigControl["options"][number]["group"],
): AcpConfigControl["options"] {
  return input.flatMap((option) =>
    isJsonObject(option) &&
    typeof option.value === "string" &&
    typeof option.name === "string"
      ? [
          {
            value: option.value,
            label: option.name,
            ...(group === undefined ? {} : { group }),
          },
        ]
      : [],
  )
}

function legacyControl(
  kind: "mode" | "model",
  label: string,
  value: unknown,
): AcpConfigControl[] {
  if (!isJsonObject(value)) return []
  const choice = kind === "mode" ? value.currentModeId : value.currentModelId
  const values = kind === "mode" ? value.availableModes : value.availableModels
  if (typeof choice !== "string" || !Array.isArray(values)) return []
  const options = values.flatMap((option) => {
    if (!isJsonObject(option) || typeof option.name !== "string") return []
    const id = kind === "model" ? (option.modelId ?? option.id) : option.id
    return typeof id === "string" ? [{ value: id, label: option.name }] : []
  })
  return options.length === 0
    ? []
    : [{ id: kind, kind, category: kind, label, value: choice, options }]
}
