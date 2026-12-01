import { ShieldAlert } from "lucide-react"
import { useRef, useState, type ReactNode } from "react"
import { Button } from "./ui/button.tsx"

export function ApprovalPrompt<OptionId extends string>({
  label,
  title,
  children,
  options,
  resolving,
  onChoose,
}: Readonly<{
  label: string
  title: string
  children?: ReactNode
  options: readonly Readonly<{
    id: OptionId
    label: string
    secondary?: boolean
  }>[]
  resolving?: boolean
  onChoose(id: OptionId): Promise<void> | void
}>) {
  const pending = useRef(false)
  const [busy, setBusy] = useState(false)
  async function choose(id: OptionId) {
    if (pending.current || resolving) return
    pending.current = true
    setBusy(true)
    try {
      const response = onChoose(id)
      if (response) await response
    } finally {
      pending.current = false
      setBusy(false)
    }
  }
  return (
    <fieldset
      aria-label={label}
      disabled={busy || resolving}
      className="flex flex-wrap items-center gap-3 border-t border-amber-200 bg-amber-50 px-4 py-2 dark:border-amber-900 dark:bg-amber-950/40"
    >
      <ShieldAlert className="size-4 shrink-0 text-amber-600" />
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium">{title}</p>
        {children}
      </div>
      <div className="flex flex-wrap gap-2">
        {options.map((option) => (
          <Button
            key={option.id}
            type="button"
            size="sm"
            variant={option.secondary ? "outline" : "default"}
            disabled={busy || resolving}
            onClick={() => void choose(option.id)}
          >
            {option.label}
          </Button>
        ))}
      </div>
    </fieldset>
  )
}
