import { expect, test } from "@playwright/test"
import { createServer } from "vite"
import { reviewEngine } from "../gui/goal-fixtures.ts"

const objective =
  "Complete the GUI diagnosis and repair the GoalBar layout so the final activity and Follow up text remain readable, the full objective can be read, and the composer stays close to the goal controls."

test("a completed goal keeps its independent review and earlier feedback accessible", async ({
  page,
}, testInfo) => {
  const server = await createServer({
    server: { host: "127.0.0.1", port: 0, strictPort: false },
  })
  try {
    await server.listen()
    const origin = server.resolvedUrls?.local[0]
    if (!origin) throw new Error("Missing renderer preview URL.")
    await page.goto(`${origin}?mock=transcript&sample=activity`)
    await page.getByText("Worked for 46s").waitFor()
    await page.evaluate(async (engine) => {
      const path = "/src/gui/store/renderer-stores.ts"
      const { useSessionStore } = (await import(
        path
      )) as typeof import("../../src/gui/store/renderer-stores.ts")
      const enginePath = "/src/gui/store/engine-store.ts"
      const { useEngineStore } = (await import(
        enginePath
      )) as typeof import("../../src/gui/store/engine-store.ts")
      useEngineStore.setState({ engines: [engine] })
      const session = useSessionStore.getState().selectedSession
      if (!session) throw new Error("Mock session is missing.")
      useSessionStore.setState({
        selectedSession: {
          ...session,
          goal: {
            id: "reviewed-goal",
            threadId: session.id,
            objective:
              "Keep the final answer readable above the goal controls on narrow screens.",
            status: "active",
            reviewing: true,
            reviewer: {
              kind: "acp",
              engineId: engine.id,
              model: { configId: "model-id", value: "deep", explicit: true },
              effort: { configId: "budget", value: "large", explicit: true },
            },
            reviews: [
              {
                createdAt: new Date(Date.now() - 180_000).toISOString(),
                model: "Inspector",
                tokensUsed: 740,
                verdict: "continue",
                reason: "Check the narrow layout before marking this complete.",
                response: "Verified the desktop layout.",
              },
            ],
            tokensUsed: 4800,
            timeUsedSeconds: 112,
            createdAt: session.createdAt,
            updatedAt: new Date().toISOString(),
          },
        },
      })
    }, reviewEngine)
    await expect(page.getByText("Reviewing goal…")).toBeVisible()
    await page.evaluate(async () => {
      const path = "/src/gui/store/renderer-stores.ts"
      const { useSessionStore } = (await import(
        path
      )) as typeof import("../../src/gui/store/renderer-stores.ts")
      const session = useSessionStore.getState().selectedSession
      if (!session?.goal) throw new Error("Mock goal is missing.")
      const goal = session.goal
      useSessionStore.setState({
        selectedSession: {
          ...session,
          goal: {
            ...goal,
            status: "complete",
            reviewing: false,
            reviews: [
              ...(goal.reviews ?? []),
              {
                createdAt: new Date().toISOString(),
                model: "Inspector",
                tokensUsed: 580,
                verdict: "complete",
                reason:
                  "Both layouts keep the final answer above the composer.",
                response: "Verified at 800 and 1280 pixels.",
                inspections: [
                  "read src/gui/styles/conversation.css",
                  "search conversation-transcript-viewport",
                  "diff src/gui/app.tsx",
                ],
              },
            ],
          },
        },
      })
    })
    const openReviews = page.getByRole("button", { name: /View reviews/ })
    await openReviews.click()
    const editor = page.getByRole("region", { name: "Goal details" })
    await expect(
      editor.getByText(/External agent · Deep · Thorough/),
    ).toBeVisible()
    await expect(page.getByRole("textbox", { name: "Goal" })).toHaveCount(0)
    await expect(editor.getByText("1,320 tokens")).toBeVisible()
    await expect(editor.getByText(/Both layouts keep/)).toBeVisible()
    const inspections = editor.getByText(/read src\/gui\/styles/)
    await expect(inspections).toBeHidden()
    await editor.getByText("Evidence reviewed (3)").click()
    await expect(inspections).toBeVisible()
    await expect(inspections).toContainText(
      "search conversation-transcript-viewport",
    )
    await expect(inspections).toContainText("diff src/gui/app.tsx")
    await editor.getByText("Submitted for review").first().click()
    await expect(editor.getByText(/Verified at 800/)).toBeVisible()
    await editor.getByText(/More work needed/).click()
    await expect(editor.getByText(/Check the narrow layout/)).toBeVisible()
    await expect(editor.getByText(/Evidence reviewed/)).toHaveCount(1)
    const workspace = page.getByRole("complementary", { name: "Workspace" })
    for (const width of [1280, 848, 847, 800, 390]) {
      await page.setViewportSize({ width, height: 800 })
      await expect(
        page.getByRole("tab", { name: "Goal", selected: true }),
      ).toBeVisible()
      await expect(workspace).toHaveCSS(
        "position",
        width >= 848 ? "relative" : "absolute",
      )
      await expect(
        editor.getByRole("button", { name: "Edit goal" }),
      ).toBeInViewport({ ratio: 1 })
      expect(
        await editor.evaluate((node) => node.scrollWidth <= node.clientWidth),
      ).toBe(true)
      await page.screenshot({
        path: testInfo.outputPath(`review-${width}.png`),
        animations: "disabled",
      })
    }
    await editor.getByRole("button", { name: "Edit goal" }).click()
    const form = page.getByRole("form", { name: "Goal editor" })
    await expect(form.getByText(/will receive the goal/)).toBeVisible()
    await expect(
      form.getByRole("combobox", { name: "Review engine" }),
    ).toBeVisible()
    await expect(
      form.getByRole("button", { name: "Start new goal" }),
    ).toBeInViewport({ ratio: 1 })
    await page.getByRole("button", { name: "Close Goal", exact: true }).click()
    await expect(
      page.locator(".conversation-transcript-viewport"),
    ).toBeVisible()
    await expect(openReviews).toBeFocused()
    await openReviews.click()
    await expect(editor).toBeVisible()
    await page.keyboard.press("Escape")
    await expect(openReviews).toBeFocused()
  } finally {
    await server.close()
  }
})

test("goal dock keeps output separate and long objectives readable", async ({
  page,
}, testInfo) => {
  // This renderer contract needs no server, provider, or persisted session.
  const server = await createServer({
    server: { host: "127.0.0.1", port: 0, strictPort: false },
  })
  try {
    await server.listen()
    const origin = server.resolvedUrls?.local[0]
    if (origin === undefined) throw new Error("Missing renderer preview URL.")
    await page.goto(`${origin}?mock=transcript&sample=activity`)
    await page.getByText("Worked for 46s").waitFor()
    await page.evaluate(async (text) => {
      const modulePath = "/src/gui/store/renderer-stores.ts"
      const { useSessionStore } = (await import(
        modulePath
      )) as typeof import("../../src/gui/store/renderer-stores.ts")
      const state = useSessionStore.getState()
      const session = state.selectedSession
      if (session === undefined) throw new Error("Mock session is missing.")
      useSessionStore.setState({
        execution: {
          ...state.execution,
          entries: state.execution.entries.map((entry) =>
            entry.kind === "assistant" && entry.itemId === "item_final_1"
              ? {
                  ...entry,
                  text: [
                    ...Array.from(
                      { length: 16 },
                      (_, index) =>
                        `Layout check ${index + 1}: Keep the activity history in its original reading order. Long output must scroll behind the input dock while the goal controls and composer remain readable.`,
                    ),
                    "Follow up: Read the final output above the goal controls, then scroll back through the activity history.",
                  ].join("\n\n"),
                }
              : entry,
          ),
        },
        selectedSession: {
          ...session,
          goal: {
            id: "goal_mock_layout",
            threadId: session.id,
            objective: text,
            status: "active",
            tokensUsed: 125_000,
            timeUsedSeconds: 9720,
            createdAt: session.createdAt,
            updatedAt: session.updatedAt,
          },
        },
      })
    }, objective)

    const goal = page.getByRole("region", { name: "Session goal" })
    await expect(goal).toContainText(objective)
    await expect(goal).toContainText("2h 42m")
    await goal.getByRole("button", { name: /Pursuing goal/ }).click()
    const details = page.getByRole("region", { name: "Goal details" })
    await expect(details.getByText(objective)).toBeVisible()
    await expect(details.getByText(objective)).toHaveCSS(
      "white-space",
      "pre-wrap",
    )
    await goal.getByRole("button", { name: "Edit goal" }).click()
    await expect(page.getByRole("tab", { name: "Goal" })).toHaveCount(1)
    await expect(page.getByRole("textbox", { name: "Goal" })).toBeFocused()
    await page.keyboard.press("Escape")
    for (const width of [1280, 800]) {
      await page.setViewportSize({ width, height: 800 })
      for (const dark of [false, true]) {
        await page.evaluate((value) => {
          document.documentElement.classList.toggle("dark", value)
          const viewport = document.querySelector(
            ".conversation-transcript-viewport",
          )
          if (viewport) viewport.scrollTop = viewport.scrollHeight
        }, dark)
        await expect
          .poll(() =>
            page.evaluate(() => {
              const content = document.querySelector(".conversation-content")
              const dock = document.querySelector(".conversation-dock")
              const goal = document.querySelector(".conversation-goal")
              const objective = goal?.querySelector(".goal-strip-objective")
              const strip = goal?.querySelector(".goal-strip")
              const form = document.querySelector(".composer-card")
              const main = document.querySelector("main")
              const viewport = document.querySelector(
                ".conversation-transcript-viewport",
              )
              const followup = Array.from(
                content?.querySelectorAll("p") ?? [],
              ).find((node) => node.textContent?.startsWith("Follow up:"))
              if (
                !content ||
                !dock ||
                !goal ||
                !objective ||
                !strip ||
                !form ||
                !main ||
                !viewport ||
                !followup
              )
                throw new Error("Missing conversation layout.")
              const last = content.lastElementChild
              if (!last) throw new Error("Missing final transcript block.")
              return {
                overflowing: viewport.scrollHeight > viewport.clientHeight,
                outputAboveDock:
                  last.getBoundingClientRect().bottom <=
                  dock.getBoundingClientRect().top,
                finalOutputVisible:
                  followup.getBoundingClientRect().top >=
                    viewport.getBoundingClientRect().top &&
                  followup.getBoundingClientRect().bottom <=
                    dock.getBoundingClientRect().top,
                clippedToOneLine:
                  objective.scrollWidth > objective.clientWidth &&
                  objective.scrollHeight <= objective.clientHeight,
                stripInset:
                  strip.getBoundingClientRect().width <
                  form.getBoundingClientRect().width,
                composerGap: Math.round(
                  form.getBoundingClientRect().top -
                    strip.getBoundingClientRect().bottom,
                ),
              }
            }),
          )
          .toEqual({
            overflowing: true,
            outputAboveDock: true,
            finalOutputVisible: true,
            clippedToOneLine: true,
            stripInset: true,
            composerGap: 0,
          })
        await expect(page.locator(".conversation-jump")).toHaveAttribute(
          "data-visible",
          "false",
        )
        await page.screenshot({
          path: testInfo.outputPath(
            `goal-${width}-${dark ? "dark" : "light"}.png`,
          ),
        })
        await page.locator(".conversation-transcript-viewport").hover()
        await page.mouse.wheel(0, -120)
        await expect
          .poll(() =>
            page
              .locator(".conversation-transcript-viewport")
              .evaluate(
                (node) =>
                  node.scrollHeight - node.clientHeight - node.scrollTop,
              ),
          )
          .toBeGreaterThan(24)
        await page.evaluate(() => {
          const viewport = document.querySelector(
            ".conversation-transcript-viewport",
          )
          const goal = document.querySelector(".conversation-goal")
          const followup = Array.from(
            document.querySelectorAll(".conversation-content p"),
          ).find((node) => node.textContent?.startsWith("Follow up:"))
          if (!viewport || !goal || !followup)
            throw new Error("Missing scroll-away layout.")
          viewport.scrollTop -=
            goal.getBoundingClientRect().top +
            12 -
            followup.getBoundingClientRect().top
        })
        await expect
          .poll(() =>
            page.evaluate(() => {
              const dock = document.querySelector(".conversation-dock")
              const goal = document.querySelector(".conversation-goal")
              const main = document.querySelector("main")
              const followup = Array.from(
                document.querySelectorAll(".conversation-content p"),
              ).find((node) => node.textContent?.startsWith("Follow up:"))
              if (!dock || !goal || !main || !followup)
                throw new Error("Missing scroll-away layout.")
              const goalBounds = goal.getBoundingClientRect()
              const outputBounds = followup.getBoundingClientRect()
              return {
                historyBehindGoal:
                  outputBounds.bottom > goalBounds.top &&
                  outputBounds.top < goalBounds.bottom,
                opaqueDock:
                  getComputedStyle(dock).backgroundColor ===
                  getComputedStyle(main).backgroundColor,
                dockAboveHistory: dock.contains(
                  document.elementFromPoint(
                    goalBounds.left + goalBounds.width / 2,
                    outputBounds.top + 1,
                  ),
                ),
              }
            }),
          )
          .toEqual({
            historyBehindGoal: true,
            opaqueDock: true,
            dockAboveHistory: true,
          })
        await page.screenshot({
          path: testInfo.outputPath(
            `goal-${width}-${dark ? "dark" : "light"}-scrolled.png`,
          ),
        })
      }
    }
  } finally {
    await server.close()
  }
})
