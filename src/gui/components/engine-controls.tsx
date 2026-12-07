import { SlidersHorizontal } from "lucide-react"
import { useEffect, useId, useRef, useState } from "react"
import type { AcpConfigControl } from "../../protocol/acp-config.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { isUnmodifiedEscape } from "../lib/escape-key.ts"
import { Button } from "./ui/button.tsx"
import { Select } from "./ui/select.tsx"

export function EngineControls({
  controls,
  selectedModel,
  disabled,
  onConfigure,
}: Readonly<{
  controls: readonly AcpConfigControl[]
  selectedModel?: string | undefined
  disabled: boolean
  onConfigure(id: string, value: string): void
}>) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const panelId = useId()
  const label = t("Engine settings")
  useEffect(() => {
    if (!open || controls.length <= 1) return
    const dismiss = (event: KeyboardEvent) => {
      if (
        !isUnmodifiedEscape(event) ||
        !trigger.current?.getClientRects().length
      )
        return
      event.preventDefault()
      setOpen(false)
      trigger.current.focus()
    }
    document.addEventListener("keydown", dismiss)
    return () => document.removeEventListener("keydown", dismiss)
  }, [open, controls.length])
  if (controls.length === 0) return null

  const controlSelect = (control: AcpConfigControl, inPanel: boolean) => {
    // An engine may have fallen back after failing to restore the saved
    // model. Picking even its current default must replace that saved value.
    const restoreFailed =
      (control.kind === "model" || control.id === "model") &&
      selectedModel !== undefined &&
      selectedModel !== control.value
    const placeholder = restoreFailed
      ? ((control.options.some((option) => option.value === selectedModel)
          ? control.options.find((option) => option.value === control.value)
              ?.label
          : undefined) ?? t("Choose another model"))
      : control.label
    return (
      <Select
        size="sm"
        variant={inPanel ? "outline" : "ghost"}
        className={inPanel ? "w-full" : "max-w-40"}
        aria-label={control.label}
        value={restoreFailed ? undefined : control.value}
        placeholder={placeholder}
        options={control.options}
        disabled={disabled}
        onValueChange={(value) => onConfigure(control.id, value)}
      />
    )
  }
  return (
    <div
      className="engine-controls min-w-0"
      data-control-count={controls.length}
    >
      {controls.length <= 2 && (
        <div className="engine-controls-inline min-w-0 items-center gap-1">
          {controls.map((control) => (
            <div className="min-w-0" key={control.id}>
              {controlSelect(control, false)}
            </div>
          ))}
        </div>
      )}
      {controls.length > 1 && (
        <div className="engine-controls-menu relative">
          {open && (
            <div
              aria-hidden="true"
              className="fixed inset-0 z-10"
              onClick={() => setOpen(false)}
            />
          )}
          <Button
            ref={trigger}
            type="button"
            variant="ghost"
            size="icon-sm"
            className="relative z-20"
            aria-label={label}
            title={label}
            aria-expanded={open}
            aria-controls={panelId}
            onClick={() => setOpen(!open)}
          >
            <SlidersHorizontal />
          </Button>
          {open && (
            <fieldset
              id={panelId}
              aria-label={label}
              className="ui-select-panel absolute right-0 bottom-full z-20 mb-2 grid w-52 gap-2 p-3"
            >
              {controls.map((control) => (
                <div key={control.id} className="grid min-w-0 gap-1">
                  <span className="truncate text-xs text-muted-foreground">
                    {control.label}
                  </span>
                  {controlSelect(control, true)}
                </div>
              ))}
            </fieldset>
          )}
        </div>
      )}
    </div>
  )
}
