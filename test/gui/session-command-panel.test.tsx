// @vitest-environment happy-dom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { SessionCommandPanel } from "../../src/gui/components/session-command-panel.tsx"
import { createExecutionViewState } from "../../src/shared/execution-view.ts"
import { useSessionStore } from "../../src/gui/store/renderer-stores.ts"
import { createInitialSessionState } from "../../src/gui/store/session-state.ts"
import type { McpStatusChangedNotification } from "../../src/protocol/rpc-methods.ts"
import { setTestRendererState } from "../support/renderer-state-fixture.ts"

const { request, changes } = vi.hoisted(() => ({
  request: vi.fn<(method: string, params: object) => Promise<unknown>>(),
  changes: new Set<(value: McpStatusChangedNotification) => void>(),
}))
vi.mock("../../src/gui/lib/rpc-client.ts", () => ({
  getAppRpcClient: () => ({
    request,
    subscribeToMcpStatusChanges: (
      listener: (value: McpStatusChangedNotification) => void,
    ) => {
      changes.add(listener)
      return () => changes.delete(listener)
    },
  }),
}))

beforeEach(() => {
  useSessionStore.setState(createInitialSessionState())
  request.mockReset()
})

afterEach(() => {
  cleanup()
  changes.clear()
  useSessionStore.setState(createInitialSessionState())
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

it.each([
  "success",
  "failure",
])("ignores a superseded MCP status %s after a newer notification refresh", async (outcome) => {
  setTestRendererState({
    ...createInitialSessionState(),
    selection: { sessionId: "session-a" },
    commandPanel: { kind: "mcp", sessionId: "session-a" },
  })
  const pending: {
    resolve(value: unknown): void
    reject(error: Error): void
  }[] = []
  request.mockImplementation(
    () => new Promise((resolve, reject) => pending.push({ resolve, reject })),
  )
  render(<SessionCommandPanel />)
  act(() => {
    for (const listener of changes) listener({ sessionId: "session-a" })
  })
  expect(pending).toHaveLength(2)
  await act(async () =>
    pending[1]?.resolve({
      servers: [
        {
          name: "current-server",
          enabled: true,
          state: "ready",
          transport: "stdio",
          toolCount: 3,
          authenticated: false,
        },
      ],
    }),
  )
  expect(screen.getByText("current-server")).toBeDefined()
  await act(async () => {
    if (outcome === "success") pending[0]?.resolve({ servers: [] })
    else pending[0]?.reject(new Error("obsolete request failed"))
  })
  expect(screen.getByText("current-server")).toBeDefined()
  expect(screen.queryByRole("alert")).toBeNull()
})
