import {
  Check,
  ChevronRight,
  Circle,
  CircleDot,
  ListChecks,
  MessageCircleQuestion,
} from "lucide-react"
import { useEffect, useId, useState } from "react"
import type {
  SessionPlan,
  UserQuestion,
  UserQuestions,
} from "../../../protocol/user-interaction.ts"
import { contextSourceAttributes } from "../../conversation-context.ts"
import type { ExecutionEntry } from "../../execution-view.ts"
import { executionEntries } from "../../execution-view.ts"
import { useTranslation } from "../../i18n/use-translation.ts"
import { ApiRequestError, getAppRpcClient } from "../../lib/rpc-client.ts"
import { cn } from "../../lib/utils.ts"
import { questionAnswerMemory } from "../../question-answer-memory.ts"
import { useSessionStore } from "../../store/renderer-stores.ts"
import { selectCurrentThreadId } from "../../store/session-state.ts"
import { useThreadScopeState } from "../../store/thread-scope-store.ts"
import { useConversationScope } from "../conversation-scope.tsx"
import { QuestionChoices, QuestionRecord } from "../question-choices.tsx"
import { TranscriptDisclosureContent } from "../transcript-disclosure.tsx"
import { Button } from "../ui/button.tsx"
import { Collapsible, CollapsibleTrigger } from "../ui/collapsible.tsx"
import { FieldGroup, Input } from "../ui/field.tsx"

export function QuestionAnswerCell({
  reply,
  request,
}: Readonly<{
  reply: Extract<ExecutionEntry, { kind: "user_input" }>
  request?: UserQuestions
}>) {
  const { t } = useTranslation()
  const { sessionId } = useConversationScope()
  const title =
    request?.questions.length === 1 ? request.questions[0]?.title : undefined
  const answer =
    title && reply.text.startsWith(`${title}\n`)
      ? reply.text.slice(title.length + 1)
      : reply.text
  return (
    <div className="flex min-w-0 items-start gap-1.5 text-detail text-muted-foreground">
      <Check className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
      <span className="sr-only">{t("Questions answered")}</span>
      <p
        {...contextSourceAttributes(
          sessionId === undefined
            ? undefined
            : {
                kind: "message",
                sessionId,
                messageId: reply.inputId,
                label: t("User message"),
              },
        )}
        className="min-w-0 whitespace-pre-wrap wrap-anywhere"
      >
        {title && <span>{title} </span>}
        <span className="text-foreground">{answer}</span>
      </p>
    </div>
  )
}

export function UserQuestionsCell({
  request,
  toolCallId,
  itemId,
}: Readonly<{
  request: UserQuestions
  toolCallId: string
  itemId: string
}>) {
  const { t } = useTranslation()
  const sessionId = useSessionStore((state) => state.selection.sessionId)
  const apiBase = useSessionStore((state) => state.apiBase)
  const reply = useSessionStore((state) =>
    executionEntries(state.execution).find(
      (entry) => entry.kind === "user_input" && entry.questionId === toolCallId,
    ),
  )
  const answered = reply?.kind === "user_input"
  const open = useSessionStore((state) =>
    state.execution.pendingQuestionIds.includes(toolCallId),
  )
  const recovered =
    sessionId === undefined
      ? undefined
      : questionAnswerMemory.read(apiBase, sessionId, toolCallId)
  const threadId = useSessionStore(selectCurrentThreadId)
  const [answers, setAnswers] = useThreadScopeState(
    threadId,
    `questions:${toolCallId}:answers`,
    () => recovered?.slice() ?? request.questions.map(() => ""),
  )
  const [submitting, setSubmitting] = useState(false)
  const [pending, setPending] = useThreadScopeState(
    threadId,
    `questions:${toolCallId}:pending`,
    recovered !== undefined,
  )
  const [received, setReceived] = useState(false)
  const [error, setError] = useThreadScopeState<string | undefined>(
    threadId,
    `questions:${toolCallId}:error`,
    undefined,
  )
  const done = answered || !open
  const canSubmit = !answered && (open || pending)
  useEffect(() => {
    if (answered && sessionId !== undefined)
      questionAnswerMemory.acknowledge(apiBase, sessionId, toolCallId)
  }, [answered, apiBase, sessionId, toolCallId])
  const closedLabel =
    request.questions.length === 1
      ? t("Question closed")
      : t("Questions closed")
  return (
    <form
      {...contextSourceAttributes(
        sessionId === undefined
          ? undefined
          : {
              kind: "message",
              sessionId,
              messageId: itemId,
              label: t("Question"),
            },
      )}
      aria-label={t("Questions from your Mate")}
      className={canSubmit ? "interaction-block" : "min-w-0"}
      onKeyDown={(event) => {
        if (event.key === "Enter" && event.nativeEvent.isComposing)
          event.preventDefault()
      }}
      onSubmit={(event) => {
        event.preventDefault()
        if (
          !sessionId ||
          submitting ||
          !canSubmit ||
          answers.length !== request.questions.length ||
          answers.some((value) => !value.trim())
        )
          return
        setSubmitting(true)
        setError(undefined)
        questionAnswerMemory.reserve(apiBase, sessionId, toolCallId, answers)
        setPending(true)
        void getAppRpcClient(apiBase)
          .request("session/question/answer", {
            sessionId,
            toolCallId,
            answers,
          })
          .then(() => setReceived(true))
          .catch((reason: unknown) => {
            if (
              reason instanceof ApiRequestError &&
              reason.code !== undefined &&
              reason.code !== "internal_error"
            ) {
              questionAnswerMemory.acknowledge(apiBase, sessionId, toolCallId)
              setPending(false)
              useSessionStore
                .getState()
                .restoreQuestionDraft(sessionId, toolCallId)
            }
            setError(
              reason instanceof Error
                ? reason.message
                : t("Could not send answers."),
            )
          })
          .finally(() => setSubmitting(false))
      }}
    >
      {answered ? (
        <QuestionAnswerCell reply={reply} request={request} />
      ) : !canSubmit ? (
        <QuestionRecord
          status={closedLabel}
          preview={request.questions[0]?.title ?? ""}
        >
          {request.questions.map((question, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: The tool call fixes question order.
            <div key={index}>
              <p>{question.title}</p>
              <QuestionOptionsHistory question={question} />
            </div>
          ))}
        </QuestionRecord>
      ) : (
        <FieldGroup>
          {done && (
            <p className="text-detail text-muted-foreground">{closedLabel}</p>
          )}
          {request.questions.map((question, index) => (
            <div
              // biome-ignore lint/suspicious/noArrayIndexKey: The tool call fixes question order.
              key={index}
              className="grid min-w-0 gap-2"
            >
              <div className="flex items-start gap-2 font-medium">
                <MessageCircleQuestion
                  className="mt-0.5 size-4 shrink-0 text-amber-700 dark:text-amber-400"
                  aria-hidden="true"
                />
                <span>{question.title}</span>
              </div>
              {done ? (
                <>
                  <p>{answers[index]}</p>
                  <QuestionOptionsHistory question={question} />
                </>
              ) : (
                <QuestionInput
                  question={question}
                  value={answers[index] ?? ""}
                  disabled={submitting || pending || sessionId === undefined}
                  onChange={(value) =>
                    setAnswers((previous) =>
                      request.questions.map((_, position) =>
                        position === index ? value : (previous[position] ?? ""),
                      ),
                    )
                  }
                />
              )}
            </div>
          ))}
        </FieldGroup>
      )}
      {!answered && pending ? (
        <p role="status" className="text-detail text-muted-foreground">
          {received
            ? t("Answers received; waiting for confirmation.")
            : t(
                "Answer delivery is unconfirmed. Retry sends the same answers, not a new submission.",
              )}
        </p>
      ) : null}
      {!answered && error ? (
        <p role="alert" className="text-detail text-destructive">
          {error}
        </p>
      ) : null}
      {canSubmit ? (
        <div className="interaction-actions">
          {!done ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="mr-auto text-muted-foreground"
              disabled={submitting || pending || !sessionId}
              onClick={() =>
                useSessionStore.getState().dismissQuestions(toolCallId)
              }
            >
              {t("Skip questions")}
            </Button>
          ) : null}
          <Button
            type="submit"
            size="sm"
            disabled={
              submitting ||
              !sessionId ||
              answers.length !== request.questions.length ||
              answers.some((answer) => !answer.trim())
            }
          >
            {submitting
              ? t("Sending…")
              : pending
                ? t("Retry same answers")
                : t("Send answers")}
          </Button>
        </div>
      ) : null}
    </form>
  )
}

function QuestionOptionsHistory({
  question,
}: Readonly<{ question: UserQuestion }>) {
  if (!question.options) return null
  return (
    <ul className="list-inside list-disc text-detail text-muted-foreground">
      {[...new Set(question.options)].map((option) => (
        <li key={option}>{option}</li>
      ))}
    </ul>
  )
}

function QuestionInput({
  question,
  value,
  disabled,
  onChange,
}: Readonly<{
  question: UserQuestion
  value: string
  disabled: boolean
  onChange(value: string): void
}>) {
  const { t } = useTranslation()
  const [custom, setCustom] = useState(false)
  if (!question.options)
    return (
      <Input
        aria-label={question.title}
        value={value}
        disabled={disabled}
        autoComplete="off"
        required
        placeholder={t("Your answer")}
        onChange={(event) => onChange(event.target.value)}
      />
    )
  return (
    <QuestionChoices
      label={question.title}
      choices={[...new Set(question.options)].map((option) => ({
        value: option,
        label: option,
      }))}
      disabled={disabled}
      allowCustom
      answer={
        custom || !question.options.includes(value)
          ? { kind: "custom", value }
          : { kind: "choice", value }
      }
      onChange={(answer) => {
        setCustom(answer.kind === "custom")
        onChange(answer.value)
      }}
    />
  )
}

export function CompactionCell({
  entry,
}: Readonly<{ entry: Extract<ExecutionEntry, { kind: "compaction" }> }>) {
  const { t } = useTranslation()
  return (
    <div
      className={cn(
        "flex items-center gap-2 text-caption",
        entry.status === "failed"
          ? "text-destructive"
          : "text-muted-foreground",
      )}
      title={entry.errorMessage}
    >
      <span aria-hidden="true" className="grow border-t" />
      {entry.status === "completed"
        ? t("Context compacted")
        : t("Context compaction failed")}
      <span aria-hidden="true" className="grow border-t" />
    </div>
  )
}

export function PlanCell({ plan }: Readonly<{ plan: SessionPlan }>) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const contentId = useId()
  const completed = plan.plan.filter(
    (step) => step.status === "completed",
  ).length
  return (
    <Collapsible open={open} onOpenChange={setOpen} className="group/plan">
      <CollapsibleTrigger
        aria-controls={contentId}
        className="activity-batch-trigger text-muted-foreground"
      >
        <ListChecks aria-hidden="true" className="size-4 shrink-0" />
        <span>
          {t("Updated plan ·")} {completed}/{plan.plan.length} completed
        </span>
        <ChevronRight
          aria-hidden="true"
          className="size-3 shrink-0 transition-transform group-data-[state=open]/plan:rotate-90"
        />
      </CollapsibleTrigger>
      <TranscriptDisclosureContent
        id={contentId}
        open={open}
        className="space-y-3 pt-2"
      >
        {plan.explanation ? (
          <p className="text-detail text-muted-foreground">
            {plan.explanation}
          </p>
        ) : null}
        <ol className="flex flex-col gap-2">
          {plan.plan.map((step, index) => {
            const Icon =
              step.status === "completed"
                ? Check
                : step.status === "in_progress"
                  ? CircleDot
                  : Circle
            return (
              <li
                // biome-ignore lint/suspicious/noArrayIndexKey: Steps keep their order within each immutable ACP plan update.
                key={`${index}:${step.step}`}
                className="flex items-start gap-2 text-detail"
              >
                <Icon
                  aria-label={step.status.replaceAll("_", " ")}
                  className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                />
                <span>{step.step}</span>
              </li>
            )
          })}
        </ol>
      </TranscriptDisclosureContent>
    </Collapsible>
  )
}
