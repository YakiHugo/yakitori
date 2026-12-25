import {
  ChevronDown,
  ChevronUp,
  CornerDownLeft,
  MessageCircleQuestion,
  Plus,
} from "lucide-react"
import {
  type KeyboardEvent,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react"
import type { UserQuestion } from "../../protocol/user-interaction.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import {
  type QuestionDraft,
  questionAnswerText,
} from "../question-answer-memory.ts"
import { useThreadScopeState } from "../store/thread-scope-store.ts"
import { Button } from "./ui/button.tsx"
import "./question-editor.css"

export function QuestionEditor({
  threadId,
  toolCallId,
  questions,
  disabled,
  onSkip,
  onSend,
}: Readonly<{
  threadId: string
  toolCallId: string
  questions: readonly UserQuestion[]
  disabled: boolean
  onSkip(): void
  onSend(answers: readonly string[]): void
}>) {
  const { t } = useTranslation()
  const name = useId()
  const [drafts, setDrafts] = useThreadScopeState<readonly QuestionDraft[]>(
    threadId,
    `questions:${toolCallId}:answers`,
    [],
  )
  const [index, setIndex] = useThreadScopeState(
    threadId,
    `questions:${toolCallId}:page`,
    0,
  )
  const [collapsed, setCollapsed] = useState(false)
  const panel = useRef<HTMLFieldSetElement>(null)
  const focusInput = useRef(false)
  const [advancing, setAdvancing] = useState(false)
  const goTo = useCallback(
    (page: number) => {
      setAdvancing(false)
      // Keep shortcuts inside the card, without stealing focus from the composer.
      if (panel.current?.contains(document.activeElement))
        panel.current.focus({ preventScroll: true })
      setIndex(page)
    },
    [setIndex],
  )

  useEffect(() => {
    if (!advancing) return
    // Show the checked row briefly before replacing it with the next question.
    const timer = setTimeout(() => goTo(index + 1), 160)
    return () => clearTimeout(timer)
  }, [advancing, goTo, index])

  const question = questions[index]
  if (!question) return null
  const last = index === questions.length - 1
  const options = [...new Set(question.options)]
  const draft = drafts[index] ?? ""
  const selected = typeof draft === "string" ? undefined : draft.choice
  const answers = questions.map((_, i) => questionAnswerText(drafts[i] ?? ""))
  const count = answers.filter((answer) => answer.trim()).length
  const ready = last ? count === questions.length : !!answers[index]?.trim()

  function update(value: QuestionDraft, advance = false) {
    setAdvancing(advance)
    setDrafts(
      questions.map((_, i) => (i === index ? value : (drafts[i] ?? ""))),
    )
  }

  function proceed() {
    if (!ready || disabled) return
    if (last) onSend(answers)
    else goTo(index + 1)
  }

  function select(choice: string | null, addNote = false) {
    const custom = typeof draft === "string" ? draft : draft.custom
    const notes = new Map(typeof draft === "string" ? [] : draft.notes)
    if (choice !== null && addNote && !notes.has(choice)) notes.set(choice, "")
    focusInput.current = choice === null || addNote
    update({ choice, custom, notes }, !last && !focusInput.current)
  }

  function handleKey(event: KeyboardEvent<HTMLFieldSetElement>) {
    if (
      event.nativeEvent.isComposing ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      event.repeat ||
      disabled
    )
      return
    const target = event.target
    if (target instanceof HTMLTextAreaElement) {
      if (event.key === "Enter") {
        event.preventDefault()
        proceed()
      }
      return
    }
    if (event.key === "Enter" && target === panel.current) {
      event.preventDefault()
      proceed()
    } else if (
      options.length &&
      /^[1-9]$/.test(event.key) &&
      Number(event.key) <= options.length + 1
    ) {
      event.preventDefault()
      panel.current?.focus({ preventScroll: true })
      select(options[Number(event.key) - 1] ?? null)
    } else if (target instanceof HTMLInputElement) {
      // Browsing with the arrow keys shouldn't commit an answer and turn the page.
      const radios = Array.from(
        event.currentTarget.querySelectorAll<HTMLInputElement>(
          'input[type="radio"]',
        ),
      )
      const step =
        event.key === "ArrowDown" || event.key === "ArrowRight"
          ? 1
          : event.key === "ArrowUp" || event.key === "ArrowLeft"
            ? -1
            : 0
      if (step) {
        event.preventDefault()
        radios[
          (radios.indexOf(target) + step + radios.length) % radios.length
        ]?.focus()
      } else if (event.key === "Enter") {
        event.preventDefault()
        target.click()
      }
    }
  }

  if (collapsed)
    return (
      <button
        type="button"
        aria-expanded="false"
        className="flex w-full items-center gap-2 rounded-xl border px-4 py-3 text-detail hover:bg-accent"
        onClick={() => setCollapsed(false)}
      >
        <MessageCircleQuestion
          className="size-4 text-amber-700 dark:text-amber-400"
          aria-hidden="true"
        />
        {t("Continue answering")}
        <span className="ml-auto text-muted-foreground">
          {t("{0} of {1} answered", count, questions.length)}
        </span>
        <ChevronUp
          className="size-4 text-muted-foreground"
          aria-hidden="true"
        />
      </button>
    )

  function textInput(
    label: string,
    value: string,
    onChange: (value: string) => void,
    note = false,
  ) {
    return (
      <textarea
        rows={1}
        className="block max-h-40 min-h-9 w-full min-w-0 field-sizing-content resize-none rounded-md border border-input bg-background px-3 py-1.5 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
        ref={(element) => {
          if (element && focusInput.current) {
            focusInput.current = false
            element.focus()
          }
        }}
        aria-label={label}
        value={value}
        autoComplete="off"
        placeholder={note ? t("Add details (optional)") : t("Your answer")}
        onChange={(event) => onChange(event.target.value)}
      />
    )
  }

  return (
    <fieldset
      ref={panel}
      className="interaction-block question-editor"
      aria-label={question.title}
      tabIndex={-1}
      disabled={disabled}
      onKeyDown={handleKey}
    >
      {index > 0 && (
        <button
          type="button"
          className="question-back"
          onClick={() => goTo(index - 1)}
        >
          <ChevronUp className="size-4 shrink-0" aria-hidden="true" />
          {t("Previous question")}
          <span className="min-w-0 truncate border-l pl-3 text-muted-foreground">
            {answers[index - 1]}
          </span>
        </button>
      )}
      <div className="flex items-start gap-2">
        <MessageCircleQuestion
          className="mt-0.5 size-4 shrink-0 text-amber-700 dark:text-amber-400"
          aria-hidden="true"
        />
        <span
          className="min-w-0 grow whitespace-pre-wrap font-medium"
          aria-live="polite"
        >
          {question.title}
        </span>
        <button
          type="button"
          className="-my-1 -mr-1 flex shrink-0 items-center gap-2 rounded-md p-1 text-detail text-muted-foreground tabular-nums hover:bg-accent hover:text-foreground"
          aria-label={t("Collapse questions")}
          aria-expanded="true"
          onClick={() => {
            setAdvancing(false)
            setCollapsed(true)
          }}
        >
          {questions.length > 1 && `${index + 1} / ${questions.length}`}
          <ChevronDown aria-hidden="true" className="size-4" />
        </button>
      </div>
      {options.length ? (
        <div className="question-rows" key={index}>
          {[...options, null].map((choice, i) => {
            const checked = selected === choice
            const label = choice ?? t("Other, write my own answer")
            const note =
              choice !== null && typeof draft !== "string"
                ? draft.notes.get(choice)
                : undefined
            return (
              <div key={choice ?? ""} className="question-row">
                <div className="question-choice">
                  <label>
                    <input
                      type="radio"
                      name={name}
                      checked={checked}
                      readOnly
                      onClick={() => select(choice)}
                    />
                    <span>{label}</span>
                  </label>
                  {choice !== null &&
                    (!last || checked) &&
                    !(checked && note !== undefined) && (
                      <button
                        type="button"
                        className="question-add-note"
                        aria-label={t("Add details to {0}", choice)}
                        onClick={() => select(choice, true)}
                      >
                        <Plus className="size-3.5" aria-hidden="true" />
                        {t("Add details")}
                      </button>
                    )}
                  {i < 9 && <kbd>{i + 1}</kbd>}
                </div>
                {checked &&
                  typeof draft !== "string" &&
                  (choice === null
                    ? textInput(question.title, draft.custom, (custom) =>
                        update({ ...draft, custom }),
                      )
                    : note !== undefined &&
                      textInput(
                        t("Add details to {0}", choice),
                        note,
                        (value) =>
                          update({
                            ...draft,
                            notes: new Map(draft.notes).set(choice, value),
                          }),
                        true,
                      ))}
              </div>
            )
          })}
        </div>
      ) : (
        textInput(question.title, answers[index] ?? "", update)
      )}
      <div className="interaction-actions question-footer">
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="mr-auto text-muted-foreground"
          onClick={onSkip}
        >
          {questions.length > 1 ? t("Skip all") : t("Skip questions")}
        </Button>
        {!last &&
        options.length > 0 &&
        (selected === undefined || advancing) ? (
          <span className="pr-2 text-caption text-muted-foreground">
            {t("Select an option to advance automatically")}
          </span>
        ) : (
          <Button
            type="button"
            size="sm"
            disabled={!ready}
            onClick={proceed}
            key={index}
          >
            {last ? t("Send answers") : t("Next question")}
            <CornerDownLeft
              className="size-3.5 opacity-70"
              aria-hidden="true"
            />
          </Button>
        )}
      </div>
    </fieldset>
  )
}
