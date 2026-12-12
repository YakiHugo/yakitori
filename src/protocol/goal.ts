import type { EngineConfigChoice } from "./acp-config.ts"
import type { ModelSelection } from "./event-primitives.ts"
import { isJsonObject } from "./json.ts"

export type GoalReviewer =
  | Readonly<{ kind: "self" }>
  | Readonly<{ kind: "native"; selection: ModelSelection }>
  | Readonly<{
      kind: "acp"
      engineId: string
      model: EngineConfigChoice
      effort?: EngineConfigChoice
    }>

function text(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0
}

function choice(value: unknown): value is EngineConfigChoice {
  return (
    isJsonObject(value) &&
    text(value.configId) &&
    text(value.value) &&
    (value.explicit === undefined || typeof value.explicit === "boolean") &&
    Object.keys(value).every((key) =>
      ["configId", "value", "explicit"].includes(key),
    )
  )
}

export function isGoalReviewer(value: unknown): value is GoalReviewer {
  if (!isJsonObject(value)) return false
  switch (value.kind) {
    case "self":
      return Object.keys(value).length === 1
    case "native": {
      const { selection } = value
      return (
        Object.keys(value).length === 2 &&
        isJsonObject(selection) &&
        text(selection.provider) &&
        text(selection.model) &&
        (selection.effort === undefined || text(selection.effort)) &&
        Object.keys(selection).every((key) =>
          ["provider", "model", "effort"].includes(key),
        )
      )
    }
    case "acp":
      return (
        text(value.engineId) &&
        choice(value.model) &&
        (value.effort === undefined ||
          (choice(value.effort) &&
            value.effort.configId !== value.model.configId)) &&
        Object.keys(value).every((key) =>
          ["kind", "engineId", "model", "effort"].includes(key),
        )
      )
    default:
      return false
  }
}

export type GoalReview = Readonly<{
  verdict: "complete" | "continue" | "blocked" | "error"
  reason: string
  response: string
  inspections?: readonly string[]
  userMessages?: readonly string[]
  tokensUsed: number
  createdAt: string
  model: string
}>

function strings(value: unknown): boolean {
  return (
    value === undefined ||
    (Array.isArray(value) && value.every((item) => typeof item === "string"))
  )
}

export function isGoalReview(value: unknown): value is GoalReview {
  return (
    isJsonObject(value) &&
    (value.verdict === "continue" ||
      value.verdict === "complete" ||
      value.verdict === "blocked" ||
      value.verdict === "error") &&
    typeof value.reason === "string" &&
    typeof value.response === "string" &&
    strings(value.inspections) &&
    strings(value.userMessages) &&
    typeof value.tokensUsed === "number" &&
    Number.isSafeInteger(value.tokensUsed) &&
    value.tokensUsed >= 0 &&
    text(value.model) &&
    text(value.createdAt) &&
    Number.isFinite(Date.parse(value.createdAt))
  )
}

export const GoalStatus = {
  Active: "active",
  Paused: "paused",
  Blocked: "blocked",
  UsageLimited: "usage_limited",
  BudgetLimited: "budget_limited",
  Complete: "complete",
} as const

export type GoalStatus = (typeof GoalStatus)[keyof typeof GoalStatus]

export type ThreadGoal = Readonly<{
  id: string
  threadId: string
  objective: string
  reviewer?: GoalReviewer
  reviews?: readonly GoalReview[]
  reviewing?: boolean
  status: GoalStatus
  tokenBudget?: number
  tokensUsed: number
  timeUsedSeconds: number
  createdAt: string
  updatedAt: string
  inputId?: string
}>
