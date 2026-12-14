import { expect, test } from "@playwright/test"
import { createServer } from "vite"
import type { ApiReadSubscriptionResponse } from "../../src/protocol/application.ts"
import { emptyDashboard } from "../gui/usage-dashboard-fixture.ts"

test("account usage ring follows native accounts and external engines", async ({
  page,
}, testInfo) => {
  const server = await createServer({ server: { host: "127.0.0.1", port: 0 } })
  try {
    await server.listen()
    const address = server.httpServer?.address()
    if (!address || typeof address === "string")
      throw new Error("Missing renderer address")
    const reset = Date.UTC(2026, 11, 1, 12)
    const names = {
      work: "Work account",
      personal: "Personal account",
      sandbox: "Sandbox account",
    } as const
    await page.routeWebSocket("**/rpc", (socket) =>
      socket.onMessage((message) => {
        const input = JSON.parse(String(message)) as {
          id: number
          method: string
          params: {
            provider?: keyof typeof names
            engineId?: string
            sessionId?: string
            nativeOnly?: boolean
          }
        }
        let result: unknown = {}
        if (input.method === "model/preview") {
          result = {
            available: true,
            target: {
              provider: input.params.sessionId ? "personal" : "work",
              model: "sample",
            },
            efforts: [],
            speeds: [],
            inputModalities: ["text"],
            imageDetailModes: [],
            rejections: [],
          }
        }
        if (input.method === "subscription/read") {
          const account = input.params.provider
          if (!account || names[account] === undefined)
            throw new Error(`Expected an account ID, got ${account}`)
          result = {
            fetchedAt: Date.now(),
            subscription: {
              provider: account,
              displayName: names[account],
              availability: "available",
              ...(account === "work"
                ? {
                    plan: "pro",
                    usage: {
                      status: "available",
                      buckets: [
                        {
                          name: "Weekly",
                          window: "Weekly",
                          usedPercent: 7,
                          resetsAt: reset,
                        },
                        {
                          name: "Daily",
                          window: "Daily",
                          usedPercent: 5,
                          resetsAt: reset,
                        },
                      ],
                    },
                  }
                : {
                    management: "chatgpt",
                    usage: { status: "unavailable", reason: "not_supported" },
                  }),
            },
          } satisfies ApiReadSubscriptionResponse
        }
        if (input.method === "engine/usage") {
          const engineId = input.params.engineId
          if (engineId !== "antigravity")
            throw new Error(`Unexpected engineId: ${engineId}`)
          result = {
            fetchedAt: Date.now(),
            subscription: {
              provider: "antigravity",
              engineId: "antigravity",
              source: "engine",
              displayName: "Antigravity",
              availability: "available",
              usage: {
                status: "available",
                buckets: [
                  {
                    name: "Gemini Models · Weekly",
                    window: "Weekly",
                    group: "Gemini Models",
                    usedPercent: 5,
                    resetsAt: reset,
                  },
                  {
                    name: "Gemini Models · 5-hour",
                    window: "5-hour",
                    group: "Gemini Models",
                    usedPercent: 4,
                    resetsAt: reset,
                  },
                  {
                    name: "Claude and GPT models · Weekly",
                    window: "Weekly",
                    group: "Claude and GPT models",
                    usedPercent: 18,
                    resetsAt: reset,
                  },
                ],
              },
            },
          } satisfies ApiReadSubscriptionResponse
        }
        if (input.method === "usage/read") {
          expect(input.params.nativeOnly).toBe(true)
          result = {
            usage: {
              ...emptyDashboard,
              recentAccountIds: ["sandbox", "personal"],
            },
          }
        }
        if (input.method === "workbench/list") result = { sessions: [] }
        socket.send(JSON.stringify({ id: input.id, result }))
      }),
    )
    await page.goto(
      `http://127.0.0.1:${address.port}/test/smoke/renderer/sidebar-account-usage.html`,
    )
    const trigger = page.getByRole("button", { name: /Account usage/ })
    const settings = page.getByRole("button", { name: "Settings", exact: true })
    await expect(trigger).toHaveAttribute("data-state", "available")
    await expect(trigger).toHaveAttribute("data-remaining", "93")
    const usageBounds = await trigger.boundingBox()
    const settingsBounds = await settings.boundingBox()
    if (!usageBounds || !settingsBounds)
      throw new Error("Sidebar controls have no layout")
    expect(usageBounds.width).toBe(settingsBounds.width)
    expect(usageBounds.height).toBe(settingsBounds.height)
    expect(usageBounds.x + usageBounds.width).toBeLessThan(settingsBounds.x)
    expect(usageBounds.y).toBe(settingsBounds.y)

    await trigger.hover()
    await expect(page.getByRole("tooltip")).toHaveText("Weekly · 93% left")
    await page.screenshot({
      path: testInfo.outputPath("sidebar-account-usage-tooltip.png"),
    })

    await trigger.click()
    const work = page.getByRole("dialog", { name: "Work account" })
    await expect(work.getByText("Pro plan")).toBeVisible()
    await expect(work).toBeInViewport({ ratio: 1 })
    await expect(work.getByText("93% remaining")).toBeVisible()
    await expect(work.getByText("95% remaining")).toBeVisible()
    await expect(
      work.getByRole("progressbar", { name: "Weekly: 93% remaining" }),
    ).toHaveJSProperty("value", 93)
    await expect(work.locator("time").first()).toHaveAttribute(
      "datetime",
      new Date(reset).toISOString(),
    )
    await page.screenshot({
      path: testInfo.outputPath("sidebar-account-usage-popover.png"),
    })

    await work.getByRole("button", { name: "Accounts & engines" }).click()
    const choices = work.getByRole("list", { name: "Provider accounts" })
    await expect(choices.getByRole("listitem")).toHaveText([
      /Work account/,
      "Sandbox account",
      "Personal account",
      /Antigravity/,
    ])
    await choices.getByRole("button", { name: "Personal account" }).click()
    const personal = page.getByRole("dialog", { name: "Personal account" })
    await expect(
      personal.getByRole("link", { name: /Manage usage/ }),
    ).toHaveAttribute("href", "https://chatgpt.com/settings/usage")
    await page.keyboard.press("Escape")
    await expect(personal).toBeHidden()

    await trigger.click()
    await expect(work.getByText("93% remaining")).toBeVisible()
    await page.keyboard.press("Escape")
    await expect(work).toBeHidden()

    // Switch to an active Antigravity engine session: ring tracks the Gemini model pool (95% left).
    await page.getByRole("button", { name: "Open Antigravity session" }).click()
    await expect(trigger).toHaveAttribute("data-remaining", "95")
    await trigger.hover()
    await expect(page.getByRole("tooltip")).toHaveText("Weekly · 95% left")
    await trigger.click()
    const agyDialog = page.getByRole("dialog", { name: "Antigravity" })
    await expect(agyDialog.getByText("Active engine")).toBeVisible()
    await expect(agyDialog.getByText("Gemini Models")).toBeVisible()
    await expect(agyDialog.getByText("Claude and GPT models")).toBeVisible()
    await expect(agyDialog.getByText("82% remaining")).toBeVisible()
    await page.screenshot({
      path: testInfo.outputPath("sidebar-account-usage-agy.png"),
    })
    await page.keyboard.press("Escape")
    await expect(agyDialog).toBeHidden()

    // Switch to the second native session (ChatGPT connection, no percentage buckets).
    await page.getByRole("button", { name: "Open second session" }).click()
    await expect(trigger).toHaveAttribute("data-state", "unavailable")
    await trigger.click()
    await expect(personal.getByText("Next message")).toBeVisible()
    await expect(
      personal.getByRole("link", { name: /Manage usage/ }),
    ).toBeVisible()
    await page.keyboard.press("Escape")
    await expect(personal).toBeHidden()

    await page.setViewportSize({ width: 390, height: 600 })
    const showSidebar = page.getByRole("button", { name: "Show sidebar" })
    await showSidebar.click()
    await trigger.click()
    await expect(personal).toBeInViewport({ ratio: 1 })
    await page.keyboard.press("Escape")
    await expect(personal).toBeHidden()
    await expect(settings).toBeVisible()
    await page.keyboard.press("Escape")
    await expect(showSidebar).toBeFocused()
    await page.keyboard.press("Control+,")
    const general = page.getByRole("region", { name: "General settings" })
    await expect(general).toBeVisible()
    await trigger.click()
    await expect(personal).toBeInViewport({ ratio: 1 })
    await page.keyboard.press("Escape")
    await expect(personal).toBeHidden()
    await expect(general).toBeVisible()
  } finally {
    await server.close()
  }
})
