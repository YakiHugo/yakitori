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
import { userEvent } from "@testing-library/user-event"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { ProviderSettings } from "../../src/gui/components/provider-settings.tsx"
import { useSessionStore } from "../../src/gui/store/renderer-stores.ts"
import { createInitialSessionState } from "../../src/gui/store/session-state.ts"
import type { ProviderPreset } from "../../src/runtime/models/provider-presets.ts"
import type { ApiConfiguredProvider } from "../../src/server/provider-configuration.ts"
import { setTestRendererState } from "../support/renderer-state-fixture.ts"
import { emptyDashboard } from "./usage-dashboard-fixture.ts"

const { request, detailRequest, loadProviders, providerChanges } = vi.hoisted(
  () => ({
    request:
      vi.fn<
        (method: string, params: Record<string, unknown>) => Promise<unknown>
      >(),
    detailRequest:
      vi.fn<
        (method: string, params: Record<string, unknown>) => Promise<unknown>
      >(),
    loadProviders: vi.fn<() => Promise<void>>(),
    providerChanges: new Set<() => void>(),
  }),
)

vi.mock("../../src/gui/components/code-editor.tsx", () => ({
  CodeEditor: ({
    value,
    path,
    onChange,
  }: {
    value: string
    path: string
    onChange(value: string): void
  }) => (
    <textarea
      aria-label={`Edit ${path}`}
      value={value}
      onChange={(event) => onChange(event.target.value)}
    />
  ),
}))

vi.mock("../../src/gui/lib/rpc-client.ts", () => ({
  getAppRpcClient: () => ({
    request: (method: string, params: Record<string, unknown>) =>
      method === "usage/read"
        ? Promise.resolve({ usage: emptyDashboard })
        : method === "config/read"
          ? Promise.resolve({
              layers: [
                {
                  source: "user",
                  path: "/home/config.toml",
                  version: "models-1",
                },
              ],
            })
          : method === "chatgpt/read"
            ? Promise.resolve({ accounts: [], welcomeRequired: false })
            : [
                  "provider/models/read",
                  "provider/models/write",
                  "provider/models/refresh",
                  "subscription/read",
                ].includes(method)
              ? detailRequest(method, params)
              : request(method, params),
    subscribeToProviderChanges: (listener: () => void) => {
      providerChanges.add(listener)
      return () => providerChanges.delete(listener)
    },
  }),
}))

const preset: ProviderPreset = {
  id: "deepseek",
  name: "DeepSeek",
  wireApi: "openai_chat_completions",
  baseURL: "https://api.deepseek.com",
  envKey: "DEEPSEEK_API_KEY",
  documentationURL: "https://api-docs.deepseek.com",
  models: [
    {
      id: "deepseek-chat",
      displayName: "DeepSeek Chat",
      contextWindowTokens: 128000,
      inputModalities: ["text"],
    },
    {
      id: "deepseek-reasoner",
      efforts: ["low", "high"],
      defaultEffort: "high",
    },
  ],
}

const connection: ApiConfiguredProvider = {
  id: "deepseek-work",
  configuration: {
    name: "DeepSeek work",
    wireApi: preset.wireApi,
    baseURL: preset.baseURL,
    ...(preset.envKey === undefined ? {} : { envKey: preset.envKey }),
    preset: preset.id,
    models: preset.models,
  },
  credential: "stored",
}

beforeEach(() => {
  request.mockReset().mockResolvedValue({ providers: [], presets: [preset] })
  detailRequest.mockReset().mockImplementation(async (method, params) =>
    method === "subscription/read"
      ? {
          subscription: {
            provider: params.provider,
            displayName: "Account",
            availability: "available",
            usage: { status: "unavailable", reason: "not_supported" },
          },
          fetchedAt: 1,
        }
      : {
          provider: params.provider,
          models: preset.models,
          settings: method === "provider/models/write" ? params.settings : {},
          version: "models-1",
        },
  )
  loadProviders.mockReset().mockResolvedValue()
  setTestRendererState({
    ...createInitialSessionState(),
    loadProviders,
  })
})

afterEach(() => {
  cleanup()
  providerChanges.clear()
  useSessionStore.setState(createInitialSessionState())
})

async function openAccountSettings() {
  render(<ProviderSettings />)
  const add = await screen.findByRole("button", {
    name: "Add account",
  })
  await waitFor(() => expect(add).toHaveProperty("disabled", false))
  if (!screen.queryByRole("region", { name: "Configured providers" }))
    await userEvent.setup().click(add)
}

it("preserves model metadata and the stored key when editing account information", async () => {
  const user = userEvent.setup()
  request.mockResolvedValue({ providers: [connection], presets: [preset] })
  await openAccountSettings()
  await user.click(
    await screen.findByRole("button", { name: /^DeepSeek work/ }),
  )
  expect(screen.queryByRole("tab")).toBeNull()
  await user.click(screen.getByRole("button", { name: "Edit connection" }))
  expect(screen.getByLabelText("API key")).toHaveProperty("value", "")
  await user.clear(screen.getByLabelText("Account name"))
  await user.type(screen.getByLabelText("Account name"), "Updated account")
  await waitFor(() =>
    expect(
      request.mock.calls.some(
        ([method]) => method === "provider/configuration/write",
      ),
    ).toBe(true),
  )
  expect(request).toHaveBeenCalledWith("provider/configuration/write", {
    id: connection.id,
    configuration: { ...connection.configuration, name: "Updated account" },
  })
})

it("applies the latest connection edit when the dialog closes before its write delay", async () => {
  const user = userEvent.setup()
  let stored = connection
  request.mockImplementation(async (method, params) => {
    if (method === "provider/configuration/write")
      stored = {
        ...connection,
        configuration:
          params.configuration as ApiConfiguredProvider["configuration"],
      }
    return { providers: [stored], presets: [preset] }
  })
  await openAccountSettings()
  await user.click(
    await screen.findByRole("button", { name: /^DeepSeek work/ }),
  )
  await user.click(screen.getByRole("button", { name: "Edit connection" }))
  fireEvent.change(screen.getByLabelText("Account name"), {
    target: { value: "Renamed account" },
  })
  await user.click(screen.getByRole("button", { name: "Done" }))
  await screen.findByRole("heading", { name: "Renamed account", level: 2 })
  expect(request).toHaveBeenCalledWith("provider/configuration/write", {
    id: connection.id,
    configuration: { ...connection.configuration, name: "Renamed account" },
  })
  expect(screen.queryByRole("dialog")).toBeNull()
})

it("keeps the form and entered key when saving fails", async () => {
  const user = userEvent.setup()
  request.mockImplementation(async (method) => {
    if (method === "provider/configuration/write")
      throw new Error("Could not save connection.")
    return { providers: [connection], presets: [preset] }
  })
  await openAccountSettings()
  await user.click(
    await screen.findByRole("button", { name: /^DeepSeek work/ }),
  )
  await user.click(screen.getByRole("button", { name: "Edit connection" }))
  fireEvent.change(screen.getByLabelText("Account name"), {
    target: { value: "Renamed work connection" },
  })
  await user.type(screen.getByLabelText("API key"), "replacement-key")
  await waitFor(() =>
    expect(
      request.mock.calls.some(
        ([method]) => method === "provider/configuration/write",
      ),
    ).toBe(true),
  )
  expect(await screen.findByRole("alert")).toHaveProperty(
    "textContent",
    "Could not save connection.",
  )
  expect(
    (screen.getByLabelText("Account name") as HTMLInputElement).value,
  ).toBe("Renamed work connection")
  expect((screen.getByLabelText("API key") as HTMLInputElement).value).toBe(
    "replacement-key",
  )
  expect(loadProviders).not.toHaveBeenCalled()
})

it("tests the current draft only when requested and preserves it after authentication failure", async () => {
  const user = userEvent.setup()
  request.mockImplementation(async (method) => {
    if (method === "provider/configuration/test")
      throw new Error("Invalid API key.")
    return { providers: [], presets: [preset] }
  })
  await openAccountSettings()
  await user.click(await screen.findByRole("button", { name: /DeepSeek/ }))
  expect(screen.getByText(/may incur API charges/)).toBeDefined()
  await user.type(screen.getByLabelText("API key"), "draft-key")
  expect(
    request.mock.calls.some(
      ([method]) => method === "provider/configuration/test",
    ),
  ).toBe(false)
  await user.click(screen.getByRole("button", { name: "Test connection" }))
  expect(await screen.findByRole("alert")).toHaveProperty(
    "textContent",
    "Invalid API key.",
  )
  expect((screen.getByLabelText("API key") as HTMLInputElement).value).toBe(
    "draft-key",
  )
  expect(screen.getByRole("form", { name: "New provider" })).toBeDefined()
  expect(
    request.mock.calls.some(
      ([method]) => method === "provider/configuration/write",
    ),
  ).toBe(false)
})

it("adds another preset connection with its own ID and key", async () => {
  const user = userEvent.setup()
  request.mockResolvedValue({
    providers: [{ ...connection, id: "deepseek" }],
    presets: [preset],
  })
  await openAccountSettings()
  await user.click(
    await screen.findByRole("button", { name: /^DeepSeek work/ }),
  )
  await user.click(screen.getByRole("button", { name: "Edit connection" }))
  await user.click(screen.getByRole("button", { name: "Add another" }))
  await user.type(screen.getByLabelText("API key"), "another-key")
  await user.click(
    within(screen.getByRole("dialog")).getByRole("button", {
      name: "Add account",
    }),
  )
  await waitFor(() => expect(loadProviders).toHaveBeenCalledOnce())
  expect(request).toHaveBeenCalledWith("provider/configuration/write", {
    configuration: {
      name: preset.name,
      wireApi: preset.wireApi,
      baseURL: preset.baseURL,
      envKey: preset.envKey,
      preset: preset.id,
      service: preset.id,
      authentication: "stored",
      models: [],
    },
    apiKey: "another-key",
  })
})

it("refreshes connections changed outside the form without losing an unsaved draft", async () => {
  const user = userEvent.setup()
  await openAccountSettings()
  await user.click(await screen.findByRole("button", { name: "DeepSeek" }))
  await user.type(screen.getByLabelText("API key"), "unsaved-key")
  request.mockResolvedValue({ providers: [connection], presets: [preset] })
  await act(async () => {
    for (const listener of providerChanges) listener()
  })
  expect((screen.getByLabelText("API key") as HTMLInputElement).value).toBe(
    "unsaved-key",
  )
  await user.click(screen.getByRole("button", { name: "Cancel" }))
  await user.click(screen.getByRole("button", { name: "Back to accounts" }))
  expect(
    await screen.findByRole("button", { name: /^DeepSeek work/ }),
  ).toBeDefined()
  expect(
    request.mock.calls.filter(
      ([method]) => method === "provider/configuration/read",
    ),
  ).toHaveLength(2)
})

it("supports keyboard reordering using the logo handle", async () => {
  const user = userEvent.setup()
  const other = {
    ...connection,
    id: "deepseek-personal",
    configuration: { ...connection.configuration, name: "DeepSeek personal" },
  }
  request.mockResolvedValue({
    providers: [connection, other],
    presets: [preset],
  })
  await openAccountSettings()
  const handle = await screen.findByRole("button", {
    name: "Move DeepSeek personal",
  })
  handle.focus()
  await user.keyboard("{Alt>}{ArrowUp}{/Alt}")
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith("provider/configuration/move", {
      id: other.id,
      beforeId: connection.id,
    }),
  )
})

it("does not reopen a closed editor when its model catalog request completes", async () => {
  const user = userEvent.setup()
  let resolveCatalog: ((models: typeof preset.models) => void) | undefined
  const catalog = new Promise<typeof preset.models>((resolve) => {
    resolveCatalog = resolve
  })
  request.mockImplementation(async (method) =>
    method === "provider/configuration/models"
      ? catalog
      : { providers: [], presets: [preset] },
  )
  await openAccountSettings()
  await user.click(await screen.findByRole("button", { name: "DeepSeek" }))
  await user.type(screen.getByLabelText("API key"), "catalog-key")
  await user.click(screen.getByText("Model defaults (optional)"))
  await screen.findByText("Loading models…")
  await user.click(screen.getByRole("button", { name: "Close" }))
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  if (!resolveCatalog) throw new Error("Missing catalog resolver")
  const complete = resolveCatalog
  await act(async () => complete(preset.models))
  expect(screen.queryByRole("dialog")).toBeNull()
  expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull()
})

it("keeps a new editor locked to its own model request after an older request completes", async () => {
  const user = userEvent.setup()
  const localPreset = {
    ...preset,
    id: "local",
    name: "Local API",
    noKey: true,
    baseURL: "http://localhost:11434/v1",
  }
  const completions: ((models: typeof preset.models) => void)[] = []
  request.mockImplementation(async (method) => {
    if (method === "provider/configuration/models")
      return new Promise<typeof preset.models>((resolve) =>
        completions.push(resolve),
      )
    return { providers: [], presets: [preset, localPreset] }
  })
  await openAccountSettings()
  await user.click(await screen.findByRole("button", { name: "DeepSeek" }))
  await user.type(screen.getByLabelText("API key"), "catalog-key")
  await user.click(screen.getByText("Model defaults (optional)"))
  await screen.findByText("Loading models…")
  await user.click(screen.getByRole("button", { name: "Close" }))
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  await user.click(await screen.findByRole("button", { name: "Local API" }))
  expect(
    screen.getByLabelText("API base URL").closest("fieldset"),
  ).toHaveProperty("disabled", false)
  await user.click(screen.getByText("Model defaults (optional)"))
  await waitFor(() => expect(completions).toHaveLength(2))
  await act(async () => completions[0]?.([{ id: "stale-model" }]))
  expect(screen.getByText("Loading models…")).toBeDefined()
  expect(
    screen.getByLabelText("API base URL").closest("fieldset"),
  ).toHaveProperty("disabled", true)
  expect(screen.queryByText("stale-model")).toBeNull()
  await act(async () => completions[1]?.([{ id: "current-model" }]))
  expect(screen.queryByText("Loading models…")).toBeNull()
  expect(
    screen.getByLabelText("API base URL").closest("fieldset"),
  ).toHaveProperty("disabled", false)
  expect(screen.getByText("current-model")).toBeDefined()
})

it.each([
  "success",
  "failure",
] as const)("keeps a new model request pending after a dismissed import's %s", async (outcome) => {
  const user = userEvent.setup()
  let finishImport:
    | Readonly<{ resolve(value: unknown): void; reject(error: Error): void }>
    | undefined
  let finishModels: ((value: typeof preset.models) => void) | undefined
  request.mockImplementation(async (method) => {
    if (method === "provider/configuration/write")
      return new Promise((resolve, reject) => {
        finishImport = { resolve, reject }
      })
    if (method === "provider/configuration/models")
      return new Promise<typeof preset.models>((resolve) => {
        finishModels = resolve
      })
    return { providers: [], presets: [preset], subscriptions: [] }
  })
  await openAccountSettings()
  await user.click(await screen.findByRole("button", { name: "Import…" }))
  const importDialog = screen.getByRole("dialog", { name: "Import provider" })
  fireEvent.change(screen.getByLabelText("Provider configuration JSON"), {
    target: {
      value: JSON.stringify({
        configuration: {
          name: "Imported source",
          wireApi: "openai_chat_completions",
          baseURL: "http://localhost:11434/v1",
          models: [],
          authentication: "none",
        },
      }),
    },
  })
  await user.click(within(importDialog).getByRole("button", { name: "Import" }))
  await waitFor(() => expect(finishImport).toBeDefined())
  await user.click(within(importDialog).getByRole("button", { name: "Cancel" }))
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  await user.click(screen.getByRole("button", { name: "DeepSeek" }))
  await user.type(screen.getByLabelText("API key"), "new-source-key")
  await user.click(screen.getByText("Model defaults (optional)"))
  await screen.findByText("Loading models…")
  const completion = finishImport
  if (!completion) throw new Error("Missing import completion")
  await act(async () => {
    if (outcome === "success")
      completion.resolve({
        providers: [connection],
        presets: [preset],
        subscriptions: [],
        undoId: "stale-import",
      })
    else completion.reject(new Error("Previous import failed."))
  })
  expect(screen.getByText("Loading models…")).toBeDefined()
  expect(screen.getByLabelText("API key")).toHaveProperty(
    "value",
    "new-source-key",
  )
  expect(screen.getByLabelText("API key").closest("fieldset")).toHaveProperty(
    "disabled",
    true,
  )
  expect(screen.queryByRole("alert")).toBeNull()
  expect(screen.queryByText("Connection updated.")).toBeNull()
  await act(async () => finishModels?.([{ id: "new-source-model" }]))
  expect(screen.getByText("new-source-model")).toBeDefined()
  expect(screen.getByLabelText("API key").closest("fieldset")).toHaveProperty(
    "disabled",
    false,
  )
})

it("drops an entered key when the account switches to environment authentication", async () => {
  const user = userEvent.setup()
  await openAccountSettings()
  await user.click(await screen.findByRole("button", { name: "DeepSeek" }))
  await user.type(screen.getByLabelText("API key"), "discarded-key")
  await user.click(screen.getByLabelText("Authentication"))
  await user.click(screen.getByRole("option", { name: "Environment variable" }))
  expect(screen.queryByLabelText("API key")).toBeNull()
  await user.click(screen.getByRole("button", { name: "Add account" }))
  await waitFor(() => expect(loadProviders).toHaveBeenCalledOnce())
  const write = request.mock.calls.find(
    ([method]) => method === "provider/configuration/write",
  )
  expect(write?.[1]).toMatchObject({
    configuration: { authentication: "environment", envKey: preset.envKey },
  })
  expect(write?.[1]).not.toHaveProperty("apiKey")
})
