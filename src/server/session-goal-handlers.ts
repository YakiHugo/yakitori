import { isGoalStatus } from "../core/goal.ts"
import { PersistContext } from "../core/thread-store.ts"
import type { SetGoalInput } from "../runtime/extensions/goal-runtime.ts"
import { invalidInput } from "./thread-handler-errors.ts"
import type {
  ThreadServerHandlerOptions,
  ThreadServerHandlers,
} from "./session-handler-contract.ts"
import { requireStoredThread } from "./session-dto.ts"
import {
  requireDeleteSessionRequest,
  ok,
  fail,
  notFound,
  conflict,
} from "./session-request-validation.ts"
import type { SessionEventCoordinator } from "./session-event-coordinator.ts"
export function createGoalHandlers(
  options: ThreadServerHandlerOptions,
  coordinator: SessionEventCoordinator,
): Pick<ThreadServerHandlers, "readGoal" | "setGoal" | "clearGoal"> {
  const { reporter, resumeRequired } = coordinator
  return {
    async readGoal(input) {
      try {
        const { sessionId } = requireDeleteSessionRequest(input)
        if ((await options.store.readThreadMetadata(sessionId)) === undefined)
          throw notFound(`Session ${sessionId} was not found.`, { sessionId })
        return ok({ goal: options.goals?.read(sessionId) ?? null })
      } catch (error) {
        return fail(error, reporter, "read-goal")
      }
    },

    async setGoal(input) {
      try {
        const { sessionId } = requireDeleteSessionRequest(input)
        const stored = await requireStoredThread(options.store, sessionId)
        if (options.goals === undefined)
          throw conflict("Goals are unavailable.")
        const value = input as Record<string, unknown>
        if (
          Object.keys(value).some(
            (key) =>
              ![
                "sessionId",
                "objective",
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
        if (value.status !== undefined && !isGoalStatus(value.status))
          throw invalidInput("Invalid goal status.")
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
          ...(isGoalStatus(value.status) ? { status: value.status } : {}),
          ...(value.tokenBudget === null ||
          typeof value.tokenBudget === "number"
            ? { tokenBudget: value.tokenBudget }
            : {}),
          ...(value.inputId === null || typeof value.inputId === "string"
            ? { inputId: value.inputId }
            : {}),
        }
        const desiredStatus =
          change.status ?? options.goals.read(sessionId)?.status ?? "active"
        if (
          desiredStatus === "active" &&
          (await options.sidebar.presentation(sessionId)).archived
        )
          throw conflict("Restore this conversation before starting a goal.")
        const lastContext = stored.rollout
          .filter(({ item }) => item.type === "turn_context")
          .at(-1)?.item
        const configuration =
          options.manager.getThread(sessionId)?.snapshot().configuration ??
          (lastContext?.type === "turn_context"
            ? lastContext.context.configuration
            : undefined)
        const enabledTools = configuration?.enabledTools
        if (
          desiredStatus === "active" &&
          enabledTools !== undefined &&
          !enabledTools.includes("update_goal")
        )
          throw conflict(
            "Goal tools are unavailable in this session's tool configuration. Start a new session to pursue a goal.",
          )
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

    async clearGoal(input) {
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
