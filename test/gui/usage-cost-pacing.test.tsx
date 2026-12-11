import { cleanup, render, screen } from "@testing-library/react"
import { afterEach, expect, it } from "vitest"
import { TooltipProvider } from "../../src/gui/components/ui/tooltip.tsx"
import { UsageCostPacing } from "../../src/gui/components/usage/usage-cost-pacing.tsx"
import type { CostWindowSummary } from "../../src/protocol/usage.ts"

const pacing: CostWindowSummary = {
  todayUsd: 4,
  thisWeekUsd: 4,
  previousWeekUsd: 2,
  thisMonthUsd: 12,
  previousMonthUsd: 8,
  allTimeUsd: 50,
  unpricedWindows: ["previousWeek", "thisMonth"],
  activeDaysAllTime: 7,
  dayOfMonth: 10,
  daysInMonth: 30,
}
afterEach(cleanup)

it("marks a partial monthly forecast and labels changes in priced spend when either period is incomplete", () => {
  render(<UsageCostPacing pacing={{ ...pacing, projectedMonthUsd: 36 }} />, {
    wrapper: TooltipProvider,
  })
  expect(
    screen.getByText("Monthly projection").nextElementSibling?.textContent,
  ).toBe("≥ $36.00")
  expect(
    screen.getByText("Week over week").nextElementSibling?.textContent,
  ).toBe("↗ 100% · priced only")
  expect(
    screen.getByText("Month over month").nextElementSibling?.textContent,
  ).toBe("↗ 50% · priced only")
})

it("keeps changes unavailable with a zero baseline or a wholly unpriced current period", () => {
  render(
    <UsageCostPacing
      pacing={{
        ...pacing,
        previousWeekUsd: 0,
        thisMonthUsd: 0,
      }}
    />,
    { wrapper: TooltipProvider },
  )
  for (const label of [
    "Week over week",
    "Month over month",
    "Monthly projection",
  ])
    expect(screen.getByText(label).nextElementSibling?.textContent).toBe("—")
})
