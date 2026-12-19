// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { SettingsPage } from "../../src/gui/components/settings-page.tsx"
import { createInitialSessionState } from "../../src/gui/store/session-state.ts"
import type { ConfigurationSnapshot } from "../../src/protocol/configuration.ts"
import { setTestRendererState } from "../support/renderer-state-fixture.ts"

const { request } = vi.hoisted(() => ({
  request:
    vi.fn<
      (method: string, params: Record<string, unknown>) => Promise<unknown>
    >(),
}))
vi.mock("../../src/gui/lib/rpc-client.ts", () => ({
  getAppRpcClient: () => ({ request }),
}))

function snapshot(enabled = false, version = "first"): ConfigurationSnapshot {
  return {
    configuration: { agents: { exposeModelOverrides: enabled } },
    effective: { agents: { expose_model_overrides: enabled } },
    origins: {},
    layers: [{ source: "user", path: "/home/config.toml", version }],
  }
}
beforeEach(() => {
  vi.useFakeTimers()
  setTestRendererState({
    ...createInitialSessionState(),
    settingsSection: "general",
    accounts: [],
  })
  request
    .mockReset()
    .mockImplementation(async (method, params) =>
      method === "config/write"
        ? snapshot(params.value === true, "second")
        : snapshot(),
    )
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

async function openSettings() {
  render(<SettingsPage />)
  fireEvent.click(screen.getByRole("button", { name: "Runtime" }))
  await act(async () => {})
  return screen.getByRole("switch", { name: "Subagent model selection" })
}

const connected = {
  availability: "available",
  credentialKind: "oauth",
  cliSubscription: "grok",
  models: [],
} as const

it("requires a choice among connected Grok accounts and never switches automatically on disconnect", async () => {
  const personal = { ...connected, name: "personal", displayName: "Personal" }
  setTestRendererState({
    accounts: [personal, { ...connected, name: "work", displayName: "Work" }],
  })
  await openSettings()
  const search = screen.getByRole("switch", { name: "X search" })
  expect(search).toHaveProperty("disabled", true)
  const account = screen.getByRole("combobox", { name: "Grok account" })
  fireEvent.keyDown(account, { key: "Enter" })
  fireEvent.keyDown(screen.getByRole("option", { name: "Work" }), {
    key: "Enter",
  })
  fireEvent.click(search)
  expect(search).toHaveProperty("checked", true)
  act(() => setTestRendererState({ accounts: [personal] }))
  expect(account.textContent).toBe("Account unavailable")
  fireEvent.click(search)
  expect(search).toHaveProperty("disabled", true)
  await act(async () => vi.advanceTimersByTimeAsync(250))
  expect(request).toHaveBeenLastCalledWith("config/write", {
    keyPath: ["plugins", "x_search"],
    value: { enabled: false, account_id: "work" },
    expectedVersion: "first",
  })
})

it("keeps failed edits visible and retries with a freshly read version", async () => {
  let writes = 0
  let reads = 0
  request.mockImplementation(async (method, params) => {
    if (method === "config/read")
      return snapshot(false, ++reads === 1 ? "first" : "external-edit")
    if (++writes === 1)
      throw new Error(
        "Configuration was modified since last read. Fetch it and retry.",
      )
    return snapshot(params.value === true, "third")
  })
  const control = await openSettings()
  fireEvent.click(control)
  await act(async () => vi.advanceTimersByTimeAsync(250))
  expect(screen.getByRole("alert").textContent).toContain(
    "Configuration was modified",
  )
  expect(control.getAttribute("aria-checked")).toBe("true")
  fireEvent.click(screen.getByRole("button", { name: "Retry changes" }))
  await act(async () => {})
  expect(request).toHaveBeenLastCalledWith("config/write", {
    keyPath: ["agents", "expose_model_overrides"],
    value: true,
    expectedVersion: "external-edit",
  })
  expect(screen.queryByRole("alert")).toBeNull()
  expect(control.getAttribute("aria-checked")).toBe("true")
})

it("flushes queued changes when navigating away", async () => {
  fireEvent.click(await openSettings())
  fireEvent.click(screen.getByRole("button", { name: "General" }))
  await act(async () => {})
  expect(request).toHaveBeenCalledWith("config/write", {
    keyPath: ["agents", "expose_model_overrides"],
    value: true,
    expectedVersion: "first",
  })
})
