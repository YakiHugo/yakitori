import {
  Check,
  ChevronRight,
  Circle,
  CircleDot,
  ListChecks,
  LoaderCircle,
} from "lucide-react"
import { useEffect, useId, useState } from "react"
import type {
  SessionPlan,
  UserQuestion,
  UserQuestions,
} from "../../../protocol/user-interaction.ts"
import { contextSourceAttributes } from "../../conversation-context.ts"
import type { ExecutionEntry } from "../../../shared/execution-view.ts"
import { executionEntries } from "../../../shared/execution-view.ts"
import { useTranslation } from "../../i18n/use-translation.ts"
import { ApiRequestError, getAppRpcClient } from "../../lib/rpc-client.ts"
import { cn } from "../../lib/utils.ts"
import {
  questionAnswerMemory,
  useQuestionDelivery,
} from "../../question-answer-memory.ts"
import { useSessionStore } from "../../store/renderer-stores.ts"
import { useThreadScopeState } from "../../store/thread-scope-store.ts"
import { useConversationScope } from "../conversation-scope.tsx"
import { QuestionRecord } from "../question-choices.tsx"
import { QuestionEditor } from "../question-editor.tsx"
import { TranscriptDisclosureContent } from "../transcript-disclosure.tsx"
import { Button } from "../ui/button.tsx"
import { Collapsible, CollapsibleTrigger } from "../ui/collapsible.tsx"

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
  const { sessionId, apiBase, threadId } = useConversationScope()
  const reply = useSessionStore((state) =>
    executionEntries(state.execution).find(
      (entry) => entry.kind === "user_input" && entry.questionId === toolCallId,
    ),
  )
  const answered = reply?.kind === "user_input"
  const open = useSessionStore((state) =>
    state.execution.pendingQuestionIds.includes(toolCallId),
  )
  const delivery = useQuestionDelivery(apiBase, sessionId, toolCallId)
  const [error, setError] = useThreadScopeState<string | undefined>(
    threadId,
    `questions:${toolCallId}:error`,
    undefined,
  )
  useEffect(() => {
    if (answered && sessionId !== undefined)
      questionAnswerMemory.acknowledge(apiBase, sessionId, toolCallId)
  }, [answered, apiBase, sessionId, toolCallId])

  async function send(answers: readonly string[]) {
    if (!sessionId || answered || (!open && !delivery)) return
    const attempt = questionAnswerMemory.reserve(
      apiBase,
      sessionId,
      toolCallId,
      answers,
    )
    if (!attempt) return
    setError(undefined)
    try {
      await getAppRpcClient(apiBase).request("session/question/answer", {
        sessionId,
        toolCallId,
        answers: attempt.answers,
      })
      attempt.settle("received")
    } catch (reason) {
      const rejected =
        reason instanceof ApiRequestError &&
        reason.code !== undefined &&
        reason.code !== "internal_error"
      if (!attempt.settle(rejected ? "rejected" : "unconfirmed")) return
      if (rejected)
        useSessionStore.getState().restoreQuestionDraft(sessionId, toolCallId)
      setError(
        reason instanceof Error ? reason.message : t("Could not send answers."),
      )
    }
  }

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
      className={!answered && delivery ? "interaction-block" : "min-w-0"}
      onSubmit={(event) => event.preventDefault()}
    >
      {answered ? (
        <QuestionAnswerCell reply={reply} request={request} />
      ) : delivery ? (
        <>
          <div
            className="flex items-center gap-2 text-detail text-muted-foreground"
            role="status"
          >
            {delivery.status !== "unconfirmed" && (
              <LoaderCircle
                aria-hidden="true"
                className="size-4 shrink-0 motion-safe:animate-spin"
              />
            )}
            {delivery.status === "sending"
              ? t("Sending…")
              : delivery.status === "received"
                ? t("Answers received; waiting for confirmation.")
                : t(
                    "Answer delivery is unconfirmed. Retry sends the same answers, not a new submission.",
                  )}
          </div>
          <dl className="grid gap-2 pl-6 text-detail">
            {request.questions.map(({ title }, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: The tool call fixes question order.
              <div key={index}>
                <dt className="text-muted-foreground">{title}</dt>
                <dd className="whitespace-pre-wrap">
                  {delivery.answers[index]}
                </dd>
              </div>
            ))}
          </dl>
          {delivery.status === "unconfirmed" && (
            <div className="interaction-actions">
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => void send(delivery.answers)}
              >
                {t("Retry same answers")}
              </Button>
            </div>
          )}
        </>
      ) : open ? (
        <QuestionEditor
          threadId={threadId}
          toolCallId={toolCallId}
          questions={request.questions}
          disabled={!sessionId}
          onSkip={() => useSessionStore.getState().dismissQuestions(toolCallId)}
          onSend={(answers) => void send(answers)}
        />
      ) : null}
      {!answered && !open && (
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
      )}
      {!answered && error ? (
        <p role="alert" className="mt-1 text-detail text-destructive">
          {error}
        </p>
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
