import "./setup-store-environment.ts"
import { beforeEach, expect, it, vi } from "vitest"
import { openCompletion } from "../../src/gui/completion-navigation.ts"
import { useEngineStore } from "../../src/gui/store/engine-store.ts"
import { useSessionStore } from "../../src/gui/store/renderer-stores.ts"
import { useWorkspaceStore } from "../../src/gui/store/workspace-store.ts"
import { FakeRpcClient } from "../gui/fake-rpc-client.ts"

let client: FakeRpcClient
vi.mock("../../src/gui/lib/rpc-client.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/gui/lib/rpc-client.ts")>()),
  getAppRpcClient: () => client,
}))

const apiBase = "http://api.test"
const target = { apiBase, sessionId: "side" }
const activity = {
  id: "side",
  rolloutId: "child-log",
  running: false,
  updatedAt: "2026-12-01",
}

beforeEach(() => {
  client = new FakeRpcClient()
  useEngineStore.setState({ engineId: "other-engine", sessionId: "other" })
  useSessionStore.setState({
    apiBase,
    selection: {},
    selectedSession: undefined,
    stream: undefined,
    hydratingSessionId: undefined,
  })
  useWorkspaceStore.setState(useWorkspaceStore.getInitialState(), true)
})

it("selects the native parent and focuses the same child on repeated opens", async () => {
  client.respond = async (method) => {
    if (method === "session/summary")
      return { ...activity, placement: "side", parentSessionId: "parent" }
    if (method === "session/queue/list") return { items: [] }
    return {}
  }
  await openCompletion(target)
  await openCompletion(target)
  expect(useEngineStore.getState().engineId).toBeUndefined()
  expect(useSessionStore.getState().selection.sessionId).toBe("parent")
  expect(useWorkspaceStore.getState().tabs).toMatchObject([
    { kind: "chat", sessionId: "side", workspaceSessionId: "parent" },
  ])
})

it("opens the promoted conversation in the main view when its old parent is gone", async () => {
  client.respond = async (method) => {
    if (method === "session/summary") return activity
    if (method === "session/queue/list") return { items: [] }
    return {}
  }
  await openCompletion(target)
  expect(useSessionStore.getState().selection.sessionId).toBe("side")
  expect(useWorkspaceStore.getState().tabs).toHaveLength(0)
})

it("routes external child notifications to the owning engine and parent workspace", async () => {
  client.respond = async (method, input) => {
    if (method === "engineSession/subscribe") return { cursor: 0 }
    if (method === "engineSession/unsubscribe") return {}
    if (method === "engineSession/read") {
      const { sessionId } = input as { sessionId: string }
      return {
        session: {
          id: sessionId,
          engineId: "acp",
          cwd: "/workspace",
          createdAt: 0,
          updatedAt: 0,
          ...(sessionId === "side"
            ? {
                placement: "side",
                parentSessionId: "external",
                sideActivity: activity,
              }
            : {}),
        },
        events: [],
        requests: [],
        history: "observed",
        cursor: 0,
      }
    }
    return {}
  }
  await openCompletion({ ...target, engineId: "acp" })
  client.emitEngineEvent({
    sessionId: "external",
    seq: 1,
    event: {
      seq: 1,
      createdAt: 1,
      event: {
        type: "message.delta",
        turnId: "parent-turn",
        channel: "assistant",
        text: "Parent activity",
      },
    },
  })
  expect(useEngineStore.getState()).toMatchObject({
    engineId: "acp",
    sessionId: "external",
    snapshot: { cursor: 1 },
    error: undefined,
  })
  expect(useWorkspaceStore.getState().tabs).toMatchObject([
    {
      kind: "chat",
      sessionId: "side",
      workspaceSessionId: "external",
      origin: { engineId: "acp" },
    },
  ])
})
