import { PersistContext } from "../core/thread-store.ts"
import { isGoalReviewer } from "../protocol/goal.ts"
import type { SetGoalInput } from "../runtime/extensions/goal-runtime.ts"
import type { ApplicationResult } from "./application-result.ts"
import type {
  ApiClearGoalResponse,
  ApiReadGoalResponse,
  ApiSetGoalResponse,
} from "./protocol.ts"
import { requireStoredThread } from "./session-dto.ts"
import type { SessionEventCoordinator } from "./session-event-coordinator.ts"
import type { ThreadServerHandlerOptions } from "./session-handler-contract.ts"
import { isUserSession } from "./session-navigation.ts"
import {
  fail,
  notFound,
  ok,
  requireDeleteSessionRequest,
} from "./session-request-validation.ts"
import { conflict, invalidInput } from "./thread-handler-errors.ts"
export type SessionGoalService = {
  read(input: unknown): Promise<ApplicationResult<ApiReadGoalResponse>>
  set(input: unknown): Promise<ApplicationResult<ApiSetGoalResponse>>
  clear(input: unknown): Promise<ApplicationResult<ApiClearGoalResponse>>
}
export function createSessionGoalService(
  options: Pick<ThreadServerHandlerOptions, "goals" | "store" | "sidebar">,
  coordinator: Pick<SessionEventCoordinator, "reporter" | "resumeRequired">,
): SessionGoalService {
  const { reporter, resumeRequired } = coordinator
  return {
    async read(input) {
      try {
        const { sessionId } = requireDeleteSessionRequest(input)
        if ((await options.store.readThreadMetadata(sessionId)) === undefined)
          throw notFound(`Session ${sessionId} was not found.`, { sessionId })
        return ok({ goal: options.goals?.read(sessionId) ?? null })
      } catch (error) {
        return fail(error, reporter, "read-goal")
      }
    },

    async set(input) {
      try {
        const { sessionId } = requireDeleteSessionRequest(input)
        const stored = await requireStoredThread(options.store, sessionId)
        if (!isUserSession(stored.metadata))
          throw conflict("Set the goal on the parent conversation.")
        if (stored.metadata.placement === "side")
          throw conflict(
            "Move this side chat to the main session list before setting a goal.",
          )
        if (options.goals === undefined)
          throw conflict("Goals are unavailable.")
        const value = input as Record<string, unknown>
        if (
          Object.keys(value).some(
            (key) =>
              ![
                "sessionId",
                "objective",
                "reviewer",
                "status",
                "tokenBudget",
                "inputId",
              ].includes(key),
          )
        )
          throw invalidInput("Unexpected goal field.")
        if (
          value.objective !== undefined &&
          (typeof value.objective !== "string" || !value.objective.trim())
        )
          throw invalidInput("objective must be nonempty text.")
        if (
          value.status !== undefined &&
          value.status !== "active" &&
          value.status !== "paused"
        )
          throw invalidInput(
            "Only active and paused are user-selectable goal states.",
          )
        if (value.reviewer !== undefined && !isGoalReviewer(value.reviewer))
          throw invalidInput("Invalid goal reviewer.")
        if (
          value.tokenBudget !== undefined &&
          value.tokenBudget !== null &&
          (typeof value.tokenBudget !== "number" ||
            !Number.isSafeInteger(value.tokenBudget) ||
            value.tokenBudget <= 0)
        )
          throw invalidInput(
            "tokenBudget must be a positive safe integer or null.",
          )
        if (
          value.inputId !== undefined &&
          value.inputId !== null &&
          (typeof value.inputId !== "string" || !value.inputId)
        )
          throw invalidInput("inputId must be a nonempty string or null.")
        const change: SetGoalInput = {
          ...(typeof value.objective === "string"
            ? { objective: value.objective.trim() }
            : {}),
          ...(value.status !== undefined ? { status: value.status } : {}),
          ...(value.reviewer !== undefined ? { reviewer: value.reviewer } : {}),
          ...(value.tokenBudget === null ||
          typeof value.tokenBudget === "number"
            ? { tokenBudget: value.tokenBudget }
            : {}),
          ...(value.inputId === null || typeof value.inputId === "string"
            ? { inputId: value.inputId }
            : {}),
        }
        const status = options.goals.read(sessionId)?.status
        const desiredStatus =
          change.status ??
          (status === "complete" || status === "budget_limited"
            ? "active"
            : (status ?? "active"))
        if (
          desiredStatus === "active" &&
          (await options.sidebar.presentation(sessionId)).archived
        )
          throw conflict("Restore this conversation before starting a goal.")
        // A goal can be meaningful before the first user Turn. Persist its
        // owning thread before writing the independent goal database.
        await options.store.persistThread(sessionId, PersistContext.GoalSet)
        const goal = options.goals.set(sessionId, change)
        if (goal.status === "active") {
          await resumeRequired(sessionId)
          options.goals.wake(sessionId)
        }
        return ok({ goal })
      } catch (error) {
        return fail(error, reporter, "set-goal")
      }
    },

    async clear(input) {
      try {
        const { sessionId } = requireDeleteSessionRequest(input)
        await requireStoredThread(options.store, sessionId)
        options.goals?.clear(sessionId)
        return ok({ goal: null })
      } catch (error) {
        return fail(error, reporter, "clear-goal")
      }
    },
  }
}
