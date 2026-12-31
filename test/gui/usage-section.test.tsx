// @vitest-environment happy-dom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { UsageSection } from "../../src/gui/components/usage-section.tsx"
import { useProvidersStore } from "../../src/gui/store/renderer-stores.ts"
import { usageFormat } from "../../src/gui/usage-format.ts"
import {
  dashboardFixture,
  emptyDashboard,
  native,
} from "./usage-dashboard-fixture.ts"

const { request } = vi.hoisted(() => ({
  request:
    vi.fn<
      (method: string, params: Record<string, unknown>) => Promise<unknown>
    >(),
}))
vi.mock("../../src/gui/lib/rpc-client.ts", () => ({
  getAppRpcClient: () => ({ request }),
}))
const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone
beforeEach(() => {
  useProvidersStore.setState({
    usageWindow: { range: 30 },
    usage: { summary: dashboardFixture, window: { range: 30 }, loading: false },
  })
  request.mockReset().mockResolvedValue({ usage: dashboardFixture })
})
afterEach(cleanup)

it("reads the selected range and civil day while preserving the full heatmap, roving tab stop, trend selection and calendar pacing", async () => {
  request.mockImplementation(async (_method, params) => ({
    usage: params.date
      ? {
          ...emptyDashboard,
          sources: dashboardFixture.sources,
          dailyBySource: dashboardFixture.dailyBySource,
          costWindowsBySource: {
            all: {
              todayUsd: 3,
              thisWeekUsd: 3,
              previousWeekUsd: 2,
              thisMonthUsd: 3,
              previousMonthUsd: 2,
              allTimeUsd: 5,
              unpricedWindows: ["today", "thisWeek", "thisMonth", "allTime"],
              activeDaysAllTime: 2,
              dayOfMonth: 3,
              daysInMonth: 31,
            },
          },
        }
      : dashboardFixture,
  }))
  render(<UsageSection />)
  const topbar = screen
    .getByRole("heading", { name: "Usage" })
    .closest("header")
  if (!topbar) throw new Error("Missing usage header")
  const header = within(topbar)
  fireEvent.click(screen.getByRole("button", { name: "Last 7 days" }))
  await header.findByText("Last 7 days")
  expect(
    header.getByRole("button", { name: "Last 7 days", pressed: true }),
  ).toBeTruthy()
  expect(request).toHaveBeenLastCalledWith("usage/read", {
    range: 7,
    timeZone: localZone,
  })
  const heat = screen.getByRole("group", { name: "Calendar days" })
  const cells = within(heat).getAllByRole("button") as HTMLButtonElement[]
  const first = cells[0] as HTMLButtonElement
  const last = cells.at(-1) as HTMLButtonElement
  fireEvent.keyDown(last, { key: "Home" })
  expect(document.activeElement).toBe(first)
  fireEvent.keyDown(first, { key: "ArrowRight" })
  expect(document.activeElement).toBe(cells[7])
  expect(cells.filter((cell) => cell.tabIndex === 0)).toEqual([cells[7]])
  fireEvent.click(first)
  await waitFor(() =>
    expect(
      screen.getAllByText("No usage recorded for this selection.").length,
    ).toBeGreaterThan(0),
  )
  expect(request).toHaveBeenLastCalledWith("usage/read", {
    range: 366,
    date: "2025-10-03",
    timeZone: localZone,
  })
  expect(first.getAttribute("aria-pressed")).toBe("true")
  const daily = screen.getByRole("group", { name: "Daily trend" })
  expect(
    within(daily).getByRole("button", { name: /^Oct 3, 2025/, pressed: true }),
  ).toBeTruthy()
  expect(within(heat).getAllByRole("button")).toHaveLength(366)
  expect(
    screen.getByText("This month").parentElement?.querySelector("strong")
      ?.textContent,
  ).toBe("$3.00+")
  expect(screen.getByText("WoW").querySelector("b")?.textContent).toBe("↗ 50%")
  fireEvent.click(screen.getByRole("button", { name: "Clear day filter" }))
  await header.findByText("Last 1 year")
  expect(
    header.getByRole("button", { name: "Last 1 year", pressed: true }),
  ).toBeTruthy()
  expect(request).toHaveBeenLastCalledWith("usage/read", {
    range: 366,
    timeZone: localZone,
  })
})

it("distinguishes an unreadable native history and entirely unpriced usage from a priced zero", () => {
  useProvidersStore.setState({
    usage: {
      loading: false,
      summary: {
        ...dashboardFixture,
        unavailableThreads: 2,
        totalsBySource: [{ ...native, pricedTokens: 0, estimatedCostUsd: 0 }],
      },
    },
  })
  render(<UsageSection />)
  expect(screen.getByRole("alert").textContent).toContain(
    "2 conversation histories",
  )
  expect(
    screen.getByText("Estimated cost").nextElementSibling?.textContent,
  ).toBe("—")
})

it("does not show a zero-dollar estimate for a completed turn with no reported tokens or bill", () => {
  useProvidersStore.setState({
    usage: {
      loading: false,
      summary: {
        ...emptyDashboard,
        sources: dashboardFixture.sources,
        totalsBySource: [
          {
            ...native,
            inputTokens: 0,
            outputTokens: 0,
            cacheReadInputTokens: 0,
            cacheWriteInputTokens: 0,
            pricedTokens: 0,
            unmeteredTurns: 2,
            estimatedCostUsd: 0,
          },
        ],
      },
    },
  })
  render(<UsageSection />)
  expect(
    screen.getByText("Estimated cost").nextElementSibling?.textContent,
  ).toBe("—")
  expect(
    screen.getByText("2 turns have no reported usage or cost."),
  ).toBeTruthy()
})

it("toggles between compact breakdown columns and full exact columns across tabs", () => {
  render(<UsageSection />)
  expect(screen.queryByRole("columnheader", { name: "Messages" })).toBeNull()
  fireEvent.click(screen.getByRole("button", { name: "Full columns" }))
  expect(screen.getByRole("columnheader", { name: "Messages" })).toBeTruthy()
  expect(screen.getByRole("columnheader", { name: "Cache write" })).toBeTruthy()
  fireEvent.click(screen.getByRole("button", { name: "Compact columns" }))
  expect(screen.queryByRole("columnheader", { name: "Messages" })).toBeNull()
})

it("formats zh-CN tokens with K/M/B units and narrow USD symbols without 8-digit noise", () => {
  const zh = usageFormat("zh-CN")
  expect(zh.compact(842)).toBe("842")
  expect(zh.compact(1_000)).toBe("1K")
  expect(zh.compact(15_400)).toBe("15.4K")
  expect(zh.compact(999_999)).toBe("1M")
  expect(zh.compact(3_620_000)).toBe("3.62M")
  expect(zh.compact(123_500_000)).toBe("124M")
  expect(zh.compact(1_234_567_890)).toBe("1.23B")
  expect(zh.money(0)).toBe("$0")
  expect(zh.money(0.00348291)).toBe("<$0.01")
  expect(zh.exactMoney(0.00348291)).toBe("$0.0035")
  expect(zh.money(48.2)).toBe("$48.20")
  expect(zh.coveredCost(48.2, true)).toBe("$48.20+")
  expect(zh.percent(0.0002)).toBe("<0.1%")
  expect(zh.percent(0.9997)).toBe(">99.9%")
  expect(zh.trendPercent(12.4)).toBe(">999%")
  expect(zh.rangeLabel(366)).toBe("近 1 年")
})
