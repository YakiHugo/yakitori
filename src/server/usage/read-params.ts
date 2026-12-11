import type { UsageReadParams } from "../../protocol/usage.ts"
import { invalidInput } from "../thread-handler-errors.ts"
import { requireRecord } from "../session-request-validation.ts"

export function parseUsageRead(input: unknown): UsageReadParams {
  const { range, date, timeZone, refresh, nativeOnly } = requireRecord(
    input,
    "usage/read params must be an object.",
  )
  if (
    range !== undefined &&
    range !== 7 &&
    range !== 30 &&
    range !== 90 &&
    range !== 366 &&
    range !== "all"
  )
    throw invalidInput("range must be 7, 30, 90, 366, or all.")
  if (
    date !== undefined &&
    (typeof date !== "string" ||
      !/^\d{4}-\d\d-\d\d$/.test(date) ||
      !Number.isFinite(Date.parse(date)) ||
      new Date(date).toISOString().slice(0, 10) !== date)
  )
    throw invalidInput("date must be a valid YYYY-MM-DD calendar date.")
  if (timeZone !== undefined) {
    if (typeof timeZone !== "string" || !timeZone || /^[+-]/.test(timeZone))
      throw invalidInput("timeZone must be an IANA time zone.")
    try {
      new Intl.DateTimeFormat("en", { timeZone })
    } catch (error) {
      if (error instanceof RangeError)
        throw invalidInput("timeZone must be an IANA time zone.")
      throw error
    }
  }
  if (refresh !== undefined && typeof refresh !== "boolean")
    throw invalidInput("refresh must be a boolean.")
  if (nativeOnly !== undefined && typeof nativeOnly !== "boolean")
    throw invalidInput("nativeOnly must be a boolean.")
  return {
    ...(range === undefined ? {} : { range }),
    ...(date === undefined ? {} : { date }),
    ...(timeZone === undefined ? {} : { timeZone }),
    ...(refresh === undefined ? {} : { refresh }),
    ...(nativeOnly === undefined ? {} : { nativeOnly }),
  }
}
