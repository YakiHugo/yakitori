// @vitest-environment happy-dom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react"
import { userEvent } from "@testing-library/user-event"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { SessionCommandPanel } from "../../src/gui/components/session-command-panel.tsx"
import { createExecutionViewState } from "../../src/gui/execution-view.ts"
import { useSessionStore } from "../../src/gui/store/renderer-stores.ts"
import { createInitialSessionState } from "../../src/gui/store/session-state.ts"
import type { ApiReadSubscriptionResponse } from "../../src/protocol/application.ts"
import { setTestRendererState } from "../support/renderer-state-fixture.ts"

const { request } = vi.hoisted(() => ({
  request: vi.fn<(method: string, params: object) => Promise<unknown>>(),
}))
vi.mock("../../src/gui/lib/rpc-client.ts", () => ({
  getAppRpcClient: () => ({
    request,
    subscribeToMcpStatusChanges: () => () => {},
  }),
}))

beforeEach(() => {
  useSessionStore.setState(createInitialSessionState())
  request.mockReset()
})

afterEach(() => {
  cleanup()
  useSessionStore.setState(createInitialSessionState())
})

it("shows the selected session's MCP servers and their connection state", async () => {
  request.mockResolvedValue({
    servers: [
      {
        name: "docs",
        enabled: false,
        state: "stopped",
        transport: "stdio",
        toolCount: 0,
        authenticated: false,
      },
      {
        name: "search",
        enabled: true,
        state: "ready",
        transport: "http",
        toolCount: 3,
        authenticated: true,
      },
    ],
  })
  setTestRendererState({
    selection: { sessionId: "session_a" },
    commandPanel: { kind: "mcp", sessionId: "session_a" },
  })
  render(<SessionCommandPanel />)

  expect(await screen.findByText("docs")).toBeDefined()
  expect(screen.getByText("Disabled")).toBeDefined()
  expect(screen.getByText("search")).toBeDefined()
  expect(screen.getByText(/3 tools · Signed in/)).toBeDefined()
  expect(request).toHaveBeenCalledWith("mcp/status", {
    sessionId: "session_a",
  })

  await userEvent.setup().click(screen.getByRole("button", { name: "Close" }))
  expect(screen.queryByRole("region", { name: "MCP status" })).toBeNull()
})

it("uses the last model context and the provider's reported quota window", async () => {
  request.mockResolvedValue({
    subscription: {
      provider: "codex",
      displayName: "Codex",
      availability: "available",
      usage: {
        status: "available",
        buckets: [{ name: "7-day limit", usedPercent: 2 }],
      },
    },
  })
  setTestRendererState({
    selection: { sessionId: "session_a" },
    selectedSession: {
      id: "session_a",
      rolloutId: "rollout_a",
      conversationId: "conversation_a",
      seq: 0,
      createdAt: "2026-09-28T00:00:00Z",
      updatedAt: "2026-09-28T00:00:00Z",
      currentModel: { provider: "codex", model: "gpt-6-sol" },
      pendingInputs: [],
      pendingPermissions: [],
      counts: {
        inputs: 0,
        pendingInputs: 0,
        turns: 0,
        items: 0,
        permissions: 0,
        tools: 0,
      },
    },
    accounts: [
      {
        name: "codex",
        models: [
          {
            id: "gpt-6-sol",
            instructionProfileId: "gpt-6-sol",
            effectiveContextWindowTokens: 200000,
          },
        ],
      },
    ],
    execution: {
      ...createExecutionViewState(),
      lastModel: { provider: "codex", model: "gpt-6-sol" },
      contextTokens: {
        activeContextTokens: 100_000,
        provider: "codex",
        model: "gpt-6-sol",
      },
    },
    commandPanel: { kind: "status", sessionId: "session_a" },
  })
  render(<SessionCommandPanel />)

  expect(screen.getByText("session_a")).toBeDefined()
  expect(
    screen.getByText(/100,000 tokens in the last model context/),
  ).toBeDefined()
  expect(screen.getByText(/50% remaining/)).toBeDefined()
  expect(await screen.findByText(/98% remaining/)).toBeDefined()
  expect(
    screen.getByRole("progressbar", { name: "7-day limit: 98% remaining" }),
  ).toHaveProperty("value", 98)
  expect(request).toHaveBeenCalledWith("subscription/read", {
    provider: "codex",
  })
})

it("keeps quota values and errors with their provider while the same status panel remains open", async () => {
  const responses = new Map<
    string,
    { resolve(value: unknown): void; reject(error: Error): void }[]
  >()
  request.mockImplementation(async (_method, params) => {
    const provider = (params as { provider: string }).provider
    return new Promise((resolve, reject) => {
      const pending = responses.get(provider) ?? []
      pending.push({ resolve, reject })
      responses.set(provider, pending)
    })
  })
  setTestRendererState({
    accounts: ["codex", "grok", "kimi-code"].map((name) => ({
      name,
      models: [],
    })),
    selection: { sessionId: "session_a" },
    commandPanel: { kind: "status", sessionId: "session_a" },
    execution: {
      ...createExecutionViewState(),
      lastModel: { provider: "codex", model: "codex-model" },
    },
  })
  render(<SessionCommandPanel />)
  const answer = (provider: string, index: number, bucket: string) => {
    const response = responses.get(provider)?.[index]
    if (!response) throw new Error(`Missing ${provider} quota request`)
    response.resolve({
      subscription: {
        provider,
        displayName: provider,
        availability: "available",
        usage: {
          status: "available",
          buckets: [{ name: bucket, usedPercent: 12 }],
        },
      },
    })
  }
  await act(async () => answer("codex", 0, "ChatGPT quota"))
  expect(screen.getByText("ChatGPT quota")).toBeDefined()
  act(() =>
    useSessionStore.setState((state) => ({
      execution: {
        ...state.execution,
        lastModel: { provider: "grok", model: "grok-model" },
      },
    })),
  )
  expect(screen.getByText("grok usage limits")).toBeDefined()
  expect(screen.queryByText("ChatGPT quota")).toBeNull()
  expect(screen.getByText("Loading usage limits…")).toBeDefined()
  await waitFor(() => expect(responses.get("grok")).toHaveLength(1))
  await act(async () =>
    responses.get("grok")?.[0]?.reject(new Error("Grok quota unavailable")),
  )
  expect(screen.getByRole("alert").textContent).toBe("Grok quota unavailable")
  expect(screen.queryByText("ChatGPT quota")).toBeNull()
  act(() =>
    useSessionStore.setState((state) => ({
      execution: {
        ...state.execution,
        lastModel: { provider: "codex", model: "codex-model" },
      },
    })),
  )
  expect(screen.queryByRole("alert")).toBeNull()
  expect(screen.getByText("Loading usage limits…")).toBeDefined()
  act(() =>
    useSessionStore.setState((state) => ({
      execution: {
        ...state.execution,
        lastModel: { provider: "kimi-code", model: "kimi-model" },
      },
    })),
  )
  await act(async () => answer("kimi-code", 0, "Kimi quota"))
  await act(async () => answer("codex", 1, "Stale ChatGPT quota"))
  expect(screen.getByText("kimi-code usage limits")).toBeDefined()
  expect(screen.getByText("Kimi quota")).toBeDefined()
  expect(screen.queryByText("Stale ChatGPT quota")).toBeNull()
})

it("shows the active API key's reported budget and refresh time in session status", async () => {
  const response: ApiReadSubscriptionResponse = {
    fetchedAt: Date.UTC(2026, 10, 8, 12, 30),
    subscription: {
      provider: "router-work",
      displayName: "OpenRouter work",
      availability: "available",
      credentialKind: "api_key",
      usage: { status: "unavailable", reason: "not_supported" },
      financials: {
        status: "available",
        metrics: [
          { kind: "key_remaining", currency: "USD", amount: -0.25 },
          { kind: "key_limit", currency: "USD", amount: 10 },
          { kind: "key_usage", currency: "USD", amount: 10.25 },
        ],
      },
    },
  }
  request.mockResolvedValue(response)
  setTestRendererState({
    accounts: [{ name: "router-work", models: [] }],
    selection: { sessionId: "session_a" },
    commandPanel: { kind: "status", sessionId: "session_a" },
    execution: {
      ...createExecutionViewState(),
      lastModel: { provider: "router-work", model: "router-model" },
    },
  })
  const { container } = render(<SessionCommandPanel />)

  expect(await screen.findByText("USD -0.25")).toBeDefined()
  expect(screen.getByText("API key remaining budget")).toBeDefined()
  expect(screen.getByText("USD 10.25")).toBeDefined()
  expect(screen.getByText("OpenRouter work balance and usage")).toBeDefined()
  expect(screen.queryByText("Account balance")).toBeNull()
  expect(screen.queryByText(/Usage limits unavailable/)).toBeNull()
  expect(screen.queryByText(/%/)).toBeNull()
  expect(container.querySelector("time")?.getAttribute("datetime")).toBe(
    "2026-11-08T12:30:00.000Z",
  )
  expect(request).toHaveBeenCalledWith("subscription/read", {
    provider: "router-work",
  })

  await userEvent.setup().click(screen.getByRole("button", { name: "Close" }))
  expect(screen.queryByRole("region", { name: "Session status" })).toBeNull()
})

it("renders a financial permission failure as unknown in session status", async () => {
  const response: ApiReadSubscriptionResponse = {
    fetchedAt: 0,
    subscription: {
      provider: "deepseek-work",
      displayName: "DeepSeek work",
      availability: "available",
      credentialKind: "api_key",
      usage: { status: "unavailable", reason: "not_supported" },
      financials: { status: "unavailable", reason: "permission_denied" },
    },
  }
  request.mockResolvedValue(response)
  setTestRendererState({
    accounts: [{ name: "deepseek-work", models: [] }],
    selection: { sessionId: "session_a" },
    commandPanel: { kind: "status", sessionId: "session_a" },
    execution: {
      ...createExecutionViewState(),
      lastModel: { provider: "deepseek-work", model: "deepseek-chat" },
    },
  })
  render(<SessionCommandPanel />)

  expect(await screen.findByText(/Balance and budget unknown/)).toBeDefined()
  expect(screen.getByText(/does not have permission/)).toBeDefined()
  expect(screen.queryByText(/Usage limits unavailable/)).toBeNull()
  expect(screen.queryByText(/0\.00/)).toBeNull()
})
