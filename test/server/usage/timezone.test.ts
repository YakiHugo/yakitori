import { expect, it } from "vitest"
import { parseUsageRead } from "../../../src/server/usage/read-params.ts"
import { localCalendar } from "../../../src/server/usage/timezone.ts"

it("puts both occurrences of a DST fold in one local hour and skips the nonexistent spring hour", () => {
  const local = localCalendar("America/New_York")
  expect(local(Date.parse("2026-03-08T06:59:59Z"))).toEqual({
    date: "2026-03-08",
    hour: 1,
  })
  expect(local(Date.parse("2026-03-08T07:00:00Z"))).toEqual({
    date: "2026-03-08",
    hour: 3,
  })
  for (const instant of ["2026-11-01T05:30:00Z", "2026-11-01T06:30:00Z"])
    expect(local(Date.parse(instant))).toEqual({ date: "2026-11-01", hour: 1 })
})

it.each([
  { timeZone: "Moon/Base" },
  { date: "2026-02-29" },
  { range: 365 },
  { refresh: "true" },
])("rejects invalid read filters %o before scanning", (params) =>
  expect(() => parseUsageRead(params)).toThrow())
