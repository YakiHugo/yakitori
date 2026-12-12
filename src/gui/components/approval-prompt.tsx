import { ShieldAlert } from "lucide-react"
import { useLayoutEffect, useRef, useState, type ReactNode } from "react"
import type { ExecutionEntry } from "../execution-view.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { CopyIconButton } from "./response-actions.tsx"
import { Button } from "./ui/button.tsx"

export function ApprovalPrompt<OptionId extends string>({
  label,
  title,
  owner,
  children,
  options,
  resolving,
  onChoose,
}: Readonly<{
  label: string
  title: string
  owner: string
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
      aria-description={owner}
      className="approval-prompt"
    >
      <div className="approval-content">
        <div className="flex items-center gap-2 text-detail">
          <ShieldAlert className="size-4 shrink-0 text-amber-800 dark:text-amber-300" />
          <span className="font-medium">{title}</span>
          <span className="ml-auto text-caption text-muted-foreground">
            {owner}
          </span>
        </div>
        {children}
      </div>
      <div className="approval-actions">
        {options.map((option) => (
          <Button
            key={option.id}
            type="button"
            size="sm"
            className="h-auto min-h-8 max-w-full whitespace-normal"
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

export function ApprovalTarget({
  entry,
}: Readonly<{
  entry: Pick<
    Extract<ExecutionEntry, { kind: "permission" }>,
    "action" | "subject" | "workingDirectory"
  >
}>) {
  return (
    <>
      {entry.subject !== undefined && (
        <ApprovalValue
          kind={
            entry.action === "command_execution" ? "command" : "request target"
          }
          value={entry.subject}
        />
      )}
      {entry.workingDirectory !== undefined && (
        <ApprovalValue
          kind="working directory"
          value={entry.workingDirectory}
        />
      )}
    </>
  )
}

export function ApprovalValue({
  value,
  kind,
}: Readonly<{
  value: string
  kind: "command" | "working directory" | "request target"
}>) {
  const { t } = useTranslation()
  const content = useRef<HTMLElement>(null)
  const [long, setLong] = useState(false)
  const [expanded, setExpanded] = useState(false)
  useLayoutEffect(() => {
    const node = content.current
    if (!node) return
    const measure = () => setLong(node.scrollHeight > node.clientHeight)
    if (expanded) return
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [expanded])
  return (
    <div className="approval-value">
      {kind === "working directory" && (
        <span className="col-span-full text-caption text-muted-foreground">
          {t("Working directory")}
        </span>
      )}
      <code ref={content} className={expanded ? undefined : "line-clamp-3"}>
        {value}
      </code>
      <CopyIconButton label={kind} text={value} />
      {long && (
        <button
          type="button"
          className="col-span-full justify-self-start underline underline-offset-2"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? t("Collapse text") : t("Show full text")}
        </button>
      )}
    </div>
  )
}
