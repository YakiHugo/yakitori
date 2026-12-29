import { Cron } from "croner"
import type { AutomationTrigger } from "../protocol/automation.ts"

// Previews, confirmation messages and the runner must agree on calendar rules.
// Croner only calculates occurrences. The server owns timers and restart policy.
export function previewOccurrence(
  t: AutomationTrigger,
  now: number,
): number | undefined {
  if (t.kind === "event") return
  let next: number | undefined
  if (t.kind === "cron") {
    const expression = t.expression.trim()
    if (
      !/^[\d*,/ -]+$/.test(expression) ||
      expression.split(/\s+/).length !== 5
    )
      return
    try {
      new Intl.DateTimeFormat("en", { timeZone: t.timezone })
      next = new Cron(expression, {
        timezone: t.timezone,
        mode: "5-part",
        paused: true,
      })
        .nextRun(new Date(now))
        ?.getTime()
    } catch {
      return
    }
  } else if (t.kind === "once") next = t.at
  else if (Number.isSafeInteger(t.minutes)) next = now + t.minutes * 60000
  if (next && next > now && Number.isFinite(new Date(next).getTime()))
    return next
}

export function calendarFields(expression: string) {
  const [minute, hour, date, month, weekday] = expression.split(/\s+/)
  if (
    month !== "*" ||
    !minute ||
    !hour ||
    !/^\d{1,2}$/.test(minute) ||
    !/^\d{1,2}$/.test(hour)
  )
    return
  const time = `${hour.padStart(2, "0")}:${minute.padStart(2, "0")}`
  if (date === "*" && weekday === "*")
    return { frequency: "Daily", time, day: "1" } as const
  if (date === "*" && weekday === "1-5")
    return { frequency: "Weekdays", time, day: "1" } as const
  if (date === "*" && weekday && /^[0-6]$/.test(weekday))
    return { frequency: "Weekly", time, day: weekday } as const
  if (weekday === "*" && date && /^\d{1,2}$/.test(date))
    return { frequency: "Monthly", time, day: date } as const
}
