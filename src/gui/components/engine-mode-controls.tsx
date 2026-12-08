import {
  acpBypassMode,
  type AcpConfigControl,
  isAcpModeControl,
} from "../../protocol/acp-config.ts"
import { Select } from "./ui/select.tsx"

export function EngineModeControls({
  controls,
  disabled,
  onConfigure,
}: Readonly<{
  controls: readonly AcpConfigControl[]
  disabled: boolean
  onConfigure(configId: string, value: string): void
}>) {
  const bypass = acpBypassMode(controls)
  return controls
    .filter(
      (control) => isAcpModeControl(control) && control !== bypass?.control,
    )
    .map((control) => (
      <Select
        key={control.id}
        size="sm"
        variant="ghost"
        aria-label={control.label}
        placeholder={control.label}
        value={control.value}
        options={control.options}
        disabled={disabled}
        onValueChange={(value) => {
          if (value !== control.value) onConfigure(control.id, value)
        }}
      />
    ))
}
