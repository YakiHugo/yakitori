import {
  ArrowLeft,
  ArrowUp,
  ChevronRight,
  CircleCheck,
  CirclePause,
  CirclePlay,
  Clock3,
  Pencil,
  ShieldCheck,
  Target,
  Trash2,
  Undo2,
} from "lucide-react"
import { type ReactNode, useEffect, useRef } from "react"
import type { ApiSessionDetail } from "../../protocol/application.ts"
import {
  type GoalReview,
  GoalStatus,
  type GoalStatus as GoalStatusValue,
  type ThreadGoal,
} from "../../protocol/goal.ts"
import type { Message, Translate } from "../i18n/messages.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { isTerminalGoal, reviewerForGoal } from "../lib/goal-reviewer.ts"
import { useSessionStore } from "../store/renderer-stores.ts"
import { selectCurrentThreadId } from "../store/session-state.ts"
import {
  readThreadScopeValue,
  useThreadScopeState,
  writeThreadScopeValue,
} from "../store/thread-scope-store.ts"
import { useWorkspaceStore } from "../store/workspace-store.ts"
import {
  GoalReviewerLabel,
  type ReviewerDraft,
  useReviewerControls,
} from "./goal-reviewer.tsx"
import { Button } from "./ui/button.tsx"

export function GoalBar() {
  const { locale, t } = useTranslation()
  const session = useSessionStore((state) => state.selectedSession)
  const setGoal = useSessionStore((state) => state.setGoal)
  const openGoal = useWorkspaceStore((state) => state.openGoal)
  const clearGoal = useSessionStore((state) => state.clearGoal)
  const saving = useSessionStore((state) =>
    state.inFlightActions.has(`goal:${session?.id}`),
  )
  if (!session?.goal) return null
  const goal = session.goal
  if (goal.status === GoalStatus.Complete)
    return goal.reviews?.length ? (
      <div className="conversation-goal mx-auto w-full px-4 text-xs text-muted-foreground">
        <button
          type="button"
          data-goal-trigger=""
          onClick={() => openGoal("details")}
          className="flex items-center gap-2 rounded-lg px-2 py-1 hover:bg-accent hover:text-foreground"
        >
          <CircleCheck className="size-3.5" />
          {t("Goal achieved")}
          <span className="underline underline-offset-2">
            {t("View reviews")}
          </span>
        </button>
      </div>
    ) : null
  const nextStatus = goalToggleStatus(goal.status)
  const running = nextStatus === GoalStatus.Paused
  async function clear(sessionId: string) {
    const initial = useSessionStore.getState()
    const thread = selectCurrentThreadId(initial)
    const workspace = useWorkspaceStore.getState()
    const tab = workspace.tabs.find(
      (item) => item.kind === "goal" && item.workspaceSessionId === thread,
    )
    if (!(await clearGoal(sessionId))) return
    const current = useSessionStore.getState()
    if (
      current.apiBase !== initial.apiBase ||
      current.selectedSession?.id !== sessionId ||
      current.selectedSession.goal
    )
      return
    writeThreadScopeValue(`${initial.apiBase}:${thread}`, "goal.edits", {})
    if (tab && useWorkspaceStore.getState().tabs.includes(tab))
      workspace.closeTab(tab.id)
  }
  return (
    <section
      aria-label={t("Session goal")}
      className="conversation-goal mx-auto w-full"
    >
      <div className="goal-strip">
        <button
          type="button"
          data-goal-trigger=""
          className="goal-strip-summary"
          title={goal.objective}
          aria-controls="workspace-panel"
          onClick={() => openGoal("details")}
        >
          <Target className="size-3.5 shrink-0" />
          <span className="goal-strip-state text-foreground font-medium">
            {goal.reviewing
              ? t("Reviewing goal…")
              : t(goalStatusLabel(goal.status))}
          </span>
          <span className="goal-strip-objective truncate">
            {goal.objective}
          </span>
          <span
            className="goal-strip-usage truncate tabular-nums"
            title={t("Goal execution usage")}
          >
            {goal.tokenBudget === undefined
              ? formatGoalElapsed(goal.timeUsedSeconds, t)
              : formatGoalTokens(goal, locale, t)}
          </span>
        </button>
        <GoalIconButton
          label={t("Clear goal")}
          disabled={saving}
          onClick={() => void clear(session.id)}
        >
          <Trash2 />
        </GoalIconButton>
        {nextStatus && (
          <GoalIconButton
            disabled={saving}
            label={running ? t("Pause goal") : t("Resume goal")}
            onClick={() =>
              void setGoal({ sessionId: session.id, status: nextStatus })
            }
          >
            {running ? <CirclePause /> : <CirclePlay />}
          </GoalIconButton>
        )}
        <GoalIconButton label={t("Edit goal")} onClick={() => openGoal("edit")}>
          <Pencil />
        </GoalIconButton>
      </div>
    </section>
  )
}

function formatGoalTokens(goal: ThreadGoal, locale: string, t: Translate) {
  const used = goal.tokensUsed.toLocaleString(locale)
  return goal.tokenBudget === undefined
    ? t("{0} tokens", used)
    : t("{0} / {1} tokens", used, goal.tokenBudget.toLocaleString(locale))
}

export function GoalPanel({
  mode,
  revision,
}: Readonly<{ mode: "details" | "edit"; revision: number }>) {
  const session = useSessionStore((state) =>
    state.hydratingSessionId === undefined &&
    state.selection.sessionId === state.selectedSession?.id
      ? state.selectedSession
      : undefined,
  )
  if (!session) return null
  if (mode === "details" && session.goal)
    return <GoalDetails key={revision} goal={session.goal} />
  return <GoalForm key={`${session.id}:${revision}`} session={session} />
}

function GoalDetails({ goal }: Readonly<{ goal: ThreadGoal }>) {
  const { locale, t } = useTranslation()
  const openGoal = useWorkspaceStore((state) => state.openGoal)
  const panel = useRef<HTMLElement>(null)
  useEffect(() => {
    panel.current?.focus({ preventScroll: true })
  }, [])
  return (
    <section
      ref={panel}
      tabIndex={-1}
      aria-label={t("Goal details")}
      className="goal-panel outline-none"
    >
      <div className="flex items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-sm font-medium">
          {goal.status === GoalStatus.Complete ? (
            <CircleCheck size={16} />
          ) : (
            <Target size={16} />
          )}
          {goal.reviewing
            ? t("Reviewing goal…")
            : t(goalStatusLabel(goal.status))}
        </h2>
        <GoalIconButton label={t("Edit goal")} onClick={() => openGoal("edit")}>
          <Pencil />
        </GoalIconButton>
      </div>
      <p className="mt-2 whitespace-pre-wrap text-body">{goal.objective}</p>
      <div className="goal-metadata">
        <p>
          <Clock3 />
          {formatGoalElapsed(goal.timeUsedSeconds, t)} ·{" "}
          {formatGoalTokens(goal, locale, t)}
        </p>
        <p>
          <ShieldCheck />
          <span>
            {t("Independent review")} ·{" "}
            <GoalReviewerLabel reviewer={goal.reviewer} />
          </span>
        </p>
      </div>
      <ReviewHistory goal={goal} />
    </section>
  )
}

function GoalForm({ session }: Readonly<{ session: ApiSessionDetail }>) {
  const { t } = useTranslation()
  const apiBase = useSessionStore((state) => state.apiBase)
  const setGoal = useSessionStore((state) => state.setGoal)
  const openGoal = useWorkspaceStore((state) => state.openGoal)
  const saving = useSessionStore((state) =>
    state.inFlightActions.has(`goal:${session.id}`),
  )
  const objective = useRef<HTMLTextAreaElement>(null)
  const budgetInput = useRef<HTMLInputElement>(null)
  useEffect(() => {
    objective.current?.focus({ preventScroll: true })
  }, [])

  // Only override edited fields so live accounting and reviews can still update.
  const threadId = useSessionStore(selectCurrentThreadId)
  const scope = `${apiBase}:${threadId}`
  const [edits, setEdits] = useThreadScopeState<{
    objective?: string
    budget?: string
    reviewer?: ReviewerDraft
  }>(scope, "goal.edits", {})
  const savedObjective = session.goal?.objective ?? ""
  const savedBudget = session.goal?.tokenBudget?.toString() ?? ""
  const savedReviewer = reviewerForGoal(apiBase, session.goal)
  const draft = edits.objective ?? savedObjective
  const budgetDraft = edits.budget ?? savedBudget
  const requested = edits.reviewer ?? savedReviewer
  const { controls, reviewer } = useReviewerControls(requested, (next) =>
    setEdits({ ...edits, reviewer: next }),
  )
  const reviewerChanged =
    JSON.stringify(requested) !== JSON.stringify(savedReviewer)
  const dirty =
    draft.trim() !== savedObjective.trim() ||
    budgetDraft.trim() !== savedBudget.trim() ||
    reviewerChanged
  const tokenBudget = budgetDraft.trim() === "" ? null : Number(budgetDraft)
  const validBudget =
    tokenBudget === null ||
    (Number.isSafeInteger(tokenBudget) && tokenBudget > 0)
  const replaceTerminal = isTerminalGoal(session.goal)
  const starting = !session.goal || replaceTerminal
  const canSave =
    !saving && !!draft.trim() && dirty && validBudget && !!reviewer
  async function save() {
    if (!canSave || !reviewer) return
    // Browsers expose an incomplete number as "", which also means unlimited.
    if (!budgetDraft && budgetInput.current?.validity.badInput) {
      budgetInput.current.reportValidity()
      return
    }
    const text = draft.trim()
    const done = await setGoal({
      sessionId: session.id,
      objective: text,
      ...(starting || reviewerChanged ? { reviewer } : {}),
      ...(starting ? { status: GoalStatus.Active, inputId: null } : {}),
      ...(budgetDraft.trim() === savedBudget.trim() && !replaceTerminal
        ? {}
        : { tokenBudget }),
    })
    const current = useSessionStore.getState()
    if (
      !done ||
      current.apiBase !== apiBase ||
      current.selection.sessionId !== session.id
    )
      return
    const saved = current.selectedSession?.goal
    if (
      saved?.objective !== text ||
      (saved.tokenBudget ?? null) !== tokenBudget ||
      JSON.stringify(saved.reviewer ?? { kind: "self" }) !==
        JSON.stringify(reviewer)
    )
      return
    // A delayed save must not replace a new draft or pull a different tab into view.
    if (readThreadScopeValue(scope, "goal.edits", edits) !== edits) return
    setEdits({})
    if (objective.current) openGoal("details")
  }
  return (
    <form
      aria-label={t("Goal editor")}
      noValidate
      className="goal-panel flex min-h-0 flex-1 flex-col"
      onSubmit={(event) => {
        event.preventDefault()
        void save()
      }}
    >
      <div className="flex items-center gap-2 pb-3">
        {session.goal && (
          <GoalIconButton
            label={t("Back to goal")}
            onClick={() => openGoal("details")}
          >
            <ArrowLeft />
          </GoalIconButton>
        )}
        <h2 className="text-sm font-medium">
          {t(starting ? "Set goal" : "Edit goal")}
        </h2>
      </div>
      <div className="flex min-h-0 flex-col gap-5 overflow-y-auto p-1 -mx-1">
        <textarea
          ref={objective}
          aria-label={t("Goal")}
          value={draft}
          onChange={(event) =>
            setEdits({ ...edits, objective: event.target.value })
          }
          onKeyDown={(event) => {
            if (
              event.key === "Enter" &&
              (event.metaKey || event.ctrlKey) &&
              !event.nativeEvent.isComposing
            ) {
              event.preventDefault()
              void save()
            }
          }}
          placeholder={t("What should this conversation accomplish?")}
          className="min-h-28 w-full shrink-0 resize-y rounded-xl border bg-card px-3 py-2 text-body outline-none focus-visible:border-ring"
        />
        {controls}
        <div className="grid gap-2">
          <label
            htmlFor="goal-token-budget"
            className="text-detail font-medium"
          >
            {t("Token budget (optional)")}
          </label>
          <input
            ref={budgetInput}
            id="goal-token-budget"
            type="number"
            min="1"
            step="1"
            value={budgetDraft}
            onChange={(event) =>
              setEdits({ ...edits, budget: event.target.value })
            }
            aria-invalid={!validBudget}
            aria-describedby={
              !validBudget ? "goal-token-budget-help" : undefined
            }
            placeholder={t("No token budget")}
            className="h-9 min-w-0 rounded-lg border bg-background px-3 text-detail outline-none focus-visible:border-ring"
          />
          {!validBudget && (
            <p
              id="goal-token-budget-help"
              role="alert"
              className="text-xs text-destructive"
            >
              {t("Enter a positive whole number of tokens.")}
            </p>
          )}
        </div>
      </div>
      <div className="flex shrink-0 items-center justify-end gap-2 pt-4">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="rounded-full text-muted-foreground"
          disabled={!dirty || saving}
          onClick={() => setEdits({})}
        >
          <Undo2 />
          {t("Revert")}
        </Button>
        <Button
          type="submit"
          size="sm"
          className="rounded-full px-4"
          disabled={!canSave}
        >
          {t(
            replaceTerminal
              ? "Start new goal"
              : starting
                ? "Start goal"
                : "Save",
          )}
          {starting && <ArrowUp />}
        </Button>
      </div>
    </form>
  )
}

const reviewLabels = {
  complete: "Review passed",
  continue: "More work needed",
  blocked: "Review blocked",
  error: "Review failed",
} satisfies Record<GoalReview["verdict"], Message>

function ReviewHistory({ goal }: { goal: ThreadGoal }) {
  const { locale, t } = useTranslation()
  const reviews = goal.reviews ?? []
  if (!reviews.length) return null
  const total = reviews.reduce((sum, review) => sum + review.tokensUsed, 0)
  return (
    <section
      aria-label={t("Review history")}
      className="goal-reviews mt-5 border-t pt-5 text-xs"
    >
      <div className="mb-2 flex items-center justify-between gap-2">
        <h3 className="text-sm font-medium">{t("Review history")}</h3>
        {reviews.length > 1 && (
          <span className="text-muted-foreground">
            {t("{0} tokens", total.toLocaleString(locale))}
          </span>
        )}
      </div>
      {reviews.toReversed().map((review, index) => (
        <details
          key={review.createdAt}
          open={index === 0}
          className="border-b py-3 last:border-0"
        >
          <summary className="text-detail font-medium">
            <ChevronRight />
            {t(reviewLabels[review.verdict])}
            <span className="ml-auto text-xs font-normal text-muted-foreground">
              {t("{0} tokens", review.tokensUsed.toLocaleString(locale))}
            </span>
          </summary>
          <p className="mt-1 break-words pl-5 text-muted-foreground">
            {review.model} · {new Date(review.createdAt).toLocaleString(locale)}
          </p>
          <p className="mt-2 whitespace-pre-wrap break-words text-body">
            {review.reason}
          </p>
          {review.inspections?.length ? (
            <details className="mt-2 text-muted-foreground">
              <summary>
                <ChevronRight />
                {t("Evidence reviewed ({0})", review.inspections.length)}
              </summary>
              <pre className="mt-1 whitespace-pre-wrap break-all rounded-md bg-muted p-2 leading-relaxed text-foreground">
                {review.inspections.join("\n")}
              </pre>
            </details>
          ) : null}
          {review.response ? (
            <details className="mt-2 text-muted-foreground">
              <summary>
                <ChevronRight />
                {t("Submitted for review")}
              </summary>
              <p className="mt-1 whitespace-pre-wrap break-words leading-relaxed">
                {review.response}
              </p>
            </details>
          ) : null}
        </details>
      ))}
    </section>
  )
}

function GoalIconButton({
  label,
  disabled,
  onClick,
  children,
}: Readonly<{
  label: string
  disabled?: boolean
  onClick(): void
  children: ReactNode
}>) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className="goal-action"
    >
      {children}
    </button>
  )
}

function goalStatusLabel(status: GoalStatusValue): Message {
  switch (status) {
    case GoalStatus.Paused:
      return "Paused goal"
    case GoalStatus.Blocked:
      return "Goal stalled"
    case GoalStatus.UsageLimited:
      return "Goal usage limited"
    case GoalStatus.BudgetLimited:
      return "Goal limited"
    case GoalStatus.Complete:
      return "Goal achieved"
    default:
      return "Pursuing goal"
  }
}

function goalToggleStatus(
  status: GoalStatusValue,
): "active" | "paused" | undefined {
  switch (status) {
    case GoalStatus.Active:
      return GoalStatus.Paused
    case GoalStatus.Paused:
    case GoalStatus.Blocked:
    case GoalStatus.UsageLimited:
      return GoalStatus.Active
    default:
      return undefined
  }
}

function formatGoalElapsed(seconds: number, t: Translate): string {
  const whole = Math.max(0, Math.floor(seconds))
  if (whole < 60) return t("{0}s", whole)
  const minutes = Math.floor(whole / 60)
  if (minutes < 60) return t("{0}m", minutes)
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest === 0 ? t("{0}h", hours) : t("{0}h {1}m", hours, rest)
}
