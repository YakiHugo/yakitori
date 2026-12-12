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

it("opens runtime settings and persists the toggle against the user configuration version", async () => {
  const control = await openSettings()
  expect(screen.getByRole("region", { name: "Runtime settings" })).toBeDefined()
  expect(control.getAttribute("aria-checked")).toBe("false")
  fireEvent.click(control)
  expect(control.getAttribute("aria-checked")).toBe("true")
  await act(async () => vi.advanceTimersByTimeAsync(250))
  expect(request).toHaveBeenCalledWith("config/write", {
    keyPath: ["agents", "expose_model_overrides"],
    value: true,
    expectedVersion: "first",
  })
  fireEvent.click(control)
  await act(async () => vi.advanceTimersByTimeAsync(250))
  expect(request).toHaveBeenLastCalledWith("config/write", {
    keyPath: ["agents", "expose_model_overrides"],
    value: false,
    expectedVersion: "second",
  })
})

const connected = {
  availability: "available",
  credentialKind: "oauth",
  cliSubscription: "grok",
  models: [],
} as const

it("keeps X search opt-in and saves the selected Grok model alongside a simultaneous subagent edit", async () => {
  setTestRendererState({
    accounts: [
      { ...connected, name: "personal", displayName: "Personal" },
      { ...connected, name: "other", availability: "requires_login" },
      { ...connected, name: "other-cli", cliSubscription: "codex" },
      {
        name: "key",
        availability: "available",
        credentialKind: "api_key",
        models: [],
      },
    ],
  })
  request
    .mockResolvedValueOnce(snapshot())
    .mockResolvedValueOnce(snapshot(true, "second"))
    .mockResolvedValueOnce({
      ...snapshot(true, "third"),
      configuration: {
        agents: { exposeModelOverrides: true },
        plugins: {
          xSearch: { enabled: true, accountId: "personal", model: "grok-4.6" },
        },
      },
    })
  const agents = await openSettings()
  const search = screen.getByRole("switch", { name: "X search" })
  expect(search).toHaveProperty("checked", false)
  expect(
    screen.getByRole("combobox", { name: "Grok account" }).textContent,
  ).toBe("Personal")
  const model = screen.getByRole("combobox", { name: "Search model" })
  expect(model.textContent).toBe("Grok 4.7")
  fireEvent.keyDown(model, { key: "Enter" })
  fireEvent.keyDown(screen.getByRole("option", { name: "Grok 4.6" }), {
    key: "Enter",
  })
  fireEvent.click(search)
  fireEvent.click(agents)
  await act(async () => vi.advanceTimersByTimeAsync(250))
  expect(
    request.mock.calls.filter(([method]) => method === "config/write"),
  ).toEqual([
    [
      "config/write",
      {
        keyPath: ["agents", "expose_model_overrides"],
        value: true,
        expectedVersion: "first",
      },
    ],
    [
      "config/write",
      {
        keyPath: ["plugins", "x_search"],
        value: { enabled: true, account_id: "personal", model: "grok-4.6" },
        expectedVersion: "second",
      },
    ],
  ])
  expect(search).toHaveProperty("checked", true)
  expect(agents).toHaveProperty("checked", true)
  expect(model.textContent).toBe("Grok 4.6")
})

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

it("shows the effective project override without offering an ineffective user edit", async () => {
  request.mockResolvedValue({
    ...snapshot(true),
    origins: {
      "agents.expose_model_overrides": {
        source: "project",
        path: "/repo/.yakitori/config.toml",
        version: "project",
      },
    },
  })
  const control = await openSettings()
  expect(control.getAttribute("aria-checked")).toBe("true")
  expect(control).toHaveProperty("disabled", true)
  expect(
    screen.getByText(
      /This project overrides the setting in \/repo\/\.yakitori\/config.toml/,
    ),
  ).toBeDefined()
  expect(
    request.mock.calls.filter(([method]) => method === "config/write"),
  ).toHaveLength(0)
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

it("reports configuration read failures and allows a fresh read", async () => {
  request.mockRejectedValueOnce(new Error("Runtime configuration unavailable"))
  render(<SettingsPage />)
  fireEvent.click(screen.getByRole("button", { name: "Runtime" }))
  await act(async () => {})
  expect(screen.getByRole("alert").textContent).toBe(
    "Runtime configuration unavailable",
  )
  fireEvent.click(screen.getByRole("button", { name: "Retry" }))
  await act(async () => {})
  expect(
    screen.getByRole("switch", { name: "Subagent model selection" }),
  ).toBeDefined()
  expect(screen.queryByRole("alert")).toBeNull()
})
