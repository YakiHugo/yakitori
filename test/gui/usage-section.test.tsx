// @vitest-environment happy-dom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ThreadUsageSummary } from "../../src/core/sqlite-thread-usage-projection.ts"
import { UsageSection } from "../../src/gui/components/usage-section.tsx"
import { useProvidersStore } from "../../src/gui/store/renderer-stores.ts"
import { createInitialSessionState } from "../../src/gui/store/session-state.ts"
import {
  emptyUsage,
  totalTokens,
  usageCalendar,
  usageView,
} from "../../src/gui/usage-view.ts"
import { setTestRendererState } from "../support/renderer-state-fixture.ts"

const latest = {
  ...emptyUsage,
  inputTokens: 100,
  outputTokens: 20,
  cacheReadInputTokens: 60,
  cacheWriteInputTokens: 10,
  turns: 2,
}
const older = { ...emptyUsage, inputTokens: 200, outputTokens: 80, turns: 1 }
const summary: ThreadUsageSummary = {
  generatedAt: "2026-10-02T18:00:00Z",
  recentAccountIds: [],
  totals: {
    ...emptyUsage,
    inputTokens: 1300,
    outputTokens: 100,
    turns: 4,
    cacheReadInputTokens: 60,
    cacheWriteInputTokens: 10,
  },
  days: [
    { ...older, date: "2026-09-01" },
    { ...latest, date: "2026-10-02" },
  ],
  models: [
    { ...latest, provider: "codex", model: "example" },
    { ...older, provider: "other", model: "example" },
    {
      ...emptyUsage,
      inputTokens: 1000,
      turns: 1,
      provider: "legacy",
      model: "old",
    },
  ],
  modelDays: [
    { ...latest, date: "2026-10-02", provider: "codex", model: "example" },
    { ...older, date: "2026-09-01", provider: "other", model: "example" },
  ],
  threads: [
    {
      ...latest,
      threadId: "a",
      title: "Conversation",
      updatedAt: "2026-10-02T18:00:00Z",
      totalTokens: 120,
    },
  ],
}

beforeEach(() =>
  setTestRendererState({
    ...createInitialSessionState(),
    usage: { summary, loading: false },
  }),
)
afterEach(cleanup)

describe("usage periods", () => {
  it("zero-fills UTC calendar days including leap day, without counting cache twice", () => {
    const days = usageCalendar(
      { ...summary, generatedAt: "2024-03-01T00:01:00Z" },
      3,
    )
    expect(days.map((day) => day.date)).toEqual([
      "2024-02-28",
      "2024-02-29",
      "2024-03-01",
    ])
    expect(days.map((day) => day.turns)).toEqual([0, 0, 0])
    expect(totalTokens(latest)).toBe(120)
  })
  it("filters totals and same-named provider models together, preserving all-time history", () => {
    expect(usageView(summary, 30).totals).toEqual(latest)
    expect(
      usageView(summary, 90).models.map((model) => model.provider),
    ).toEqual(["other", "codex"])
    expect(usageView(summary, "all").totals.inputTokens).toBe(1300)
    expect(usageView(summary, 366, "2026-09-01").totals).toEqual(older)
    expect(usageView(summary, 30, "2026-09-30").totals).toEqual(emptyUsage)
  })
})

describe("usage dashboard", () => {
  it("shows auxiliary-only token activity without inventing recorded turns", () => {
    const totals = { ...emptyUsage, inputTokens: 41, outputTokens: 7 }
    const model = { ...totals, provider: "kimi-code", model: "title-model" }
    useProvidersStore.setState({
      usage: {
        loading: false,
        summary: {
          generatedAt: "2026-10-02T18:00:00Z",
          recentAccountIds: [],
          totals,
          days: [{ ...totals, date: "2026-10-02" }],
          models: [model],
          modelDays: [{ ...model, date: "2026-10-02" }],
          threads: [],
        },
      },
    })
    render(<UsageSection />)
    expect(screen.getByText("48 total tokens")).toBeTruthy()
    expect(screen.getByText("0 recorded turns")).toBeTruthy()
    expect(screen.queryByText(/No recorded usage/)).toBeNull()
    expect(screen.getByText(/1 active days/)).toBeTruthy()
    fireEvent.click(
      screen.getByRole("button", { name: "2026-10-02: 48 tokens, 0 turns" }),
    )
    expect(screen.queryByText(/No recorded usage/)).toBeNull()
    expect(
      within(screen.getByRole("region", { name: "Usage by model" })).getByText(
        "title-model",
      ),
    ).toBeTruthy()
  })
  it("changes periods, drills into heatmap days and clears the filter without changing all-time conversations", () => {
    render(<UsageSection />)
    const models = screen.getByRole("region", { name: "Usage by model" })
    expect(within(models).getByText("codex")).toBeTruthy()
    expect(within(models).queryByText("other")).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "90D" }))
    expect(within(models).getByText("other")).toBeTruthy()
    const activity = screen.getByRole("region", { name: "Activity heatmap" })
    const day = within(activity).getByRole("button", {
      name: "2026-09-01: 280 tokens, 1 turns",
    })
    fireEvent.click(day)
    expect(within(models).queryByText("codex")).toBeNull()
    expect(screen.getByRole("cell", { name: "Conversation" })).toBeTruthy()
    fireEvent.click(screen.getByRole("button", { name: "Clear day filter" }))
    expect(within(models).getByText("codex")).toBeTruthy()
    fireEvent.click(screen.getByRole("button", { name: "All time" }))
    expect(within(models).getByText("legacy")).toBeTruthy()
  })
  it("provides keyboard heatmap navigation and exact token labels", () => {
    render(<UsageSection />)
    const activity = screen.getByRole("region", { name: "Activity heatmap" })
    const today = within(activity).getByRole("button", {
      name: "2026-10-02: 120 tokens, 2 turns",
    })
    today.focus()
    fireEvent.keyDown(today, { key: "ArrowUp" })
    expect(document.activeElement?.getAttribute("aria-label")).toBe(
      "2026-10-01: 0 tokens, 0 turns",
    )
    expect(screen.getByText("60.0%")).toBeTruthy()
  })
  it("retains data on refresh error and disables repeated refresh while loading", () => {
    const refresh = vi.fn()
    useProvidersStore.setState({
      usage: { summary, loading: true, error: "Offline" },
      loadUsage: refresh,
    })
    render(<UsageSection />)
    expect(screen.getByRole("alert").textContent).toContain(
      "Showing the previous result",
    )
    const button = screen.getByRole("button", {
      name: "Retry usage",
    }) as HTMLButtonElement
    expect(button.disabled).toBe(true)
    fireEvent.click(button)
    expect(refresh).not.toHaveBeenCalled()
  })
  it("distinguishes unavailable data from a successfully loaded empty period", () => {
    useProvidersStore.setState({ usage: { loading: true } })
    const view = render(<UsageSection />)
    expect(screen.getByRole("status").textContent).toBe("Loading usage…")
    view.unmount()
    useProvidersStore.setState({
      usage: {
        summary: {
          ...summary,
          totals: emptyUsage,
          days: [],
          models: [],
          modelDays: [],
          threads: [],
        },
        loading: false,
      },
    })
    render(<UsageSection />)
    expect(screen.getByText(/No recorded usage in this period/)).toBeTruthy()
    expect(screen.queryByText("NaN")).toBeNull()
  })
})

describe("usage overview and breakdown", () => {
  it("compares model shares within the selected period without counting cached input twice", () => {
    useProvidersStore.setState({
      usage: {
        loading: false,
        summary: {
          ...summary,
          modelDays: [
            ...summary.modelDays,
            {
              ...emptyUsage,
              provider: "codex",
              model: "second",
              date: "2026-10-02",
              inputTokens: 30,
              outputTokens: 10,
              turns: 1,
            },
          ],
          days: [
            {
              ...latest,
              date: "2026-10-02",
              inputTokens: 130,
              outputTokens: 30,
              turns: 3,
            },
          ],
        },
      },
    })
    render(<UsageSection />)
    const models = screen.getByRole("region", { name: "Usage by model" })
    expect(within(models).getAllByRole("listitem")).toHaveLength(2)
    expect(within(models).getByText("75.0%")).toBeTruthy()
    expect(within(models).getByText("25.0%")).toBeTruthy()
    expect(within(models).getByText("120")).toBeTruthy()
    expect(within(models).getByText("40")).toBeTruthy()
    expect(screen.getByText("160 total tokens")).toBeTruthy()
  })
  it("shows exact daily totals including zero days, supports drill-down and labels the limited all-time chart window", () => {
    render(<UsageSection />)
    fireEvent.click(screen.getByText("Usage details"))
    fireEvent.click(screen.getByRole("button", { name: "Day" }))
    let daily = screen.getByRole("region", { name: "Usage by day" })
    expect(within(daily).getAllByRole("row")).toHaveLength(31)
    const today = within(daily).getByRole("button", { name: "2026-10-02" })
    expect(today.closest("tr")?.textContent).toBe("2026-10-0221002060120")
    fireEvent.click(today)
    expect(within(daily).getAllByRole("row")).toHaveLength(2)
    fireEvent.click(screen.getByRole("button", { name: "Clear day filter" }))
    expect(within(daily).getAllByRole("row")).toHaveLength(31)
    fireEvent.click(screen.getByRole("button", { name: "All time" }))
    daily = screen.getByRole("region", { name: "Usage by day" })
    expect(within(daily).getByText("Last 30 days · UTC")).toBeTruthy()
    fireEvent.click(screen.getByRole("button", { name: "Model" }))
    expect(
      screen.getByRole("region", { name: "Usage by model" }).textContent,
    ).toContain("legacy")
  })
})

it("keeps secondary metrics collapsed and preserves access to every model beyond the concise comparison", () => {
  const models = Array.from({ length: 7 }, (_, index) => ({
    ...latest,
    provider: "codex",
    model: `model-${index}`,
  }))
  useProvidersStore.setState({
    usage: { loading: false, summary: { ...summary, models } },
  })
  render(<UsageSection />)
  fireEvent.click(screen.getByRole("button", { name: "All time" }))
  const comparison = screen.getByRole("region", { name: "Usage by model" })
  expect(within(comparison).getAllByRole("listitem")).toHaveLength(5)
  expect(within(comparison).getByText("Top 5 of 7")).toBeTruthy()
  const disclosure = screen.getByText("Usage details").closest("details")
  expect(disclosure?.open).toBe(false)
  fireEvent.click(screen.getByText("Usage details"))
  expect(disclosure?.open).toBe(true)
  const details = screen.getByRole("region", { name: "Detailed model usage" })
  expect(within(details).getAllByRole("row")).toHaveLength(8)
  fireEvent.click(screen.getByText("Usage details"))
  expect(disclosure?.open).toBe(false)
})

it("keeps the annual trend to one tab stop while arrow, Home and End keys move focus without changing the filter", () => {
  render(<UsageSection />)
  fireEvent.click(screen.getByRole("button", { name: "Year" }))
  const trend = screen.getByRole("region", { name: "Daily usage" })
  const buttons = within(trend).getAllByRole("button") as HTMLButtonElement[]
  expect(buttons).toHaveLength(366)
  expect(buttons.filter((button) => button.tabIndex === 0)).toEqual([
    buttons[365],
  ])
  const first = buttons[0]
  const last = buttons[365]
  const previous = buttons[364]
  if (!first || !last || !previous) throw new Error("Expected a complete year")
  last.focus()
  fireEvent.keyDown(last, { key: "Home" })
  expect(document.activeElement).toBe(buttons[0])
  expect(screen.queryByRole("button", { name: "Clear day filter" })).toBeNull()
  fireEvent.keyDown(first, { key: "End" })
  expect(document.activeElement).toBe(last)
  fireEvent.keyDown(last, { key: "ArrowLeft" })
  expect(document.activeElement).toBe(buttons[364])
  fireEvent.click(previous)
  expect(screen.getByText("0 total tokens")).toBeTruthy()
  fireEvent.click(screen.getByRole("button", { name: "7D" }))
  const shorter = within(trend).getAllByRole("button") as HTMLButtonElement[]
  expect(shorter).toHaveLength(7)
  expect(shorter.filter((button) => button.tabIndex === 0)).toHaveLength(1)
})

it("aligns the calendar across month and year boundaries and leaves future days blank", () => {
  render(<UsageSection />)
  const activity = screen.getByRole("region", { name: "Activity heatmap" })
  const buttons = within(activity).getAllByRole("button") as HTMLButtonElement[]
  expect(buttons).toHaveLength(366)
  // The inclusive window begins Thursday, October 2, 2025.
  expect(buttons[0]?.style.gridRow).toBe("5")
  expect(buttons[0]?.style.gridColumn).toBe("1")
  const sunday = within(activity).getByRole("button", {
    name: "2025-10-05: 0 tokens, 0 turns",
  })
  expect(sunday.style.gridRow).toBe("1")
  expect(sunday.style.gridColumn).toBe("2")
  expect(buttons[365]?.style.gridRow).toBe("6")
  expect(buttons[365]?.style.gridColumn).toBe("53")
  expect(
    within(activity).queryByRole("button", { name: /2026-10-03/ }),
  ).toBeNull()
  expect(activity.querySelector(".usage-calendar-months")?.textContent).toBe(
    "OctNovDecJanFebMarAprMayJunJulAugSepOct",
  )
})

it("preserves one heatmap tab stop, supports boundary navigation and drills into the current day", () => {
  render(<UsageSection />)
  const activity = screen.getByRole("region", { name: "Activity heatmap" })
  const buttons = within(activity).getAllByRole("button") as HTMLButtonElement[]
  const first = buttons[0]
  const last = buttons[365]
  if (!first || !last) throw new Error("Expected calendar")
  fireEvent.focus(last)
  fireEvent.keyDown(last, { key: "Home" })
  expect(document.activeElement).toBe(first)
  expect(buttons.filter((button) => button.tabIndex === 0)).toEqual([first])
  fireEvent.keyDown(first, { key: "ArrowLeft" })
  expect(document.activeElement).toBe(first)
  fireEvent.keyDown(first, { key: "End" })
  expect(document.activeElement).toBe(last)
  fireEvent.keyDown(last, { key: "ArrowRight" })
  expect(document.activeElement).toBe(last)
  fireEvent.click(last)
  expect(last.getAttribute("aria-pressed")).toBe("true")
  expect(screen.getByText("120 total tokens")).toBeTruthy()
  expect(screen.getByText("2026-10-02 · Tokens")).toBeTruthy()
  fireEvent.click(last)
  expect(last.getAttribute("aria-pressed")).toBe("false")
  expect(screen.queryByRole("button", { name: "Clear day filter" })).toBeNull()
})

it("warns when unreadable local histories make totals incomplete and clears after a complete refresh", () => {
  useProvidersStore.setState({
    usage: { loading: false, summary: { ...summary, unavailableThreads: 2 } },
  })
  const view = render(<UsageSection />)
  expect(screen.getByRole("alert").textContent).toContain(
    "Usage is incomplete: 2 conversation histories could not be read",
  )
  expect(screen.getByText("120 total tokens")).toBeTruthy()
  view.unmount()
  useProvidersStore.setState({ usage: { loading: false, summary } })
  render(<UsageSection />)
  expect(screen.queryByRole("alert")).toBeNull()
})
