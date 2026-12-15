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
        } else if (method === "clientState/read") {
          result = { entries: {} }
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
    const navigation = await page
      .getByRole("navigation", { name: "Settings sections" })
      .boundingBox()
    const content = await page.getByRole("main").boundingBox()
    if (!navigation || !content) throw new Error("Missing settings layout")
    if (width > 900)
      expect(navigation.x + navigation.width).toBeLessThanOrEqual(content.x)
    else expect(navigation.y + navigation.height).toBeLessThanOrEqual(content.y)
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
    const partial = page
      .getByRole("group", { name: "Calendar days" })
      .getByRole("button", { name: /^Oct 3, 2026 .*≥ \$2.00/ })
    await expect(partial).toHaveCSS(
      "background-image",
      /repeating-linear-gradient/,
    )
    await expect(
      daily.getByText("Hatching indicates incomplete pricing."),
    ).toBeVisible()
    for (const empty of [
      hours.getByRole("button", { name: /^00:00 · 0 messages/ }),
      daily.getByRole("button", { name: /^Oct 1, 2026 · 0 tokens/ }),
    ]) {
      await expect(empty.locator("span")).toHaveCSS("height", "0px")
      await empty.focus()
      await expect(empty).toBeFocused()
      expect((await empty.boundingBox())?.height).toBeGreaterThan(0)
    }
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
    const dateName = /^Jun 15, 2026/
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

test("Chinese dark mode keeps missing prices visible, preserves empty-period controls and labels remaining quota", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  const asOf = new Date(2026, 9, 3, 14)
  await page.clock.setFixedTime(asOf)
  await page.routeWebSocket("**/rpc", (socket) =>
    socket.onMessage((message) => {
      const { id, method, params } = JSON.parse(String(message)) as {
        id: number
        method: string
        params: { range?: number }
      }
      let result: unknown = {}
      if (method === "config/read") {
        result = {
          configuration: {
            preferences: { language: "zh-CN", appearance: "dark" },
          },
          effective: {},
          origins: {},
          layers: [],
        }
      } else if (method === "usage/read") {
        result = {
          usage:
            params.range === 7
              ? { ...emptyDashboard, sources: dashboardFixture.sources }
              : dashboardFixture,
        }
      } else if (method === "provider/configuration/read") {
        result = {
          providers: [{ id: "work", configuration: { enabled: true } }],
        }
      } else if (method === "clientState/read") {
        result = { entries: {} }
      } else if (method === "engine/list") {
        result = { engines: [] }
      } else if (method === "subscription/read") {
        result = {
          fetchedAt: asOf.getTime(),
          subscription: {
            provider: "work",
            displayName: "工作账号",
            availability: "available",
            plan: "pro",
            usage: {
              status: "available",
              buckets: [
                {
                  name: "每周额度",
                  usedPercent: 80,
                  resetsAt: new Date(2026, 9, 3, 23, 59).getTime(),
                },
                { name: "每日额度", usedPercent: 20 },
              ],
            },
          },
        }
      } else if (method !== "initialize" && method !== "initialized")
        throw new Error(`Unexpected ${method}`)
      socket.send(JSON.stringify({ id, result }))
    }),
  )
  await page.goto(url)
  await expect(page.locator("html")).toHaveClass(/dark/)
  await page.getByRole("button", { name: "费用", exact: true }).click()
  const calendar = page.getByRole("region", { name: "活动热力图" })
  await expect(
    calendar.getByRole("button", { name: /^2026年10月3日 .*≥ / }),
  ).toHaveCSS("background-image", /repeating-linear-gradient/)
  await expect(calendar.getByText("斜纹表示计价不完整。")).toBeVisible()
  await page.screenshot({ path: testInfo.outputPath("usage-cost-zh.png") })
  await calendar.scrollIntoViewIfNeeded()
  const month = calendar.getByText("10月", { exact: true }).last()
  const lineHeight = await month.evaluate((node) =>
    Number.parseFloat(getComputedStyle(node).lineHeight),
  )
  expect((await month.boundingBox())?.height).toBeLessThanOrEqual(
    Math.ceil(lineHeight),
  )
  await page.screenshot({ path: testInfo.outputPath("usage-heat-zh.png") })
  await page.getByRole("button", { name: "过去 7 天" }).click()
  await expect(page.getByText("当前范围内暂无使用记录。")).toBeVisible()
  await expect(calendar).toHaveCount(0)
  await page.screenshot({ path: testInfo.outputPath("usage-empty-zh.png") })
  await page.getByRole("button", { name: "查看数据来源" }).click()
  const dialog = page.getByRole("dialog", { name: "用量来源" })
  await expect(dialog).toBeInViewport()
  await page.keyboard.press("Escape")
  await expect(dialog).toBeHidden()
  await page.getByRole("button", { name: "订阅", exact: true }).click()
  await expect(
    page.getByRole("progressbar", { name: "每周额度：剩余 20%" }),
  ).toHaveJSProperty("value", 20)
  await expect(page.getByText("今天 23:59 重置")).toBeVisible()
  await page.screenshot({ path: testInfo.outputPath("quota-zh.png") })
})
