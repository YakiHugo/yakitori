import type { ModelSelection } from "./event-primitives.ts"

export type AutomationTrigger =
  | { kind: "cron"; expression: string; timezone: string }
  | { kind: "once"; at: number }
  | { kind: "interval"; minutes: number }
  | { kind: "event"; outcome: "completed" | "failed"; sessionId?: string }

export type AutomationAccess = "none" | "read" | "web"

export type AutomationDraft = {
  name: string
  prompt: string
  trigger: AutomationTrigger
  target: "new" | "dedicated" | "existing"
  sessionId?: string
  projectId?: string
  model?: ModelSelection
  access: AutomationAccess
  notify: "always" | "failure" | "silent"
  catchUp: boolean
}

export type Automation = AutomationDraft & {
  id: string
  revision: number
  enabled: boolean
  nextAt: number | null
  dedicatedId?: string
  weixin?: boolean
}

export type AutomationRun = {
  id: string
  automationId: string
  at: number
  status:
    | "queued"
    | "running"
    | "completed"
    | "failed"
    | "skipped"
    | "interrupted"
  sessionId?: string
  sourceSessionId?: string
  sourceTurnId?: string
  detail?: string
  delivery?: "sent" | "failed"
}

export type AutomationCommand =
  | { action: "create"; draft: AutomationDraft }
  | { action: "update"; id: string; revision: number; draft: AutomationDraft }
  | {
      action: "pause" | "resume" | "delete" | "run"
      id: string
      revision: number
    }

export type AutomationState = {
  plans: Automation[]
  runs: AutomationRun[]
}
