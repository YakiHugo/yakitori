import { Ellipsis, Folder, Shield } from "lucide-react"
import { useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { computerGrantLabel } from "../../protocol/connections.ts"
import type { ExecutionEntry } from "../execution-view.ts"
import type { Translate } from "../i18n/messages.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { isUnmodifiedEscape } from "../lib/escape-key.ts"
import { CopyIconButton } from "./response-actions.tsx"
import { Button } from "./ui/button.tsx"

function optionOrder(kind?: string) {
  if (kind === "reject_once" || kind === "reject_always") return -1
  if (kind === "allow_once" || kind === "allow_always") return 1
  return 0
}

// Engine labels can describe a narrower scope. Translate only stock labels.
export function approvalOptionLabel(label: string, t: Translate): string {
  switch (label) {
    case "Allow this":
    case "Allow once":
    case computerGrantLabel:
    case "Allow forever":
    case "Always allow":
    case "Reject":
    case "Reject once":
    case "Always reject":
      return t(label)
    default:
      return label
  }
}

export function ApprovalPrompt<OptionId extends string>({
  label,
  title,
  owner,
  activity,
  children,
  options,
  resolving,
  onChoose,
}: Readonly<{
  label: string
  title: string
  owner: string
  activity?: string
  children?: ReactNode
  options: readonly Readonly<{
    id: OptionId
    label: string
    kind?: string
  }>[]
  resolving?: boolean
  onChoose(id: OptionId): Promise<void> | void
}>) {
  const { t } = useTranslation()
  const pending = useRef(false)
  const [busy, setBusy] = useState(false)
  const [more, setMore] = useState(false)
  const restoreFocus = useRef(false)
  const persistent = options.filter(
    ({ kind }) => kind === "allow_always" || kind === "reject_always",
  )
  const immediate = options.filter((option) => !persistent.includes(option))
  const canToggle = persistent.length > 0
  const confirming = canToggle && more
  const choices = (confirming ? persistent : immediate).sort(
    (a, b) => optionOrder(a.kind) - optionOrder(b.kind),
  )
  const disabled = busy || resolving
  function focusToggle(button: HTMLButtonElement | null) {
    if (!button || !restoreFocus.current) return
    restoreFocus.current = false
    button.focus({ preventScroll: true })
  }
  function toggleMore() {
    restoreFocus.current = true
    setMore(!confirming)
  }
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
      disabled={disabled}
      aria-description={owner}
      className="interaction-block approval-prompt"
      onKeyDown={(event) => {
        if (confirming && isUnmodifiedEscape(event.nativeEvent)) {
          event.preventDefault()
          event.stopPropagation()
          toggleMore()
        }
      }}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
        <div className="flex min-w-0 items-center gap-2 font-medium">
          <Shield
            aria-hidden="true"
            className="size-4 shrink-0 text-amber-700 dark:text-amber-400"
          />
          <span>{title}</span>
        </div>
        <span className="min-w-0 text-caption text-muted-foreground">
          {owner}
          {activity && (
            <>
              {" "}
              · <span>{activity}</span>
            </>
          )}
        </span>
      </div>
      {children}
      {confirming && (
        <p role="status" className="text-detail text-muted-foreground">
          {persistent.some(
            (option) =>
              option.id === "allow_engine" &&
              option.label === computerGrantLabel,
          )
            ? t(
                "Allow this action. Until you disconnect or take over, this engine can observe your desktop across sessions. Further input and app actions require approval unless you enable bypass.",
              )
            : t(
                "The engine may remember this decision for similar requests. It determines which requests are covered.",
              )}
        </p>
      )}
      <div className="interaction-actions">
        {confirming && (
          <Button
            type="button"
            ref={focusToggle}
            variant="outline"
            size="sm"
            onClick={toggleMore}
          >
            {t("Back to options")}
          </Button>
        )}
        {choices.map((option) => (
          <Button
            key={option.id}
            type="button"
            size="sm"
            className="h-auto min-h-8 max-w-full whitespace-normal"
            variant={
              option.kind === "allow_once" || option.kind === "allow_always"
                ? "default"
                : "outline"
            }
            disabled={disabled}
            onClick={() => void choose(option.id)}
          >
            {approvalOptionLabel(option.label, t)}
          </Button>
        ))}
        {canToggle && !confirming && (
          <Button
            type="button"
            ref={focusToggle}
            variant="outline"
            size={immediate.length ? "icon-sm" : "sm"}
            aria-label={t("More permission options")}
            title={t("More permission options")}
            onClick={toggleMore}
          >
            <Ellipsis aria-hidden="true" />
            {!immediate.length && t("More permission options")}
          </Button>
        )}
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
  if (entry.workingDirectory === undefined && entry.subject === undefined)
    return null
  return (
    <div className="approval-target">
      {entry.workingDirectory !== undefined && (
        <ApprovalValue
          kind="working directory"
          value={entry.workingDirectory}
        />
      )}
      {entry.subject !== undefined && (
        <ApprovalValue
          kind={
            entry.action === "command_execution" ? "command" : "request target"
          }
          value={entry.subject}
        />
      )}
    </div>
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
    <div
      className="approval-value"
      data-directory={kind === "working directory" || undefined}
    >
      {kind === "working directory" && (
        <Folder className="mt-1 size-3.5" aria-label={t("Working directory")} />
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
