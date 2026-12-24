import {
  Hand,
  PencilLine,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
} from "lucide-react"
import {
  type AcpConfigControl,
  isAcpBypassOption,
  isAcpModeControl,
} from "../../protocol/acp-config.ts"
import type { Message, Translate } from "../i18n/messages.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { cn } from "../lib/utils.ts"
import { Select } from "./ui/select.tsx"

const modeMessages: readonly Message[] = [
  "Mode",
  "Execution mode",
  "Session mode",
  "Default",
  "Accept edits",
  "Auto",
  "Ask",
  "Execute",
]

function translateModeLabel(label: string, t: Translate): string {
  const message = modeMessages.find((message) => message === label)
  return message === undefined ? label : t(message)
}

function modeToneClass(value: string, antigravity: boolean) {
  if (isAcpBypassOption(value)) return "text-destructive"
  if (antigravity && value === "auto")
    return "text-amber-700 dark:text-amber-400"
  return undefined
}

function modePresentation(value: string, antigravity: boolean) {
  if (isAcpBypassOption(value))
    return {
      Icon: ShieldAlert,
      label: "Bypass",
      description: "Approve tool requests automatically.",
    } as const
  if (antigravity) {
    switch (value) {
      case "default":
        return {
          Icon: Hand,
          label: "Request approval",
          description: "Ask before editing files or running commands.",
        } as const
      case "accept-edits":
        return {
          Icon: PencilLine,
          label: "Accept edits",
          description:
            "Approve workspace edits and ask before running commands.",
        } as const
      case "auto":
        return {
          Icon: ShieldCheck,
          label: "Auto review",
          description:
            "Approve edits and safe commands. Ask before risky actions.",
        } as const
    }
  }
  return {
    Icon: value === "ask" ? Hand : SlidersHorizontal,
    label: undefined,
    description: undefined,
  }
}

export function EngineModeControls({
  controls,
  clientPermissionModes = false,
  rememberMode,
  iconOnly = false,
  disabled,
  onConfigure,
}: Readonly<{
  controls: readonly AcpConfigControl[]
  clientPermissionModes?: boolean | undefined
  rememberMode: boolean
  iconOnly?: boolean
  disabled: boolean
  onConfigure(configId: string, value: string): void
}>) {
  const { t } = useTranslation()
  return controls.filter(isAcpModeControl).map((control) => {
    const antigravity = clientPermissionModes && control.id === "mode"
    const options = control.options.map((option) => {
      const { label } = modePresentation(option.value, antigravity)
      return {
        ...option,
        ...(antigravity &&
          rememberMode && {
            group: {
              id: "approval-mode",
              label: t("New chats in this project will use your selection."),
            },
          }),
        label:
          label === undefined ? translateModeLabel(option.label, t) : t(label),
      }
    })
    const selected = options.find(({ value }) => value === control.value)
    const modeLabel = selected?.label ?? control.value
    const controlLabel = antigravity
      ? t("Approval mode")
      : translateModeLabel(control.label, t)
    const label = t("{0}: {1}", controlLabel, modeLabel)
    const icon = (value: string) => {
      const { Icon } = modePresentation(value, antigravity)
      return (
        <Icon
          aria-hidden="true"
          className={cn("size-3.5 shrink-0", modeToneClass(value, antigravity))}
        />
      )
    }
    return (
      <Select
        key={control.id}
        size="sm"
        variant="ghost"
        aria-label={label}
        title={label}
        className={cn(
          "gap-1.5",
          iconOnly && "size-7 justify-center rounded-full p-0",
          modeToneClass(control.value, antigravity),
        )}
        triggerContent={
          <>
            {icon(control.value)}
            {iconOnly ? null : (
              <span className="max-w-32 truncate">{modeLabel}</span>
            )}
          </>
        }
        optionDetails={({ value }) => {
          const { description } = modePresentation(value, antigravity)
          return {
            icon: icon(value),
            ...(description === undefined
              ? {}
              : { description: t(description) }),
          }
        }}
        value={control.value}
        options={options}
        disabled={disabled}
        onValueChange={(value) => {
          if (value !== control.value) onConfigure(control.id, value)
        }}
      />
    )
  })
}
