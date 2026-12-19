// @vitest-environment happy-dom
import { act, cleanup, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { ProviderUsage } from "../../src/gui/components/provider-usage.tsx"
import { dashboardFixture, native } from "./usage-dashboard-fixture.ts"

const { request } = vi.hoisted(() => ({
  request:
    vi.fn<
      (method: string, params: Record<string, unknown>) => Promise<unknown>
    >(),
}))
vi.mock("../../src/gui/lib/rpc-client.ts", () => ({
  getAppRpcClient: () => ({ request }),
}))
const summary = {
  ...dashboardFixture,
  modelsBySource: [
    {
      ...native,
      provider: "account-a",
      model: "shared-model",
      inputTokens: 17,
      outputTokens: 3,
      cacheReadInputTokens: 0,
      cacheWriteInputTokens: 0,
      pricedTokens: 20,
    },
    {
      ...native,
      provider: "account-b",
      model: "other-model",
      inputTokens: 990,
      outputTokens: 10,
      pricedTokens: 1000,
    },
  ],
}
beforeEach(() => {
  request.mockReset().mockImplementation(async (method, params) =>
    method === "usage/read"
      ? { usage: summary }
      : {
          subscription: {
            provider: params.provider,
            displayName: "Selected account",
            availability: "available",
            usage: { status: "unavailable", reason: "not_supported" },
          },
          fetchedAt: 1,
        },
  )
})
afterEach(cleanup)

it("does not apply a previous account's late subscription response after navigation", async () => {
  let finish: ((value: unknown) => void) | undefined
  request.mockResolvedValueOnce({ usage: summary }).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve
      }),
  )
  const view = render(
    <ProviderUsage
      key="a"
      apiBase="/api"
      accountId="account-a"
      name="Work"
      chatGPT={false}
    />,
  )
  view.rerender(
    <ProviderUsage
      key="b"
      apiBase="/api"
      accountId="account-b"
      name="Personal"
      chatGPT={false}
    />,
  )
  await screen.findByText(
    "This provider does not currently expose subscription limits here.",
  )
  await act(async () =>
    finish?.({
      subscription: {
        provider: "account-a",
        displayName: "Wrong account",
        availability: "available",
        usage: {
          status: "available",
          buckets: [{ name: "Other account limits", usedPercent: 99 }],
        },
      },
      fetchedAt: 1,
    }),
  )
  expect(screen.queryByText("Other account limits")).toBeNull()
  expect(screen.getByText(/1K tokens/)).toBeDefined()
})
