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

it("reads the selected range and civil day while preserving the full heatmap, roving tab stop and calendar pacing", async () => {
  request.mockImplementation(async (_method, params) => ({
    usage: params.date
      ? {
          ...emptyDashboard,
          sources: dashboardFixture.sources,
          dailyBySource: dashboardFixture.dailyBySource,
          costWindowsBySource: dashboardFixture.costWindowsBySource,
        }
      : dashboardFixture,
  }))
  render(<UsageSection />)
  fireEvent.click(screen.getByRole("button", { name: "Last 7 days" }))
  await waitFor(() => expect(screen.getByText("7 days")).toBeTruthy())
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
      screen.getByText("No usage recorded for this selection."),
    ).toBeTruthy(),
  )
  expect(request).toHaveBeenLastCalledWith("usage/read", {
    range: 366,
    date: "2025-10-03",
    timeZone: localZone,
  })
  expect(first.getAttribute("aria-pressed")).toBe("true")
  const daily = screen.getByRole("group", { name: "Daily bars" })
  expect(
    within(daily).getByRole("button", { name: /^Oct 3, 2025/, pressed: true }),
  ).toBeTruthy()
  expect(within(heat).getAllByRole("button")).toHaveLength(366)
  expect(screen.getByText("This month").nextElementSibling?.textContent).toBe(
    "≥ $3.00",
  )
  expect(
    screen.getByText("Week over week").nextElementSibling?.textContent,
  ).toBe("↗ 50% · priced only")
  fireEvent.click(screen.getByRole("button", { name: "Clear day filter" }))
  await waitFor(() =>
    expect(screen.getByText(/3 sessions · 8 messages/)).toBeTruthy(),
  )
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
  ).toContain("—")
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
    screen
      .getByText("Estimated cost")
      .nextElementSibling?.querySelector("strong")?.textContent,
  ).toBe("—")
  expect(
    screen.getByText("2 turns have no reported usage or cost."),
  ).toBeTruthy()
})
