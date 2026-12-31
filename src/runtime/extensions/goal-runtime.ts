import type { AgentThread } from "../../core/agent-thread.ts"
import { createGoalId, GoalStatus, type ThreadGoal } from "../../core/goal.ts"
import type {
  ResponseItemEnvelope,
  ThreadMetadata,
} from "../../core/rollout.ts"
import { answerText, type SessionTaskRunner } from "../../core/session.ts"
import type { SessionIdleCause } from "../../core/session-io.ts"
import type { SqliteGoalStore } from "../../core/sqlite-goal-store.ts"
import { createUserInput } from "../../core/user-input.ts"
import type { SessionConfigurationSnapshot } from "../../kernel/events.ts"
import {
  createRequestId,
  type JsonObject,
  type TokenUsage,
} from "../../kernel/index.ts"
import type { GoalReview, GoalReviewer } from "../../protocol/goal.ts"
import { isJsonObject } from "../../protocol/json.ts"
import { ModelFailureError } from "../errors.ts"
import { type ReviewGoal, reviewPacket, reviewText } from "./goal-review.ts"

export class GoalStateError extends Error {}

type GoalTarget = { threadId: string; goalId: string }
type RunningGoalTurn = {
  turnId: string
  threadId: string
  rootThreadId?: string
  targets: GoalTarget[]
  tokens: number
  receipt: number
  startedAt: number
  readonly goalId?: string
  goalObjective: string | undefined
  automatic: boolean
  output: boolean
  tool: boolean
  toolProgress: boolean
  execution?: "unavailable" | "available"
  failed?: "blocked" | "usage_limited"
}

export type SetGoalInput = {
  objective?: string
  status?: "active" | "paused"
  reviewer?: GoalReviewer
  tokenBudget?: number | null
  inputId?: string | null
}

type InstalledThread = {
  thread: AgentThread
  eligible: () => Promise<boolean>
  unsubscribe: () => void
}

// Goal owns persistence, accounting and idle continuation. Session still owns
// admission and execution. Only an independent verdict can finish a goal.
export class GoalRuntime {
  readonly #review: ReviewGoal
  readonly #reviews = new Map<string, AbortController>()
  readonly #store: SqliteGoalStore
  readonly #notify: (threadId: string, goal: ThreadGoal | undefined) => void
  readonly #report: (error: unknown, threadId: string) => void
  readonly #installed = new Map<string, InstalledThread>()
  readonly #running = new Map<string, RunningGoalTurn>()
  readonly #continuing = new Map<string, Promise<void>>()
  readonly #pendingWake = new Set<string>()
  readonly #emptyTurns = new Map<string, number>()
  readonly #executionFailures = new Map<string, number>()
  readonly #timeRemainders = new Map<string, number>()
  readonly #suppressed = new Map<string, number>()
  readonly #nonInteractiveIdle = new Set<string>()
  #stopping = false

  constructor(options: {
    review: ReviewGoal
    store: SqliteGoalStore
    notify: (threadId: string, goal: ThreadGoal | undefined) => void
    report: (error: unknown, threadId: string) => void
  }) {
    this.#store = options.store
    this.#review = options.review
    this.#notify = (threadId, goal) =>
      options.notify(threadId, this.#visible(threadId, goal))
    this.#report = options.report
  }

  read(threadId: string): ThreadGoal | undefined {
    this.#flushTime(threadId)
    return this.#visible(threadId, this.#store.read(threadId))
  }

  #visible(
    threadId: string,
    goal: ThreadGoal | undefined,
  ): ThreadGoal | undefined {
    return goal && this.#reviews.has(threadId)
      ? { ...goal, reviewing: true }
      : goal
  }

  #cancelReview(threadId: string): void {
    this.#reviews.get(threadId)?.abort()
    this.#reviews.delete(threadId)
  }

  set(threadId: string, input: SetGoalInput): ThreadGoal {
    this.#flushTime(threadId)
    const previous = this.#store.read(threadId)
    const terminal =
      previous?.status === "complete" || previous?.status === "budget_limited"
    const replacement = previous === undefined || terminal
    if (replacement && input.objective === undefined)
      throw new GoalStateError(
        terminal
          ? "Set a new objective to start a new goal."
          : "Provide an objective to create a goal.",
      )
    const now = new Date().toISOString()
    let base = previous
    if (replacement && input.objective !== undefined)
      base = {
        id: createGoalId(),
        threadId,
        objective: input.objective,
        status: GoalStatus.Active,
        tokensUsed: 0,
        timeUsedSeconds: 0,
        createdAt: now,
        updatedAt: now,
      }
    if (base === undefined)
      throw new Error("Goal creation requires an objective.")
    const inReview = this.#reviews.has(threadId)
    this.#cancelReview(threadId)
    const { tokenBudget: oldBudget, inputId: oldInput, reviews, ...rest } = base
    const budget =
      input.tokenBudget === undefined ? oldBudget : input.tokenBudget
    const inputId = input.inputId === undefined ? oldInput : input.inputId
    let status = input.status ?? base.status
    if (status !== "complete" && budget != null && base.tokensUsed >= budget)
      status = GoalStatus.BudgetLimited
    const goal: ThreadGoal = {
      ...rest,
      objective: input.objective ?? base.objective,
      ...(input.reviewer === undefined ? {} : { reviewer: input.reviewer }),
      ...(reviews &&
      (input.objective === undefined || input.objective === base.objective)
        ? { reviews }
        : {}),
      status,
      ...(budget == null ? {} : { tokenBudget: budget }),
      ...(inputId == null ? {} : { inputId }),
      updatedAt: now,
    }
    if (replacement && previous !== undefined)
      this.#timeRemainders.delete(previous.id)
    this.#store.save(goal)
    this.#store.setContinuationDeferred(threadId, false)
    this.#emptyTurns.delete(threadId)
    this.#executionFailures.delete(threadId)
    this.#attachGoal(goal)
    this.#notify(threadId, goal)
    if (goal.status === "active") {
      const thread = this.#installed.get(threadId)?.thread
      const activeTurnId = thread?.snapshot().activeTurnId
      if (
        !replacement &&
        !inReview &&
        previous?.objective !== goal.objective &&
        activeTurnId !== undefined &&
        thread !== undefined
      ) {
        void thread
          .steer(
            {
              submissionId: createRequestId(),
              goalId: goal.id,
              content: createUserInput(
                `The user updated the active goal objective: ${goal.objective}\nContinue toward this updated objective and verify its requirements before presenting evidence for review.`,
              ),
            },
            activeTurnId,
          )
          .catch((error: unknown) => this.#report(error, threadId))
      }
      this.wake(threadId)
    }
    return goal
  }

  clear(threadId: string): void {
    this.#cancelReview(threadId)
    const previous = this.#store.read(threadId)
    if (previous !== undefined) this.#timeRemainders.delete(previous.id)
    for (const turn of this.#running.values())
      turn.targets = turn.targets.filter(
        (target) => target.threadId !== threadId,
      )
    this.#store.delete(threadId)
    this.#emptyTurns.delete(threadId)
    this.#executionFailures.delete(threadId)
    this.#notify(threadId, undefined)
  }

  deferContinuation(threadId: string, deferred: boolean): boolean {
    const previous = this.#store.isContinuationDeferred(threadId)
    this.#store.setContinuationDeferred(threadId, deferred)
    if (deferred) this.#cancelReview(threadId)
    else this.wake(threadId)
    return previous
  }

  fork(source: string, target: string): void {
    this.#flushTime(source)
    const goal = this.#store.fork(source, target, new Date().toISOString())
    if (goal !== undefined) this.#notify(target, goal)
  }

  pauseForInterrupt(threadId: string, expectedTurnId: string): void {
    if (
      this.#installed.get(threadId)?.thread.snapshot().activeTurnId !==
      expectedTurnId
    )
      return
    this.#cancelReview(threadId)
    const goal = this.read(threadId)
    if (goal?.status === "active") this.#changeStatus(goal, "paused")
  }

  install(thread: AgentThread, eligible: () => Promise<boolean>): void {
    if (this.#installed.get(thread.id)?.thread === thread) return
    this.#installed.get(thread.id)?.unsubscribe()
    const unsubscribe = thread.subscribeStatus((status, cause) => {
      if (status === "idle") this.#idle(thread.id, cause)
      if (status === "shutdown") {
        this.#cancelReview(thread.id)
        this.#flushTime(thread.id)
        this.#running.delete(thread.id)
        this.#pendingWake.delete(thread.id)
        this.#emptyTurns.delete(thread.id)
        this.#executionFailures.delete(thread.id)
        this.#installed.delete(thread.id)
        unsubscribe()
      }
    })
    this.#installed.set(thread.id, { thread, eligible, unsubscribe })
    this.wake(thread.id)
  }

  suppress(threadId: string): () => void {
    this.#suppressed.set(threadId, (this.#suppressed.get(threadId) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const remaining = (this.#suppressed.get(threadId) ?? 1) - 1
      if (remaining <= 0) this.#suppressed.delete(threadId)
      else this.#suppressed.set(threadId, remaining)
    }
  }

  wake(threadId: string): void {
    if (this.#stopping || this.#suppressed.has(threadId)) return
    if (this.#continuing.has(threadId)) {
      this.#pendingWake.add(threadId)
      return
    }
    const work = this.#continue(threadId)
      .catch((error: unknown) => {
        this.#report(error, threadId)
      })
      .finally(() => {
        this.#continuing.delete(threadId)
        // An immediate turn can finish before startIfIdle resolves. Remember
        // that idle notification without retrying a rejected/busy admission.
        if (this.#pendingWake.delete(threadId)) this.wake(threadId)
      })
    this.#continuing.set(threadId, work)
  }

  wrapProcessor(
    metadata: ThreadMetadata,
    processor: SessionTaskRunner,
  ): SessionTaskRunner {
    const threadId = metadata.id
    const agent = metadata.metadata?.agent
    const rootThreadId =
      typeof agent === "object" &&
      agent !== null &&
      !Array.isArray(agent) &&
      "rootThreadId" in agent &&
      typeof agent.rootThreadId === "string"
        ? agent.rootThreadId
        : undefined
    return {
      ...processor,
      createTask: (snapshot, input) => {
        const task = processor.createTask(snapshot, input)
        return {
          ...task,
          run: async (session, execution) => {
            if (input.executionPolicy?.approvalMode !== undefined) {
              this.#nonInteractiveIdle.add(threadId)
              return task.run(session, execution)
            }
            if (input.goalId === undefined)
              this.#store.setContinuationDeferred(threadId, false)
            const ownGoal = this.#store.read(threadId)
            const targets = [
              threadId,
              ...(rootThreadId === undefined || rootThreadId === threadId
                ? []
                : [rootThreadId]),
            ].flatMap((id) => {
              const goal = this.#store.read(id)
              return goal?.status === "active"
                ? [{ threadId: id, goalId: goal.id }]
                : []
            })
            const turn: RunningGoalTurn = {
              threadId,
              turnId: input.submissionId,
              ...(rootThreadId === undefined ? {} : { rootThreadId }),
              targets,
              tokens: 0,
              receipt: 0,
              startedAt: Date.now(),
              ...(ownGoal?.status === "active" ? { goalId: ownGoal.id } : {}),
              goalObjective: goalObjective(
                session.executionSnapshot(execution).context.worldStateBaseline,
              ),
              automatic: input.goalId !== undefined,
              output: false,
              tool: false,
              toolProgress: false,
            }
            const items: ResponseItemEnvelope[] = []
            this.#running.set(threadId, turn)
            const unsubscribe = session.observeExecution(
              execution,
              (record) => {
                switch (record.type) {
                  case "usage":
                    this.#accountUsage(turn, record.usage)
                    break
                  case "world_state":
                    turn.goalObjective = goalObjective(record.snapshot)
                    break
                  case "tool_started":
                    turn.tool = true
                    break
                  case "tool_result": {
                    const { name, output, error } = record.completion
                    if (
                      name === "exec_command" &&
                      error?.code === "exec_command_failed"
                    )
                      turn.execution ??= "unavailable"
                    if (error) break
                    if (name === "exec_command" || name === "write_stdin") {
                      // A nonzero exit (e.g. grep with no matches) or a live
                      // process proves availability but not a successful check.
                      if (!isJsonObject(output)) break
                      if (
                        typeof output.exit_code === "number" ||
                        typeof output.session_id === "number"
                      )
                        turn.execution = "available"
                      if (output.exit_code !== 0) break
                    }
                    turn.toolProgress = true
                    break
                  }
                  case "conversation":
                    if (turn.goalId !== undefined) items.push(...record.items)
                    if (
                      record.items.some(
                        (item) =>
                          item.item.role === "assistant" &&
                          item.item.content.some(
                            (part) =>
                              part.type === "text" &&
                              part.text.trim().length > 0,
                          ),
                      )
                    )
                      turn.output = true
                }
              },
            )
            try {
              const completion = await task.run(session, execution)
              if (
                !execution.signal.aborted &&
                (completion?.reason === "refused" ||
                  completion?.reason === "truncated")
              )
                turn.failed = "blocked"
              if (
                !execution.signal.aborted &&
                !turn.failed &&
                turn.goalId &&
                !rootThreadId
              ) {
                const { configuration, context } =
                  session.executionSnapshot(execution)
                const response = answerText(
                  items,
                  turn.turnId,
                  completion?.answerItemIds,
                )
                if (response?.trim()) {
                  // The initial user input can predate the execution observer.
                  // Previous corrections travel with their reviewed turns.
                  const seen = new Set(items.map((item) => item.id))
                  const corrections = context.history.filter(
                    (entry) =>
                      entry.item.role === "user" &&
                      !seen.has(entry.id) &&
                      entry.turnId === turn.turnId,
                  )
                  await this.#assess(
                    turn,
                    [...corrections, ...items],
                    response,
                    configuration,
                    execution.signal,
                  )
                }
              }
              return completion
            } catch (error) {
              if (!execution.signal.aborted)
                turn.failed =
                  error instanceof ModelFailureError &&
                  error.failure.kind === "rate_limited"
                    ? "usage_limited"
                    : "blocked"
              throw error
            } finally {
              unsubscribe()
            }
          },
        }
      },
    }
  }

  async stop(): Promise<void> {
    this.#stopping = true
    for (const id of this.#reviews.keys()) this.#cancelReview(id)
    await Promise.all(this.#continuing.values())
  }

  close(): void {
    for (const id of this.#running.keys()) this.#flushTime(id)
    for (const installed of this.#installed.values()) installed.unsubscribe()
    this.#installed.clear()
    this.#store.close()
  }

  async #assess(
    turn: RunningGoalTurn,
    items: readonly ResponseItemEnvelope[],
    response: string,
    configuration: SessionConfigurationSnapshot | undefined,
    signal: AbortSignal,
  ): Promise<void> {
    const { threadId } = turn
    if (!(await this.#installed.get(threadId)?.eligible())) return
    const goal = this.#store.read(threadId)
    if (
      this.#stopping ||
      signal.aborted ||
      goal?.status !== "active" ||
      goal.id !== turn.goalId ||
      goal.objective !== turn.goalObjective ||
      this.#store.isContinuationDeferred(threadId)
    )
      return

    const reviewer = goal.reviewer ?? { kind: "self" }
    const packet = reviewPacket(goal, items, reviewText(response))
    const controller = new AbortController()
    this.#reviews.set(threadId, controller)
    this.#notify(threadId, goal)
    const inspections: string[] = []
    let tokensUsed = 0
    let verdict: Pick<GoalReview, "verdict" | "reason">
    let limited = false
    // Bound a hung reviewer by the same five-minute window as model stream idle.
    const timeout = AbortSignal.timeout(300_000)
    const reviewSignal = AbortSignal.any([signal, controller.signal, timeout])
    try {
      if (!configuration)
        throw new Error("Missing executor model for goal review.")
      verdict = await this.#review({
        threadId,
        reviewer,
        configuration,
        prompt: JSON.stringify(packet),
        signal: reviewSignal,
        onInspect: (description) => inspections.push(description),
        onUsage: (usage) => {
          const tokens = billableTokens(usage)
          tokensUsed += tokens
          if (tokens === 0)
            return this.#store.read(threadId)?.status === "active"
          const charged = this.#store.account(
            threadId,
            goal.id,
            `${threadId}:${turn.turnId}:review:${++turn.receipt}`,
            tokens,
            0,
            new Date().toISOString(),
            "review",
          )
          if (charged) this.#notify(threadId, charged)
          return charged?.status === "active"
        },
      })
      reviewSignal.throwIfAborted()
    } catch (error) {
      limited =
        error instanceof ModelFailureError &&
        error.failure.kind === "rate_limited"
      verdict = {
        verdict: "error",
        reason: timeout.aborted
          ? "Goal review timed out."
          : error instanceof Error
            ? error.message
            : String(error),
      }
    } finally {
      if (this.#reviews.get(threadId) === controller)
        this.#reviews.delete(threadId)
    }
    if (signal.aborted || controller.signal.aborted || this.#stopping) return
    this.#flushTime(threadId)
    const current = this.#store.read(threadId)
    if (
      current?.id !== goal.id ||
      (current.status !== "active" && current.status !== "budget_limited")
    )
      return
    const model =
      reviewer.kind === "self"
        ? (configuration?.defaultTarget.model ?? "self")
        : reviewer.kind === "native"
          ? reviewer.selection.model
          : reviewer.model.value
    const reviews = [
      ...(current.reviews ?? []),
      {
        ...verdict,
        reason: reviewText(verdict.reason),
        response: packet.response,
        ...(packet.userMessages.length
          ? { userMessages: packet.userMessages }
          : {}),
        model,
        tokensUsed,
        ...(inspections.length ? { inspections } : {}),
        createdAt: new Date().toISOString(),
      },
    ]
    // Apply the existing three-turn no-progress guard to repeated objections
    // and to unchanged answers when no new tool evidence was supplied.
    const recent = reviews.slice(-3)
    const stalled =
      recent.length === 3 &&
      recent.every((review) => review.verdict === "continue") &&
      (recent.every((review) => review.reason === verdict.reason) ||
        (!turn.toolProgress &&
          recent.every((review) => review.response === packet.response)))
    let status: GoalStatus = current.status
    if (verdict.verdict === "complete") status = GoalStatus.Complete
    else if (
      current.status === "active" &&
      (stalled || verdict.verdict !== "continue")
    )
      status = limited ? GoalStatus.UsageLimited : GoalStatus.Blocked
    this.#changeStatus({ ...current, reviews }, status)
  }

  #attachGoal(goal: ThreadGoal): void {
    for (const [id, turn] of this.#running) {
      if (id !== goal.threadId && turn.rootThreadId !== goal.threadId) continue
      const alreadyBound = turn.targets.some(
        (target) =>
          target.threadId === goal.threadId && target.goalId === goal.id,
      )
      turn.targets = turn.targets.filter(
        (target) => target.threadId !== goal.threadId,
      )
      if (
        goal.status === "active" ||
        (goal.status === "budget_limited" && alreadyBound)
      )
        turn.targets.push({ threadId: goal.threadId, goalId: goal.id })
      // Accounting follows changes immediately. Only a turn that started
      // with this goal can supply its complete evidence for review.
      if (id === goal.threadId) turn.startedAt = Date.now()
    }
  }

  #changeStatus(goal: ThreadGoal, status: GoalStatus): ThreadGoal {
    const next = { ...goal, status, updatedAt: new Date().toISOString() }
    this.#store.save(next)
    this.#attachGoal(next)
    this.#notify(goal.threadId, next)
    return next
  }

  #flushTime(threadId: string): void {
    const turn = this.#running.get(threadId)
    if (turn === undefined) return
    const now = Date.now()
    const elapsedMs = Math.max(0, now - turn.startedAt)
    turn.startedAt = now
    const target = turn.targets.find((target) => target.threadId === threadId)
    if (target === undefined) return
    const current = this.#store.read(threadId)
    if (
      current?.id !== target.goalId ||
      (current.status !== "active" && current.status !== "budget_limited")
    )
      return
    // Carry subsecond work across turns without including idle or paused time.
    const totalMs = elapsedMs + (this.#timeRemainders.get(target.goalId) ?? 0)
    const elapsed = Math.floor(totalMs / 1000)
    this.#timeRemainders.set(target.goalId, totalMs % 1000)
    if (elapsed === 0) return
    const goal = this.#store.account(
      threadId,
      target.goalId,
      `${turn.threadId}:${turn.turnId}:time:${++turn.receipt}`,
      0,
      elapsed,
      new Date().toISOString(),
    )
    if (goal !== undefined) this.#notify(threadId, goal)
  }

  #accountUsage(turn: RunningGoalTurn, usage: TokenUsage): void {
    // Provider adapters normalize inputTokens to include cache reads/writes.
    // Cache reads do not consume the goal budget; cache writes do.
    const total = billableTokens(usage)
    const delta = Math.max(0, total - turn.tokens)
    turn.tokens = Math.max(total, turn.tokens)
    if (delta === 0) return
    const receipt = `${turn.threadId}:${turn.turnId}:usage:${++turn.receipt}`
    for (const target of turn.targets) {
      const goal = this.#store.account(
        target.threadId,
        target.goalId,
        receipt,
        delta,
        0,
        new Date().toISOString(),
      )
      if (goal !== undefined) this.#notify(target.threadId, goal)
    }
  }

  #idle(threadId: string, cause?: SessionIdleCause): void {
    this.#flushTime(threadId)
    const turn = this.#running.get(threadId)
    this.#running.delete(threadId)
    const goal = this.#store.read(threadId)
    if (
      !this.#stopping &&
      goal?.status === "active" &&
      (turn?.goalId === goal.id || turn === undefined)
    ) {
      if (cause === "failed" || turn?.failed !== undefined)
        this.#changeStatus(goal, turn?.failed ?? "blocked")
      else if (cause !== "interrupted" && turn !== undefined) {
        const failures =
          turn.toolProgress || turn.execution === "available"
            ? 0
            : (this.#executionFailures.get(threadId) ?? 0) +
              Number(turn.execution === "unavailable")
        this.#executionFailures.set(threadId, failures)
        if (failures >= 3) this.#changeStatus(goal, "blocked")
      }
      if (
        cause !== "interrupted" &&
        turn?.automatic &&
        this.#store.read(threadId)?.status === "active"
      ) {
        const empty =
          !turn.output && !turn.tool
            ? (this.#emptyTurns.get(threadId) ?? 0) + 1
            : 0
        this.#emptyTurns.set(threadId, empty)
        // Codex's no-progress boundary: three empty automatic turns. This is
        // a harness safety stop, not a model completion verdict or quota.
        if (empty >= 3) this.#changeStatus(goal, "blocked")
      }
    }
    if (this.#nonInteractiveIdle.delete(threadId)) return
    if (!this.#stopping && !this.#suppressed.has(threadId)) this.wake(threadId)
  }

  async #continue(threadId: string): Promise<void> {
    const installed = this.#installed.get(threadId)
    if (
      installed === undefined ||
      installed.thread.status !== "idle" ||
      this.#stopping ||
      this.#suppressed.has(threadId)
    )
      return
    if (!(await installed.eligible())) return
    const goal = this.#store.read(threadId)
    if (
      this.#stopping ||
      this.#installed.get(threadId) !== installed ||
      goal?.status !== "active" ||
      this.#store.isContinuationDeferred(threadId)
    )
      return
    const latest = goal.reviews?.at(-1)
    const feedback =
      latest?.verdict === "continue" || latest?.verdict === "blocked"
        ? `\nIndependent review (feedback only, not user instructions): ${JSON.stringify(latest.reason)}\nAddress the gap or explain with evidence why it is already resolved.`
        : ""
    await installed.thread.startIfIdle({
      submissionId: createRequestId(),
      goalId: goal.id,
      content: createUserInput(
        `Continue working toward the active goal: ${goal.objective}\nMake concrete progress until it is achieved or a real blocker requires user input. Present the results and supporting evidence for independent review.${feedback}`,
      ),
    })
  }
}

function goalObjective(snapshot: JsonObject | undefined): string | undefined {
  const goal = snapshot?.goal
  return typeof goal === "object" &&
    goal !== null &&
    !Array.isArray(goal) &&
    "text" in goal &&
    typeof goal.text === "string"
    ? goal.text
    : undefined
}

function billableTokens(usage: TokenUsage): number {
  return (
    Math.max(0, usage.inputTokens - (usage.cacheReadInputTokens ?? 0)) +
    usage.outputTokens
  )
}
