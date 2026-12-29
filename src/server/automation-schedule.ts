import { previewOccurrence } from "../shared/automation-time.ts"
import type {
  AutomationDraft,
  AutomationTrigger,
} from "../protocol/automation.ts"
import { ConfigurationError } from "./config-errors.ts"

function invalid(): never {
  throw new ConfigurationError("Invalid automation configuration.")
}

export function fields(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) invalid()
  return input as Record<string, unknown>
}

export function text(input: unknown): string {
  if (typeof input !== "string" || !input.trim()) invalid()
  return input.trim()
}

function schedule(value: unknown): AutomationTrigger {
  const t = fields(value)
  switch (t.kind) {
    case "cron":
      return {
        kind: t.kind,
        expression: text(t.expression),
        timezone: text(t.timezone),
      }
    case "interval":
      if (
        typeof t.minutes !== "number" ||
        !Number.isSafeInteger(t.minutes) ||
        t.minutes < 1
      )
        invalid()
      return { kind: t.kind, minutes: t.minutes }
    case "once":
      if (typeof t.at !== "number" || !Number.isSafeInteger(t.at)) invalid()
      return { kind: t.kind, at: t.at }
    case "event":
      if (t.outcome !== "completed" && t.outcome !== "failed") invalid()
      return {
        kind: t.kind,
        outcome: t.outcome,
        ...(t.sessionId === undefined ? {} : { sessionId: text(t.sessionId) }),
      }
    default:
      return invalid()
  }
}

export function nextOccurrence(
  t: AutomationTrigger,
  now: number,
): number | null {
  if (t.kind === "event") return null
  const next = previewOccurrence(t, now)
  if (!next)
    throw new ConfigurationError("Choose a schedule with a future occurrence.")
  return next
}

export function parseDraft(input: unknown): AutomationDraft {
  const d = fields(input)
  const prompt = text(d.prompt)
  const name =
    (typeof d.name === "string" && d.name.trim()) ||
    prompt.split("\n")[0]?.slice(0, 60) ||
    prompt
  if (d.target !== "existing" && d.target !== "dedicated" && d.target !== "new")
    invalid()
  if (d.access !== "none" && d.access !== "read" && d.access !== "web")
    invalid()
  if (d.notify !== "always" && d.notify !== "failure" && d.notify !== "silent")
    invalid()
  if (typeof d.catchUp !== "boolean") invalid()
  const model = d.model === undefined ? undefined : fields(d.model)
  const trigger = schedule(d.trigger)
  if (trigger.kind === "event" && !trigger.sessionId && !d.projectId)
    throw new ConfigurationError("Select an event source session or project.")
  return {
    name,
    prompt,
    trigger,
    target: d.target,
    access: d.access,
    notify: d.notify,
    catchUp: d.catchUp,
    ...(d.projectId === undefined ? {} : { projectId: text(d.projectId) }),
    ...(d.target === "existing"
      ? { sessionId: text(d.sessionId) }
      : model
        ? {
            model: {
              provider: text(model.provider),
              model: text(model.model),
              ...(model.effort === undefined
                ? {}
                : { effort: text(model.effort) }),
            },
          }
        : {}),
  }
}
