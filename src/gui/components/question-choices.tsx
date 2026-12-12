import { Check, ChevronRight, MessageCircle } from "lucide-react"
import { type ReactNode, useId, useState } from "react"
import { useTranslation } from "../i18n/use-translation.ts"
import { useThreadScopeState } from "../store/thread-scope-store.ts"
import { Input } from "./ui/field.tsx"
import "./ui/select.css"

export type QuestionAnswer = Readonly<{
  kind: "choice" | "custom"
  value: string
}>

export type QuestionReply = Readonly<{
  id: string
  question: string
  answer?: string
}>

// External engines own the transcript. Keep the local response with its turn
// for the lifetime of the pane, separate from both the journal and the draft.
export function useQuestionRecords(
  threadId: string,
  sessionId: string | undefined,
) {
  return useThreadScopeState<ReadonlyMap<string, readonly QuestionReply[]>>(
    threadId,
    JSON.stringify(["question-replies", sessionId]),
    () => new Map(),
  )
}

function ChoiceIndicator() {
  return (
    <span className="ui-select-indicator" aria-hidden="true">
      <Check size={16} />
    </span>
  )
}

export function QuestionOption({
  type,
  name,
  choice,
  checked,
  onChange,
}: Readonly<{
  type: "radio" | "checkbox"
  name?: string
  choice: Readonly<{ label: string; value: string }>
  checked: boolean
  onChange(checked: boolean): void
}>) {
  return (
    <label className="ui-select-choice">
      <input
        type={type}
        name={name}
        value={choice.value}
        checked={checked}
        className="absolute inset-0 size-full cursor-pointer opacity-0 disabled:cursor-default"
        onChange={(event) => onChange(event.target.checked)}
      />
      {choice.label}
      {checked && <ChoiceIndicator />}
    </label>
  )
}

export function QuestionChoices({
  label,
  choices,
  allowCustom,
  answer,
  onChange,
  disabled,
}: Readonly<{
  label: string
  choices: readonly Readonly<{ label: string; value: string }>[]
  allowCustom: boolean
  answer: QuestionAnswer | undefined
  onChange(answer: QuestionAnswer): void
  disabled: boolean
}>) {
  const { t } = useTranslation()
  const name = useId()
  const [draft, setDraft] = useState("")
  const custom = answer?.kind === "custom"
  const text = custom ? answer.value : draft
  return (
    <fieldset
      className="question-options min-w-0"
      aria-label={label}
      disabled={disabled}
    >
      {choices.map((choice) => (
        <QuestionOption
          key={choice.value}
          type="radio"
          name={name}
          choice={choice}
          checked={answer?.kind === "choice" && choice.value === answer.value}
          onChange={() => {
            if (custom) setDraft(text)
            onChange({ kind: "choice", value: choice.value })
          }}
        />
      ))}
      {allowCustom && (
        <div className="relative flex items-center py-1 pr-[34px]">
          <Input
            aria-label={label}
            value={text}
            placeholder={t("Type your own answer…")}
            autoComplete="off"
            disabled={disabled}
            onClick={() => {
              if (!custom) onChange({ kind: "custom", value: text })
            }}
            onChange={(event) =>
              onChange({ kind: "custom", value: event.target.value })
            }
          />
          {custom && !!text.trim() && <ChoiceIndicator />}
        </div>
      )}
    </fieldset>
  )
}

export function QuestionRecord({
  status,
  preview,
  children,
}: Readonly<{ status: string; preview: string; children: ReactNode }>) {
  return (
    <details className="group/question min-w-0 text-detail">
      <summary className="flex w-fit max-w-full cursor-pointer items-center gap-1.5 text-muted-foreground hover:text-foreground">
        <MessageCircle aria-hidden="true" className="size-4 shrink-0" />
        <span className="shrink-0">{status}</span>
        <span className="truncate">· {preview}</span>
        <ChevronRight
          aria-hidden="true"
          className="size-3 shrink-0 group-open/question:rotate-90"
        />
      </summary>
      <div className="mt-2 ml-2 grid min-w-0 gap-2 border-l pl-3 whitespace-pre-wrap wrap-anywhere">
        {children}
      </div>
    </details>
  )
}
