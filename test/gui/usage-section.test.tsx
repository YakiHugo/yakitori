// @vitest-environment happy-dom
import {
  act,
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
import { usageView } from "../../src/gui/usage-view.ts"
import {
  dashboardFixture,
  emptyDashboard,
  external,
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

it("combines distinct source window totals, local calendar dates and independent agent pacing", () => {
  const view = usageView(dashboardFixture, "all", { range: 30 })
  expect(view.totals.sessions).toBe(3)
  expect(view.activeDays).toBe(2)
  expect(view.calendar).toHaveLength(366)
  expect(view.calendar[0]?.date).toBe("2025-10-03")
  expect(view.calendar.at(-1)).toMatchObject({
    date: "2026-10-03",
    sessions: 2,
    inputTokens: 220,
    outputTokens: 50,
  })
  expect(view.totals.estimatedCacheSavingsUsd).toBeUndefined()
  const leap = usageView(
    { ...emptyDashboard, generatedAt: "2024-02-29T16:01Z" },
    "all",
    { range: 7 },
  )
  expect(leap.calendar.slice(-3).map((day) => day.date)).toEqual([
    "2024-02-28",
    "2024-02-29",
    "2024-03-01",
  ])
})

it("filters every card by agent without reading again, and uses one metric for ranking and calendar intensity", () => {
  render(<UsageSection />)
  expect(
    screen.getByText(/3 sessions · 8 messages · 320 tokens · Est. ≥ \$3.00/),
  ).toBeTruthy()
  expect(
    screen.getByText(/Partial pricing · 120 of 320 tokens priced/),
  ).toBeTruthy()
  const models = screen.getByRole("region", { name: "Model usage" })
  expect(within(models).getAllByRole("listitem")[0]?.textContent).toContain(
    "Kestrel",
  )
  const calendar = screen.getByRole("group", { name: "Calendar days" })
  const firstActive = within(calendar).getByRole("button", {
    name: /Oct 2, 2026 · 50 tokens · 1 turn ·/,
  })
  expect(firstActive.getAttribute("data-level")).toBe("1")
  fireEvent.click(screen.getByRole("button", { name: "Cost" }))
  expect(firstActive.getAttribute("data-level")).toBe("2")
  expect(within(models).getAllByRole("listitem")[0]?.textContent).toContain(
    "Lark",
  )
  const agents = screen.getByRole("region", { name: "By agent" })
  fireEvent.click(within(agents).getByRole("button", { name: /Yakitori/ }))
  expect(
    screen.getByText(/2 sessions · 3 messages · 120 tokens · Est. \$3.00/),
  ).toBeTruthy()
  expect(
    screen.getByText("Est. cache savings").nextElementSibling?.textContent,
  ).toBe("$0.75")
  expect(screen.queryByText(/Partial pricing/)).toBeNull()
  expect(screen.queryByText("Kestrel")).toBeNull()
  expect(screen.queryByText("Catalog")).toBeNull()
  expect(
    screen.getByText("Monthly projection").nextElementSibling?.textContent,
  ).toBe("$31.00")
  expect(
    screen.getByText("Week over week").nextElementSibling?.textContent,
  ).toBe("↗ 50%")
  expect(
    screen.getByText("Month over month").nextElementSibling?.textContent,
  ).toBe("↘ 50%")
  const hours = screen.getByRole("group", { name: "Local hours" })
  expect(within(hours).getAllByRole("button")).toHaveLength(24)
  expect(
    within(hours).getByRole("button", {
      name: /01:00 · 3 messages · 2 turns · 120 tokens · Est. \$3.00/,
    }),
  ).toBeTruthy()
  expect(request).not.toHaveBeenCalled()
})

it("uses messages for mixed hourly activity and switches to turns for a turns-only agent", () => {
  const turnsOnly = { ...external, messages: 0 }
  useProvidersStore.setState({
    usage: {
      loading: false,
      summary: {
        ...emptyDashboard,
        sources: dashboardFixture.sources,
        totalsBySource: [native, turnsOnly],
        hourlyBySource: [
          { ...native, hour: 1 },
          { ...turnsOnly, hour: 19 },
        ],
      },
    },
  })
  render(<UsageSection />)
  const chart = within(screen.getByRole("region", { name: "When you work" }))
  const evening = chart.getByRole("button", {
    name: /19:00 · 0 messages · 4 turns/,
  })
  const mark = evening.querySelector("span")
  expect(chart.getByText("Messages")).toBeTruthy()
  expect(chart.getByText("Peak 3")).toBeTruthy()
  expect(mark?.style.height).toBe("0%")
  fireEvent.click(screen.getByRole("button", { name: "Codex" }))
  expect(chart.getByText("Turns")).toBeTruthy()
  expect(chart.getByText("Peak 4")).toBeTruthy()
  expect(mark?.style.height).toBe("100%")
})

it("scales model and agent bars to their leaders and reports shares of the whole period", () => {
  render(<UsageSection />)
  for (const name of ["Model usage", "By agent"]) {
    const [leader, runnerUp] = within(
      screen.getByRole("region", { name }),
    ).getAllByRole("listitem")
    expect(leader?.textContent).toContain("62.5%")
    expect(leader?.querySelector("i")?.style.width).toBe("100%")
    expect(runnerUp?.textContent).toContain("37.5%")
    expect(runnerUp?.querySelector("i")?.style.width).toBe("60%")
  }
})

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

it("keeps days already shown in the current chart and reveals an unrecorded heatmap day in a covering period", async () => {
  render(<UsageSection />)
  const daily = within(screen.getByRole("group", { name: "Daily bars" }))
  fireEvent.click(daily.getByRole("button", { name: /^Oct 2, 2026/ }))
  expect(request).toHaveBeenLastCalledWith("usage/read", {
    range: 30,
    date: "2026-10-02",
    timeZone: localZone,
  })
  await daily.findByRole("button", { name: /^Oct 2, 2026/, pressed: true })
  const periods = within(screen.getByRole("group", { name: "Usage period" }))
  fireEvent.click(periods.getByRole("button", { name: "All time" }))
  await screen.findByText("2 recorded days")
  const heat = within(screen.getByRole("group", { name: "Calendar days" }))
  fireEvent.click(heat.getByRole("button", { name: /^Oct 2, 2026/ }))
  expect(request).toHaveBeenLastCalledWith("usage/read", {
    range: "all",
    date: "2026-10-02",
    timeZone: localZone,
  })
  fireEvent.click(await daily.findByRole("button", { pressed: true }))
  await periods.findByRole("button", { name: "All time", pressed: true })
  expect(screen.queryByRole("button", { name: "Clear day filter" })).toBeNull()
  fireEvent.click(heat.getByRole("button", { name: /^Aug 15, 2026/ }))
  expect(request).toHaveBeenLastCalledWith("usage/read", {
    range: 90,
    date: "2026-08-15",
    timeZone: localZone,
  })
  expect(
    await daily.findByRole("button", { name: /^Aug 15, 2026/, pressed: true }),
  ).toBeTruthy()
})

it("keeps exact model, agent, project, day and top-session rows available with the active source", async () => {
  render(<UsageSection />)
  fireEvent.click(screen.getByRole("button", { name: "Yakitori" }))
  const nest = screen.getByRole("button", { name: /Nest 2 sessions/ })
  fireEvent.click(nest)
  const projects = await screen.findByRole("table", { name: "Projects" })
  expect(
    within(projects)
      .getByRole("row", { name: /Nest.*120.*\$3.00/ })
      .getAttribute("aria-current"),
  ).toBe("true")
  expect(document.activeElement).toBe(
    within(projects).getByRole("rowheader", { name: /Nest/ }),
  )
  fireEvent.click(screen.getByText("Detailed breakdown"))
  await waitFor(() =>
    expect(screen.queryByRole("table", { name: "Projects" })).toBeNull(),
  )
  fireEvent.click(nest)
  expect(document.activeElement).toBe(
    within(await screen.findByRole("table", { name: "Projects" })).getByRole(
      "rowheader",
      { name: /Nest/ },
    ),
  )
  for (const [tab, row] of [
    ["Models", "Lark"],
    ["Agents", "Yakitori"],
    ["Days", "Oct 3, 2026"],
    ["Top sessions", "Build the renderer"],
  ] as const) {
    fireEvent.click(screen.getByRole("button", { name: tab }))
    const table = screen.getByRole("table", { name: tab })
    expect(
      within(table).getByRole("rowheader", { name: new RegExp(row) }),
    ).toBeTruthy()
    expect(within(table).queryByText("Audit the index")).toBeNull()
  }
})

it("reports refresh failures, then re-reads the active window with the updated prices", async () => {
  render(<UsageSection />)
  request.mockRejectedValueOnce(new Error("Pricing service unavailable"))
  fireEvent.click(screen.getByRole("button", { name: "Refresh prices" }))
  expect((await screen.findByRole("alert")).textContent).toContain(
    "Pricing service unavailable",
  )
  let finish: ((value: unknown) => void) | undefined
  request.mockImplementation(async (method) =>
    method === "usage/refreshPricing"
      ? new Promise((resolve) => {
          finish = resolve
        })
      : {
          usage: {
            ...dashboardFixture,
            pricing: {
              ...dashboardFixture.pricing,
              stale: false,
              updatedAt: "2026-10-04",
            },
          },
        },
  )
  fireEvent.click(screen.getByRole("button", { name: "Refresh prices" }))
  expect(
    screen.getByRole("button", { name: "Refreshing prices…" }),
  ).toHaveProperty("disabled", true)
  fireEvent.click(screen.getByRole("button", { name: "Last 90 days" }))
  await act(async () => finish?.({ pricing: dashboardFixture.pricing }))
  expect(request).toHaveBeenLastCalledWith("usage/read", {
    range: 90,
    timeZone: localZone,
  })
  expect(await screen.findByText("Prices updated Oct 4, 2026")).toBeTruthy()
  expect(screen.queryByText("Pricing may be outdated.")).toBeNull()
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

it("keeps sources and period controls available without empty charts or fabricated totals", () => {
  useProvidersStore.setState({
    usage: { loading: false, summary: emptyDashboard },
  })
  render(<UsageSection />)
  expect(screen.getByText("No usage recorded for this selection.")).toBeTruthy()
  expect(screen.getByRole("button", { name: "View data sources" })).toBeTruthy()
  expect(screen.getByRole("button", { name: "Last 7 days" })).toBeTruthy()
  expect(screen.queryByRole("group", { name: "Daily bars" })).toBeNull()
  expect(screen.queryByText("Estimated cost")).toBeNull()
  expect(screen.queryByText(/0 sessions/)).toBeNull()
})

it("uses singular counts and distinguishes a known zero from missing cost", () => {
  useProvidersStore.setState({
    usage: {
      loading: false,
      summary: {
        ...dashboardFixture,
        totalsBySource: [
          { ...native, sessions: 1, messages: 1, estimatedCostUsd: 0 },
        ],
        dailyBySource: [{ ...native, date: "2026-10-03", estimatedCostUsd: 0 }],
      },
    },
  })
  render(<UsageSection />)
  expect(
    screen.getByText(/1 session · 1 message · 120 tokens · Est. \$0.00/),
  ).toBeTruthy()
  expect(screen.getByText("1 active day")).toBeTruthy()
})
