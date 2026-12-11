import { expect, test } from "@playwright/test"
import { createServer, type ViteDevServer } from "vite"
import {
  dashboardFixture,
  emptyDashboard,
  external,
} from "../gui/usage-dashboard-fixture.ts"

let server: ViteDevServer
let url: string
test.beforeAll(async () => {
  server = await createServer({ server: { host: "127.0.0.1", port: 0 } })
  await server.listen()
  const address = server.httpServer?.address()
  if (!address || typeof address === "string")
    throw new Error("Missing renderer address")
  url = `http://127.0.0.1:${address.port}/test/smoke/renderer/usage-dashboard.html`
})
test.afterAll(async () => {
  await server?.close()
})

for (const [width, height] of [
  [1500, 1000],
  [390, 844],
] as const) {
  test(`usage dashboard fits ${width}px and keeps the calendar, controls and detailed tables usable`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height })
    let disabled: string[] = ["opencode", "acp:retired"]
    const reads: { refresh?: boolean }[] = []
    const olderDay = { ...external, date: "2026-06-15", messages: 0 }
    await page.routeWebSocket("**/rpc", (socket) =>
      socket.onMessage((message) => {
        const { id, method, params } = JSON.parse(String(message)) as {
          id: number
          method: string
          params: {
            refresh?: boolean
            date?: string
            value: string[]
            keyPath: string[]
            expectedVersion?: string
          }
        }
        let result: unknown
        if (method === "usage/read") {
          reads.push(params)
          result = {
            usage: {
              ...(params.date === olderDay.date
                ? {
                    ...emptyDashboard,
                    totalsBySource: [olderDay],
                    hourlyBySource: [{ ...olderDay, hour: 19 }],
                    costWindowsBySource: dashboardFixture.costWindowsBySource,
                  }
                : dashboardFixture),
              dailyBySource: [...dashboardFixture.dailyBySource, olderDay],
              sources: dashboardFixture.sources.map((s) => ({
                ...s,
                enabled: !disabled.includes(s.id),
              })),
            },
          }
        } else if (method === "config/read" || method === "config/write") {
          if (method === "config/write") {
            expect(params.keyPath).toEqual(["usage", "disabled_sources"])
            expect(params.expectedVersion).toBe("version")
            disabled = params.value
          }
          result = {
            configuration: { usage: { disabledSources: disabled } },
            origins: {},
            effective: {},
            layers: [{ source: "user", path: "/config", version: "version" }],
          }
        } else if (method === "initialize" || method === "initialized")
          result = {}
        else throw new Error(`Unexpected ${method}`)
        socket.send(JSON.stringify({ id, result }))
      }),
    )
    await page.goto(url)
    const daily = page.getByRole("region", { name: "Daily activity & cost" })
    const hours = page.getByRole("region", { name: "When you work" })
    await expect(hours).toBeVisible()
    const dayBox = await daily.boundingBox()
    const hourBox = await hours.boundingBox()
    if (!dayBox || !hourBox) throw new Error("Charts not laid out")
    if (width > 900) expect(hourBox.y).toBe(dayBox.y)
    else expect(hourBox.y).toBeGreaterThanOrEqual(dayBox.y + dayBox.height)
    await expect(
      page.getByRole("group", { name: "Calendar days" }).getByRole("button"),
    ).toHaveCount(366)
    const fits = () =>
      page.evaluate(() => {
        const main = document.querySelector("main")
        return (
          document.documentElement.scrollWidth <= window.innerWidth &&
          !!main &&
          main.scrollWidth <= main.clientWidth
        )
      })
    expect(await fits()).toBe(true)
    await page.screenshot({ path: testInfo.outputPath(`usage-${width}.png`) })
    await page.getByRole("button", { name: "Cost", exact: true }).click()
    await page
      .getByRole("region", { name: "By project" })
      .getByRole("button", { name: /Catalog/ })
      .click()
    const projects = page.getByRole("table", { name: "Projects" })
    const project = projects.getByRole("row", { name: /Catalog/ })
    await expect(project).toHaveAttribute("aria-current", "true")
    const header = project.getByRole("rowheader")
    await expect(header).toBeFocused()
    await expect(header).toBeInViewport()
    await page.getByRole("button", { name: "Models", exact: true }).click()
    await expect(page.getByRole("table", { name: "Models" })).toBeVisible()
    expect(await fits()).toBe(true)
    const dateName = new RegExp(`^${olderDay.date}`)
    await page
      .getByRole("group", { name: "Calendar days" })
      .getByRole("button", { name: dateName })
      .click()
    await expect(daily.getByText("366 days", { exact: true })).toBeVisible()
    const selectedBar = daily.getByRole("button", {
      name: dateName,
      pressed: true,
    })
    await expect(selectedBar).toBeVisible()
    expect(
      await selectedBar.evaluate((bar) => {
        const viewport = bar
          .closest(".usage-bars-scroll")
          ?.getBoundingClientRect()
        const target = bar.getBoundingClientRect()
        return (
          viewport &&
          target.left >= viewport.left &&
          target.right <= viewport.right
        )
      }),
    ).toBe(true)
    await expect(hours.getByText("Turns", { exact: true })).toBeVisible()
    await expect(hours.getByText("Peak 4")).toBeVisible()
    const evening = hours.getByRole("button", {
      name: /19:00 · 0 messages · 4 turns/,
    })
    const fill = await evening.evaluate(
      (bar) =>
        (bar.firstElementChild?.getBoundingClientRect().height ?? 0) /
        bar.getBoundingClientRect().height,
    )
    expect(fill).toBeCloseTo(1, 2)
    await page.getByRole("button", { name: "Last 30 days" }).click()
    await expect(hours.getByText("Messages", { exact: true })).toBeVisible()
    await page.getByRole("button", { name: "Sources", exact: true }).click()
    const panel = page.getByRole("dialog", { name: "Usage sources" })
    await expect(panel).toBeInViewport({ ratio: 1 })
    await panel.getByRole("switch", { name: "Include Codex" }).uncheck()
    await expect(
      panel.getByRole("switch", { name: "Include Codex" }),
    ).not.toBeChecked()
    expect(disabled).toEqual(["opencode", "acp:retired", "codex"])
    await panel.getByRole("button", { name: "Rescan sources" }).click()
    await expect.poll(() => reads.at(-1)?.refresh).toBe(true)
    await page.keyboard.press("Escape")
    await expect(panel).toBeHidden()
    await expect(page.getByText(/2 sessions · 3 messages/)).toBeVisible()
    await page.reload()
    await expect(
      page
        .getByRole("group", { name: "Agent filter" })
        .getByRole("button", { name: "Codex" }),
    ).toHaveCount(0)
    await expect(page.getByText(/2 sessions · 3 messages/)).toBeVisible()
  })
}
