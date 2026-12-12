// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react"
import { userEvent } from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ThreadGoal } from "../../src/core/goal.ts"
import { UserMessageCell } from "../../src/gui/components/cells/user-message-cell.tsx"
import { GoalBar, GoalPanel } from "../../src/gui/components/session-goal.tsx"
import { reviewerForGoal } from "../../src/gui/lib/goal-reviewer.ts"
import { ApiRequestError } from "../../src/gui/lib/rpc-client.ts"
import {
  initialEngineState,
  useEngineStore,
} from "../../src/gui/store/engine-store.ts"
import {
  useProvidersStore,
  useSessionStore,
} from "../../src/gui/store/renderer-stores.ts"
import { clearThreadScopes } from "../../src/gui/store/thread-scope-store.ts"
import { useWorkspaceStore } from "../../src/gui/store/workspace-store.ts"
import type {
  ApiSessionDetail,
  ApiSetGoalRequest,
} from "../../src/server/protocol.ts"
import { setTestRendererState } from "../support/renderer-state-fixture.ts"
import { FakeRpcClient } from "./fake-rpc-client.ts"
import { reviewEngine } from "./goal-fixtures.ts"
import { inputParts } from "./input-fixtures.ts"

const fakeRef = vi.hoisted(() => ({
  current: undefined as unknown as FakeRpcClient,
}))
vi.mock("../../src/gui/lib/rpc-client.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/gui/lib/rpc-client.ts")>()),
  getAppRpcClient: () => fakeRef.current,
}))

const goal: ThreadGoal = {
  id: "goal_1",
  threadId: "session_1",
  objective: "Ship the feature",
  status: "active",
  tokensUsed: 500,
  timeUsedSeconds: 8,
  createdAt: "2026-10-01T00:00:00.000Z",
  updatedAt: "2026-10-01T00:00:00.000Z",
}
const session: ApiSessionDetail = {
  id: "session_1",
  rolloutId: "rollout_1",
  conversationId: "conversation_1",
  seq: 1,
  createdAt: goal.createdAt,
  updatedAt: goal.updatedAt,
  goal,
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
}

beforeEach(() => {
  localStorage.clear()
  clearThreadScopes()
  useWorkspaceStore.setState(useWorkspaceStore.getInitialState())
  useEngineStore.setState(initialEngineState)
  useProvidersStore.setState({ providers: [] })
  fakeRef.current = new FakeRpcClient()
  useSessionStore.setState({
    selection: { sessionId: session.id },
    selectedSession: session,
  })
  fakeRef.current.respond = (method, params) => {
    if (method === "goal/clear") return { goal: null }
    if (method !== "goal/set") throw new Error(`Unexpected request: ${method}`)
    const input = params as ApiSetGoalRequest
    const previous = useSessionStore.getState().selectedSession?.goal ?? goal
    const { tokenBudget: _tokenBudget, ...base } = previous
    return {
      goal: {
        ...base,
        ...(input.reviewer ? { reviewer: input.reviewer } : {}),
        objective: input.objective ?? previous.objective,
        status: input.status ?? previous.status,
        ...(typeof input.inputId === "string"
          ? { inputId: input.inputId }
          : {}),
        ...(input.tokenBudget === null
          ? {}
          : { tokenBudget: input.tokenBudget ?? previous.tokenBudget }),
      },
    }
  }
})
afterEach(cleanup)

function GoalEditor() {
  return <GoalPanel mode="edit" revision={1} />
}

async function choose(
  user: ReturnType<typeof userEvent.setup>,
  label: string,
  choice: string,
) {
  await user.click(screen.getByRole("combobox", { name: label }))
  await user.click(await screen.findByRole("option", { name: choice }))
}

it("keeps review routing separate from chat preferences and remembers only a successful save", async () => {
  const user = userEvent.setup()
  const apiBase = useSessionStore.getState().apiBase
  const chat = { provider: "chat", model: "normal" }
  useSessionStore.setState({ modelSelections: { [session.id]: chat } })
  useProvidersStore.setState({
    providers: [
      {
        name: "review",
        models: [
          {
            id: "inspector",
            instructionProfileId: "test",
            efforts: ["low", "high"],
            speeds: ["fast"],
          },
        ],
      },
    ],
  })
  const respond = fakeRef.current.respond
  let rejected = true
  fakeRef.current.respond = (method, params) => {
    if (method === "model/preview")
      return { available: true, efforts: ["low", "high"] }
    if (method === "goal/set" && rejected)
      throw new ApiRequestError("rejected", "invalid_input")
    return respond(method, params)
  }
  render(<GoalEditor />)
  await choose(user, "Review engine", "Yakitori")
  await choose(user, "Review model", "inspector")
  await choose(user, "Reasoning effort", "High")
  const save = screen.getByRole("button", { name: "Save" })
  await waitFor(() => expect(save).toHaveProperty("disabled", false))
  await user.click(save)
  expect(reviewerForGoal(apiBase, undefined)).toEqual({ kind: "self" })
  rejected = false
  await user.click(save)
  const reviewer = {
    kind: "native",
    selection: { provider: "review", model: "inspector", effort: "high" },
  }
  await waitFor(() =>
    expect(reviewerForGoal(apiBase, undefined)).toEqual(reviewer),
  )
  expect(fakeRef.current.requestsFor("goal/set")[1]?.params).toMatchObject({
    reviewer,
  })
  expect(useSessionStore.getState().modelSelections[session.id]).toEqual(chat)
  expect(fakeRef.current.requestsFor("userPreference/write")).toHaveLength(0)
  const { goal: _goal, ...fresh } = session
  act(() =>
    useSessionStore.setState({
      selection: { sessionId: "session_2" },
      selectedSession: { ...fresh, id: "session_2" },
    }),
  )
  expect(
    screen.getByRole("combobox", { name: "Review model" }).textContent,
  ).toContain("inspector")
  act(() =>
    useSessionStore.setState({
      selection: { sessionId: session.id },
      selectedSession: session,
    }),
  )
  expect(
    screen.getByRole("combobox", { name: "Review engine" }).textContent,
  ).toContain("Self")
})

it("keeps an unavailable review route visible and prevents a silent downgrade when editing a goal", async () => {
  const user = userEvent.setup()
  const selection = { provider: "provider", model: "reviewer", effort: "high" }
  useProvidersStore.setState({
    providers: [
      {
        name: "provider",
        models: [
          {
            id: "reviewer",
            instructionProfileId: "test",
            efforts: ["low", "high"],
          },
        ],
      },
    ],
  })
  useSessionStore.setState({
    selectedSession: {
      ...session,
      goal: { ...goal, reviewer: { kind: "native", selection } },
    },
  })
  fakeRef.current.respond = (method) => {
    if (method !== "model/preview") throw new Error(method)
    return {
      available: false,
      efforts: ["low"],
      rejections: [{ message: "High effort requires another account." }],
    }
  }
  render(<GoalEditor />)
  expect((await screen.findByRole("alert")).textContent).toContain(
    "requires another account",
  )
  expect(
    screen.getByRole("combobox", { name: "Reasoning effort" }).textContent,
  ).toContain("high")
  await user.type(screen.getByRole("textbox", { name: "Goal" }), " again")
  expect(screen.getByRole("button", { name: "Save" })).toHaveProperty(
    "disabled",
    true,
  )
  expect(fakeRef.current.requestsFor("goal/set")).toHaveLength(0)
})

it("uses the ACP model's effort choices and refuses a missing saved option without changing engines", async () => {
  const user = userEvent.setup()
  useEngineStore.setState({ engines: [reviewEngine] })
  render(<GoalEditor />)
  await choose(user, "Review engine", reviewEngine.label)
  const notice =
    /will receive the goal, execution results, and relevant workspace evidence/
  expect(screen.getByText(notice)).toBeDefined()
  await choose(user, "Review model", "Base")
  expect(
    screen.queryByRole("combobox", { name: "Reasoning effort" }),
  ).toBeNull()
  await choose(user, "Review model", "Deep")
  await choose(user, "Reasoning effort", "Thorough")
  await user.click(screen.getByRole("button", { name: "Save" }))
  expect(fakeRef.current.requestsFor("goal/set")[0]?.params).toMatchObject({
    reviewer: {
      kind: "acp",
      engineId: "external",
      model: { configId: "model-id", value: "deep", explicit: true },
      effort: { configId: "budget", value: "large", explicit: true },
    },
  })
  expect(useEngineStore.getState().engineId).toBeUndefined()
  expect(useEngineStore.getState().enginePreferences).toEqual({})
  act(() =>
    useEngineStore.setState({
      engines: [
        {
          ...reviewEngine,
          catalog: { ...reviewEngine.catalog, modelOptions: {} },
        },
      ],
    }),
  )
  await user.type(screen.getByRole("textbox", { name: "Goal" }), " again")
  expect(screen.getByRole("alert").textContent).toContain("unavailable")
  expect(screen.getByRole("button", { name: "Save" })).toHaveProperty(
    "disabled",
    true,
  )
  await choose(user, "Review engine", "Self (follow this conversation)")
  expect(screen.queryByText(notice)).toBeNull()
  await user.click(screen.getByRole("button", { name: "Save" }))
  expect(
    reviewerForGoal(useSessionStore.getState().apiBase, undefined),
  ).toEqual({ kind: "self" })
})

describe("session goal", () => {
  it("marks the originating goal message without offering a goal action", () => {
    useSessionStore.setState({
      selectedSession: { ...session, goal: { ...goal, inputId: "input_1" } },
    })
    render(
      <UserMessageCell
        entry={{
          kind: "user_input",
          inputId: "input_1",
          text: goal.objective,
          at: goal.createdAt,
          content: inputParts(goal.objective),
        }}
        queued={false}
      />,
    )
    expect(screen.getByText("Sent as goal")).toBeDefined()
    expect(screen.queryByRole("button", { name: "Set as goal" })).toBeNull()
  })

  it("pauses, resumes, and clears using server goal operations", async () => {
    const user = userEvent.setup()
    render(<GoalBar />)
    // The server's execution time remains authoritative even with an old timestamp.
    expect(screen.getByText("8s")).toBeDefined()
    await user.click(screen.getByRole("button", { name: "Pause goal" }))
    expect(screen.getByText("Paused goal")).toBeDefined()
    await user.click(screen.getByRole("button", { name: "Resume goal" }))
    expect(screen.getByText("Pursuing goal")).toBeDefined()
    expect(
      fakeRef.current.requestsFor("goal/set").map((request) => request.params),
    ).toEqual([
      { sessionId: session.id, status: "paused" },
      { sessionId: session.id, status: "active" },
    ])
    await user.click(screen.getByRole("button", { name: "Clear goal" }))
    expect(useWorkspaceStore.getState().tabs).toHaveLength(0)
    expect(screen.queryByText(goal.objective)).toBeNull()
    expect(fakeRef.current.requestsFor("goal/clear")[0]?.params).toEqual({
      sessionId: session.id,
    })
  })

  it.each([
    "blocked",
    "usage_limited",
    "budget_limited",
  ] as const)("shows the allowed control for %s", (status) => {
    useSessionStore.setState({
      selectedSession: {
        ...session,
        goal: { ...goal, status, tokenBudget: 1000 },
      },
    })
    render(<GoalBar />)
    expect(screen.getByText("500 / 1,000 tokens")).toBeDefined()
    expect(screen.queryByRole("button", { name: "Resume goal" }) !== null).toBe(
      status === "blocked" || status === "usage_limited",
    )
  })

  it("hides a completed goal when opening a session", () => {
    useSessionStore.setState({
      selectedSession: { ...session, goal: { ...goal, status: "complete" } },
    })
    render(<GoalBar />)
    expect(screen.queryByRole("region", { name: "Session goal" })).toBeNull()
  })

  it("hides the bar on completion and keeps the goal available in the editor", () => {
    render(
      <>
        <GoalBar />
        <GoalEditor />
      </>,
    )
    expect(screen.getByRole("region", { name: "Session goal" })).toBeDefined()
    act(() =>
      useSessionStore.setState({
        selectedSession: { ...session, goal: { ...goal, status: "complete" } },
      }),
    )
    expect(screen.queryByRole("region", { name: "Session goal" })).toBeNull()
    expect(screen.getByRole("textbox", { name: "Goal" })).toHaveProperty(
      "value",
      goal.objective,
    )
    expect(fakeRef.current.requestsFor("goal/clear")).toHaveLength(0)
  })

  it("sets an explicit token budget and removes it when the editor is blank", async () => {
    const user = userEvent.setup()
    render(<GoalEditor />)
    const input = screen.getByRole("spinbutton", {
      name: "Token budget (optional)",
    })
    await user.type(input, "1000")
    await user.click(screen.getByRole("button", { name: "Save" }))
    expect(fakeRef.current.requestsFor("goal/set")[0]?.params).toEqual({
      sessionId: session.id,
      objective: goal.objective,
      tokenBudget: 1000,
    })
    await user.clear(input)
    await user.click(screen.getByRole("button", { name: "Save" }))
    expect(fakeRef.current.requestsFor("goal/set")[1]?.params).toEqual({
      sessionId: session.id,
      objective: goal.objective,
      tokenBudget: null,
    })
  })

  it("preserves unsaved edits when live accounting arrives and omits an unchanged budget", async () => {
    const user = userEvent.setup()
    render(<GoalEditor />)
    await user.type(
      screen.getByRole("textbox", { name: "Goal" }),
      " and test it",
    )
    act(() =>
      useSessionStore.setState({
        selectedSession: { ...session, goal: { ...goal, tokensUsed: 800 } },
      }),
    )
    expect(
      (screen.getByRole("textbox", { name: "Goal" }) as HTMLTextAreaElement)
        .value,
    ).toBe("Ship the feature and test it")
    await user.click(screen.getByRole("button", { name: "Save" }))
    expect(fakeRef.current.requestsFor("goal/set")[0]?.params).toEqual({
      sessionId: session.id,
      objective: "Ship the feature and test it",
    })
  })
})

it("keeps goal saves scoped to their conversation while the editor switches sessions", async () => {
  const pending: ((value: unknown) => void)[] = []
  fakeRef.current.respond = (method) => {
    if (method !== "goal/set") throw new Error(method)
    return new Promise((resolve) => pending.push(resolve))
  }
  render(<GoalEditor />)
  fireEvent.change(screen.getByRole("textbox", { name: "Goal" }), {
    target: { value: "Save first goal" },
  })
  fireEvent.click(screen.getByRole("button", { name: "Save" }))
  act(() =>
    useSessionStore.setState({
      selection: { sessionId: "session_2" },
      selectedSession: {
        ...session,
        id: "session_2",
        goal: { ...goal, threadId: "session_2", objective: "Second goal" },
      },
    }),
  )
  fireEvent.change(screen.getByRole("textbox", { name: "Goal" }), {
    target: { value: "Save second goal" },
  })
  expect(screen.getByRole("button", { name: "Save" })).toHaveProperty(
    "disabled",
    false,
  )
  fireEvent.click(screen.getByRole("button", { name: "Save" }))
  expect(
    fakeRef.current.requestsFor("goal/set").map((request) => request.params),
  ).toEqual([
    { sessionId: "session_1", objective: "Save first goal" },
    { sessionId: "session_2", objective: "Save second goal" },
  ])
  await act(async () =>
    pending[0]?.({ goal: { ...goal, objective: "Save first goal" } }),
  )
  expect(screen.getByRole("button", { name: "Save" })).toHaveProperty(
    "disabled",
    true,
  )
  expect(screen.getByRole("textbox", { name: "Goal" })).toHaveProperty(
    "value",
    "Save second goal",
  )
  await act(async () =>
    pending[1]?.({
      goal: { ...goal, threadId: "session_2", objective: "Save second goal" },
    }),
  )
  fireEvent.change(screen.getByRole("textbox", { name: "Goal" }), {
    target: { value: "Third edit" },
  })
  expect(screen.getByRole("button", { name: "Save" })).toHaveProperty(
    "disabled",
    false,
  )
})

it("does not mark a superseded goal write as the saved draft", async () => {
  setTestRendererState({
    loadSidebar: async () => {},
    loadProviders: async () => {},
    loadProjects: async () => {},
    loadSessions: async () => false,
  })
  await useSessionStore.getState().boot()
  let finish: ((value: unknown) => void) | undefined
  fakeRef.current.respond = (method) => {
    if (method !== "goal/set") throw new Error(method)
    return new Promise((resolve) => {
      finish = resolve
    })
  }
  render(<GoalEditor />)
  fireEvent.change(screen.getByRole("textbox", { name: "Goal" }), {
    target: { value: "My pending change" },
  })
  fireEvent.click(screen.getByRole("button", { name: "Save" }))
  act(() =>
    fakeRef.current.emitGoalChanged({
      sessionId: session.id,
      goal: { ...goal, objective: "New authoritative goal" },
    }),
  )
  await act(async () =>
    finish?.({ goal: { ...goal, objective: "My pending change" } }),
  )
  expect(useSessionStore.getState().selectedSession?.goal?.objective).toBe(
    "New authoritative goal",
  )
  expect(screen.getByRole("textbox", { name: "Goal" })).toHaveProperty(
    "value",
    "My pending change",
  )
  expect(screen.getByRole("button", { name: "Save" })).toHaveProperty(
    "disabled",
    false,
  )
  fireEvent.click(screen.getByRole("button", { name: "Revert" }))
  expect(screen.getByRole("textbox", { name: "Goal" })).toHaveProperty(
    "value",
    "New authoritative goal",
  )
})

it.each([
  "00100",
  "100.0",
  "1e2",
])("successful numeric budget %s is clean after canonical server save", async (budget) => {
  render(<GoalEditor />)
  fireEvent.change(
    screen.getByRole("spinbutton", { name: "Token budget (optional)" }),
    { target: { value: budget } },
  )
  await act(async () =>
    fireEvent.click(screen.getByRole("button", { name: "Save" })),
  )
  expect(useSessionStore.getState().selectedSession?.goal?.tokenBudget).toBe(
    100,
  )
  expect(screen.getByRole("button", { name: "Save" })).toHaveProperty(
    "disabled",
    true,
  )
  expect(screen.getByRole("button", { name: "Revert" })).toHaveProperty(
    "disabled",
    true,
  )
})
