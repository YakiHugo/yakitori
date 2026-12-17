import { expect, test } from "@playwright/test"
import { createServer, type ViteDevServer } from "vite"

let server: ViteDevServer
let url: string
test.beforeAll(async () => {
  // Only serves renderer assets. Every application RPC is intercepted below;
  // no Yakitori sidecar, OAuth runtime, credentials or live model is involved.
  server = await createServer({ server: { host: "127.0.0.1", port: 0 } })
  await server.listen()
  const address = server.httpServer?.address()
  if (!address || typeof address === "string")
    throw new Error("Missing test server address")
  url = `http://127.0.0.1:${address.port}/test/smoke/renderer/chatgpt-settings.html`
})
test.afterAll(async () => {
  await server?.close()
})

test("subscription setup connects locally and returns to the desktop window", async ({
  page,
}) => {
  const calls: { method: string; params: Record<string, unknown> }[] = []
  let connected = false
  await page.addInitScript(() => {
    Object.defineProperty(window, "yakitoriDesktop", {
      value: {
        focusWindow: async () => {
          document.documentElement.dataset.focusReturns = String(
            Number(document.documentElement.dataset.focusReturns ?? 0) + 1,
          )
        },
      },
    })
  })
  await page.routeWebSocket("**/rpc", (route) => {
    route.onMessage((message) => {
      const input = JSON.parse(String(message)) as {
        id: number
        method: string
        params: Record<string, unknown>
      }
      calls.push(input)
      if (input.method === "provider/subscription/login") connected = true
      const subscriptions = [
        {
          id: "codex",
          name: "Codex CLI",
          available: connected,
          ...(connected ? { login: { state: "succeeded" } } : {}),
        },
      ]
      const result =
        input.method === "provider/subscription/login"
          ? subscriptions
          : input.method === "provider/configuration/read"
            ? { providers: [], presets: [], subscriptions }
            : input.method === "chatgpt/read"
              ? { accounts: [], welcomeRequired: false }
              : input.method === "provider/list"
                ? { accounts: [], providers: [] }
                : {}
      route.send(JSON.stringify({ id: input.id, result }))
    })
  })
  await page.goto(url)
  await page.getByRole("button", { name: "Add account", exact: true }).click()
  await page.getByRole("button", { name: "Codex CLI", exact: true }).click()
  await expect(
    page.getByText(
      "Account connected. Its models are available in the conversation model picker.",
    ),
  ).toBeVisible()
  expect(
    calls
      .filter((call) => call.method === "provider/subscription/login")
      .map((call) => call.params),
  ).toEqual([{ id: "codex" }])
  await expect(page.locator("html")).toHaveAttribute("data-focus-returns", "1")
})
