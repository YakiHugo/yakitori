import {
  type GoalReviewer,
  GoalStatus,
  isGoalReviewer,
  type ThreadGoal,
} from "../../protocol/goal.ts"

function preferenceKey(apiBase: string) {
  return JSON.stringify(["yakitori.goalReviewer", apiBase])
}

export function isTerminalGoal(goal: ThreadGoal | undefined): boolean {
  return (
    goal?.status === GoalStatus.Complete ||
    goal?.status === GoalStatus.BudgetLimited
  )
}

export function reviewerForGoal(
  apiBase: string,
  goal: ThreadGoal | undefined,
): GoalReviewer {
  // An older goal without a reviewer always follows its own session.
  if (goal) return goal.reviewer ?? { kind: "self" }
  try {
    const stored: unknown = JSON.parse(
      localStorage.getItem(preferenceKey(apiBase)) ?? "null",
    )
    if (isGoalReviewer(stored)) return stored
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof DOMException))
      throw error
  }
  return { kind: "self" }
}

export function rememberGoalReviewer(apiBase: string, reviewer: GoalReviewer) {
  try {
    localStorage.setItem(preferenceKey(apiBase), JSON.stringify(reviewer))
  } catch (error) {
    // A full or unavailable preference store can't undo the server's save.
    if (!(error instanceof DOMException)) throw error
  }
}
