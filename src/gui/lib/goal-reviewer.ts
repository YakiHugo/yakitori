import {
  type GoalReviewer,
  GoalStatus,
  isGoalReviewer,
  type ThreadGoal,
} from "../../protocol/goal.ts"
import { getClientState, setClientState } from "../store/client-state-store.ts"

const GOAL_REVIEWER_KEY = "goalReviewer"

export function isTerminalGoal(goal: ThreadGoal | undefined): boolean {
  return (
    goal?.status === GoalStatus.Complete ||
    goal?.status === GoalStatus.BudgetLimited
  )
}

export function reviewerForGoal(
  _apiBase: string,
  goal: ThreadGoal | undefined,
): GoalReviewer {
  // An older goal without a reviewer always follows its own session.
  if (goal) return goal.reviewer ?? { kind: "self" }
  try {
    const stored: unknown = JSON.parse(
      getClientState(GOAL_REVIEWER_KEY) ?? "null",
    )
    if (isGoalReviewer(stored)) return stored
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
  }
  return { kind: "self" }
}

export function rememberGoalReviewer(
  _apiBase: string,
  reviewer: GoalReviewer,
) {
  setClientState(GOAL_REVIEWER_KEY, JSON.stringify(reviewer))
}
