// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render as renderWithTestingLibrary,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import { userEvent } from "@testing-library/user-event"
import type { ReactNode } from "react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { BrowserPanelProps } from "../../src/gui/components/browser-panel.tsx"
import { Composer } from "../../src/gui/components/composer.tsx"
import { ModelSelector } from "../../src/gui/components/model-selector.tsx"
import { TooltipProvider } from "../../src/gui/components/ui/tooltip.tsx"
import { WorkspaceFrame } from "../../src/gui/components/workspace-frame.tsx"
import { contextSourceAttributes } from "../../src/gui/conversation-context.ts"
import type { SessionStreamHandlers } from "../../src/gui/lib/rpc-client.ts"
import { useEngineStore } from "../../src/gui/store/engine-store.ts"
import { usePreferencesStore } from "../../src/gui/store/preferences-store.ts"
import {
  useSessionStore,
  useUiOverlayStore,
} from "../../src/gui/store/renderer-stores.ts"
import { createInitialSessionState } from "../../src/gui/store/session-state.ts"
import {
  selectWorkspacePresentation,
  useWorkspaceStore,
} from "../../src/gui/store/workspace-store.ts"
import type { ApiProject, ApiSessionDetail } from "../../src/server/protocol.ts"
import {
  computerPreviewCatalog,
  computerPreviewFrame,
} from "../fixtures/computer-preview.ts"
import { setTestRendererState } from "../support/renderer-state-fixture.ts"
import { inputParts } from "./input-fixtures.ts"

const browserSelections = vi.hoisted(
  () => new Map<string, BrowserPanelProps["onSelection"]>(),
)

const rpc = vi.hoisted(() => ({
  request: vi.fn(),
  subscribeToSessionActivity: () => () => {},
  subscribeToQueueChanges: () => () => {},
  subscribeToSidebarChanges: () => () => {},
  subscribeToEngineSessionChanges: () => () => {},
  subscribeToElicitationChanges: () => () => {},
  subscribeToEngineSummaries: () => () => {},
  subscribeToComputerStatusChanges: () => () => {},
  openSessionStream: vi.fn(
    (_id: string, _after: number, _handlers: SessionStreamHandlers) => ({
      close() {},
    }),
  ),
}))
vi.mock("../../src/gui/lib/rpc-client.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/gui/lib/rpc-client.ts")>()),
  getAppRpcClient: () => rpc,
}))

vi.mock("../../src/gui/components/sidebar-frame.tsx", () => ({
  SidebarFrame: () => <aside aria-label="Sidebar" className="sidebar-frame" />,
}))
vi.mock("../../src/gui/components/workspace-file-tree.tsx", () => ({
  WorkspaceFileTree: ({ cwd }: { cwd: string }) => <p>Files at {cwd}</p>,
}))
vi.mock("../../src/gui/components/workspace-files.tsx", () => ({
  WorkspaceFilePreview: ({
    path,
    onDirtyChange,
    skillSessionId,
  }: {
    path: string
    onDirtyChange?(dirty: boolean): void
    skillSessionId?: string
  }) => (
    <div data-skill-session-id={skillSessionId}>
      <p>File {path}</p>
      <button type="button" onClick={() => onDirtyChange?.(true)}>
        Change file
      </button>
    </div>
  ),
}))
vi.mock("../../src/gui/components/workspace-changes.tsx", () => ({
  WorkspaceChanges: ({ cwd }: { cwd: string }) => <p>Changes at {cwd}</p>,
}))
vi.mock("../../src/gui/components/browser-panel.tsx", () => ({
  BrowserPanel: ({ tabId, onSelection }: BrowserPanelProps) => {
    browserSelections.set(tabId, onSelection)
    return <input aria-label="Browser address" defaultValue="about:blank" />
  },
}))

function project(id: string, root: string): ApiProject {
  return {
    id,
    name: id,
    roots: [root],
    metadata: {},
    position: 0,
    pinned: false,
    createdAt: 0,
    updatedAt: 0,
  }
}

function session(id: string, workingDirectory: string): ApiSessionDetail {
  return {
    id,
    rolloutId: `rollout_${id}`,
    conversationId: id,
    seq: 1,
    createdAt: "2026-09-19T00:00:00Z",
    updatedAt: "2026-09-19T00:00:00Z",
    workingDirectory,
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
}

let measuredWidth = 1440
beforeEach(() => {
  useEngineStore.setState(useEngineStore.getInitialState(), true)
  usePreferencesStore.setState({ developerTools: true })
  measuredWidth = 1440
  browserSelections.clear()
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      return new DOMRect(
        0,
        0,
        this.classList.contains("workspace-shell")
          ? measuredWidth
          : this.classList.contains("sidebar-frame")
            ? 275
            : 0,
        900,
      )
    },
  )
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    value: 1440,
  })
  localStorage.clear()
  rpc.request
    .mockReset()
    .mockImplementation(async (method: string) =>
      method === "session/listSideChats"
        ? { sideChats: [] }
        : method === "session/sideAnchor"
          ? { rolloutId: "parent", throughSeq: 0 }
          : method === "git/status"
            ? { repository: true, branch: "main", entries: [] }
            : { skills: [] },
    )
  useWorkspaceStore.setState({
    tabs: [{ id: "changes", kind: "changes" }],
    sessionId: undefined,
    presentationBySession: {
      "": { open: true, expanded: false, activeId: "changes" },
    },
  })
  setTestRendererState({
    ...createInitialSessionState(),
    settingsSection: undefined,
    projects: [project("project-one", "/project/one")],
    currentProject: "project-one",
  })
})
afterEach(() => {
  cleanup()
  window.getSelection()?.removeAllRanges()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function render(ui: ReactNode) {
  return renderWithTestingLibrary(ui, { wrapper: TooltipProvider })
}

async function addView(user: ReturnType<typeof userEvent.setup>, name: string) {
  if (!screen.queryByRole("tabpanel", { name: "New tab" }))
    await user.click(screen.getByRole("button", { name: "Add workspace tab" }))
  const launcher = screen.getByRole("tabpanel", { name: "New tab" })
  await user.click(within(launcher).getByRole("button", { name }))
}

it("keeps a dirty file tab until its edits are explicitly discarded", async () => {
  const user = userEvent.setup()
  useWorkspaceStore.getState().openFile("notes.txt", "/project/one")
  render(
    <WorkspaceFrame>
      <main>Conversation</main>
    </WorkspaceFrame>,
  )
  await user.click(screen.getByRole("button", { name: "Change file" }))
  await user.click(screen.getByRole("button", { name: "Close notes.txt" }))
  expect(
    await screen.findByRole("dialog", {
      name: "Discard changes to notes.txt?",
    }),
  ).toBeDefined()
  await user.click(screen.getByRole("button", { name: "Keep editing" }))
  expect(screen.getByRole("tab", { name: /notes.txt/ })).toBeDefined()
  await user.click(screen.getByRole("button", { name: "Close notes.txt" }))
  await user.click(screen.getByRole("button", { name: "Discard changes" }))
  expect(screen.queryByRole("tab", { name: /notes.txt/ })).toBeNull()
  expect(
    screen.getByRole("tab", { name: "Changes", selected: true }),
  ).toBeDefined()
  await user.click(screen.getByRole("button", { name: "Close Changes" }))
  expect(screen.queryByRole("complementary", { name: "Workspace" })).toBeNull()
  expect(document.activeElement).toBe(
    screen.getByRole("button", { name: "Show workspace" }),
  )
})

it("closes clean other tabs and prompts before discarding dirty file tabs", async () => {
  const user = userEvent.setup()
  useWorkspaceStore.getState().addTab("files")
  useWorkspaceStore.getState().openFile("notes.txt", "/project/one")
  render(
    <WorkspaceFrame>
      <main>Conversation</main>
    </WorkspaceFrame>,
  )
  await user.click(screen.getByRole("button", { name: "Change file" }))
  const changesTab = screen.getByRole("tab", { name: "Changes" })
  fireEvent.contextMenu(changesTab, { clientX: 80, clientY: 20 })
  await user.click(screen.getByRole("menuitem", { name: "Close other tabs" }))

  expect(screen.queryByRole("tab", { name: "Files" })).toBeNull()
  expect(
    screen.getByRole("tab", { name: "Changes", selected: true }),
  ).toBeDefined()
  expect(
    await screen.findByRole("dialog", {
      name: "Discard changes to notes.txt?",
    }),
  ).toBeDefined()
  await user.click(screen.getByRole("button", { name: "Keep editing" }))
  expect(screen.getByRole("tab", { name: /notes\.txt/ })).toBeDefined()
})

it("moves tab selection and focus with arrow, Home, and End keys", async () => {
  const user = userEvent.setup()
  render(
    <WorkspaceFrame>
      <main>Conversation</main>
    </WorkspaceFrame>,
  )
  await addView(user, "Project files")
  await addView(user, "Computer")
  screen.getByRole("tab", { name: "Changes" }).focus()

  for (const [key, name, content] of [
    ["{ArrowRight}", "Files", "Files at /project/one"],
    ["{ArrowRight}", "Computer", "Computer use"],
    ["{ArrowRight}", "Changes", "Changes at /project/one"],
    ["{ArrowLeft}", "Computer", "Computer use"],
    ["{Home}", "Changes", "Changes at /project/one"],
    ["{End}", "Computer", "Computer use"],
  ] as const) {
    await user.keyboard(key)
    const selected = screen.getByRole("tab", { name, selected: true })
    expect(document.activeElement).toBe(selected)
    expect(selected.tabIndex).toBe(0)
    await waitFor(() =>
      expect(screen.getByRole("tabpanel", { name }).textContent).toContain(
        content,
      ),
    )
    expect(
      screen
        .getAllByRole("tab", { selected: false })
        .every((tab) => tab.tabIndex === -1),
    ).toBe(true)
  }
})

it("releases a live preview while settings cover the selected computer tab", async () => {
  rpc.request.mockImplementation(async (method: string) => {
    if (method === "computer/status")
      return {
        available: true,
        connected: true,
        permissions: { accessibility: true, screenRecording: true },
      }
    if (method === "computer/preview/catalog") return computerPreviewCatalog
    if (method === "computer/preview/capture") return computerPreviewFrame()
    return {}
  })
  useWorkspaceStore.getState().addTab("computer")
  render(
    <WorkspaceFrame>
      <main />
    </WorkspaceFrame>,
  )
  await screen.findByText("Owned fixture window")
  fireEvent.click(screen.getByRole("button", { name: "Start preview" }))
  await screen.findByRole("img", { name: "Live computer preview" })
  const capture = rpc.request.mock.calls.find(
    ([method]) => method === "computer/preview/capture",
  )
  act(() => useUiOverlayStore.getState().openSettings())
  expect(rpc.request).toHaveBeenCalledWith("computer/preview/stop", {
    viewerId: capture?.[1].viewerId,
  })
  act(() => useUiOverlayStore.getState().closeSettings())
  await screen.findByRole("img", { name: "Live computer preview" })
})

it("keeps the draft workspace and scope identity through session promotion", async () => {
  useSessionStore.setState({
    threadId: "draft-one",
    newSessionThreadId: "draft-next",
  })
  const user = userEvent.setup()
  render(
    <WorkspaceFrame>
      <main>Conversation</main>
    </WorkspaceFrame>,
  )
  await addView(user, "Project files")

  act(() =>
    useSessionStore.setState({
      selection: { sessionId: "session-one" },
      selectedSession: session("session-one", "/session/one"),
      sessionThreadIds: { "session-one": "draft-one" },
    }),
  )

  expect(useSessionStore.getState().threadId).toBe("draft-one")
  expect(useWorkspaceStore.getState().sessionId).toBe("draft-one")
  expect(
    screen.getByRole("tab", { name: "Files", selected: true }),
  ).toBeDefined()
  expect(await screen.findByText("Files at /session/one")).toBeDefined()
})

it("does not show the previous session's root while the next session hydrates", async () => {
  const user = userEvent.setup()
  useSessionStore.setState({
    selection: { sessionId: "session-one" },
    selectedSession: session("session-one", "/session/one"),
  })
  render(
    <WorkspaceFrame>
      <main>Conversation</main>
    </WorkspaceFrame>,
  )
  expect(await screen.findByText("Changes at /session/one")).toBeDefined()
  act(() =>
    useSessionStore.setState({
      selection: { sessionId: "session-two" },
    }),
  )
  expect(screen.queryByText("Changes at /session/one")).toBeNull()
  expect(screen.queryByText("Changes at /project/one")).toBeNull()
  expect(screen.queryByRole("complementary", { name: "Workspace" })).toBeNull()
  await user.click(screen.getByRole("button", { name: "Show workspace" }))
  expect(
    (screen.getByRole("button", { name: "Project files" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true)
})

it("hides file and side chat tabs from other sessions and restores their drafts", async () => {
  useSessionStore.setState({
    selection: { sessionId: "session-one" },
    selectedSession: session("session-one", "/session/one"),
  })
  const user = userEvent.setup()
  render(
    <WorkspaceFrame>
      <main>Conversation</main>
    </WorkspaceFrame>,
  )
  act(() => useWorkspaceStore.getState().openFile("work.ts", "/session/one"))
  expect(screen.getByText("File work.ts")).toBeDefined()
  await addView(user, "Side chat")
  await user.type(
    screen.getByRole("textbox", { name: "Message side chat" }),
    "Session one draft",
  )
  act(() =>
    useSessionStore.setState({
      selection: { sessionId: "session-two" },
      selectedSession: session("session-two", "/session/two"),
    }),
  )
  expect(screen.queryByRole("tab", { name: "work.ts" })).toBeNull()
  expect(screen.queryByRole("tab", { name: "Side chat" })).toBeNull()
  expect(
    screen.queryByRole("textbox", { name: "Message side chat" }),
  ).toBeNull()
  act(() =>
    useSessionStore.setState({
      selection: { sessionId: "session-one" },
      selectedSession: session("session-one", "/session/one"),
    }),
  )
  expect(
    screen.getByRole("tab", { name: "Side chat", selected: true }),
  ).toBeDefined()
  expect(
    screen.getByRole("textbox", { name: "Message side chat" }).textContent,
  ).toBe("Session one draft")
  expect(screen.getByRole("tab", { name: "work.ts" })).toBeDefined()
})

it("keeps loaded tab content and side chat drafts while switching views and collapsing", async () => {
  const user = userEvent.setup()
  render(
    <WorkspaceFrame>
      <main>Conversation</main>
    </WorkspaceFrame>,
  )
  await addView(user, "Browser")
  const address = screen.getByRole("textbox", { name: "Browser address" })
  await user.clear(address)
  await user.type(address, "https://example.com/research")
  await addView(user, "Side chat")
  await user.type(
    screen.getByRole("textbox", { name: "Message side chat" }),
    "A question in progress",
  )
  await user.click(screen.getByRole("button", { name: "Hide workspace" }))
  expect(
    screen.queryByRole("textbox", { name: "Message side chat" }),
  ).toBeNull()
  await user.click(screen.getByRole("button", { name: "Show workspace" }))
  expect(
    (
      screen.getByRole("textbox", {
        name: "Message side chat",
      }) as HTMLTextAreaElement
    ).textContent,
  ).toBe("A question in progress")
  await user.click(screen.getByRole("tab", { name: "Browser" }))
  expect(
    (
      screen.getByRole("textbox", {
        name: "Browser address",
      }) as HTMLInputElement
    ).value,
  ).toBe("https://example.com/research")
  await user.click(screen.getByRole("tab", { name: "Side chat" }))
  expect(
    (
      screen.getByRole("textbox", {
        name: "Message side chat",
      }) as HTMLTextAreaElement
    ).textContent,
  ).toBe("A question in progress")
})

function selectQuote(element: HTMLElement) {
  const range = document.createRange()
  range.selectNodeContents(element)
  window.getSelection()?.removeAllRanges()
  window.getSelection()?.addRange(range)
  fireEvent.pointerUp(element)
}

it("attaches side excerpts immediately and edits their comments without changing the main draft", async () => {
  const user = userEvent.setup()
  const rect = new DOMRect(100, 100, 120, 20)
  vi.spyOn(Range.prototype, "getBoundingClientRect").mockReturnValue(rect)
  vi.spyOn(Range.prototype, "getClientRects").mockReturnValue(
    Object.assign([rect], { item: () => rect }),
  )
  rpc.openSessionStream.mockImplementation((id, _after, handlers) => {
    queueMicrotask(() =>
      handlers.onSnapshot({
        session: session(id, "/project/one"),
        completedTurns: [
          {
            turnId: "turn",
            completionSeq: 2,
            completedAt: "2026-01-01T00:00:01Z",
            outcome: "completed",
            activityCount: 0,
            events: [
              {
                id: "event",
                version: 1,
                seq: 1,
                sessionId: id,
                createdAt: "2026-01-01T00:00:00Z",
                type: "item.completed",
                data: {
                  turnId: "turn",
                  item: {
                    type: "agent_message",
                    itemId: "response",
                    content: [{ type: "text", text: "Side explanation" }],
                  },
                },
              },
            ],
          },
        ],
      }),
    )
    return { close() {} }
  })
  useSessionStore.setState({ promptDraft: inputParts("Keep main draft") })
  const tabId = useWorkspaceStore.getState().addTab("chat", "parent")
  useWorkspaceStore.getState().bindSideChat(tabId, "side-source")
  render(
    <WorkspaceFrame>
      <main>
        <Composer />
      </main>
    </WorkspaceFrame>,
  )
  const response = await screen.findByText("Side explanation")
  const mainDraft = useSessionStore.getState().promptDraft
  selectQuote(response)
  await user.click(screen.getByRole("button", { name: "Add to chat" }))
  const side = () =>
    useWorkspaceStore.getState().tabs.find((tab) => tab.id === tabId)
  expect(side()).toMatchObject({
    excerpts: [
      expect.objectContaining({
        text: "Side explanation",
        source: {
          kind: "message",
          label: "Assistant message",
          sessionId: "side-source",
          messageId: "response",
        },
      }),
    ],
  })
  expect(document.activeElement).toBe(
    screen.getByRole("textbox", { name: "Excerpt comment (optional)" }),
  )
  await user.type(
    screen.getByRole("textbox", { name: "Excerpt comment (optional)" }),
    "A note",
  )
  await user.click(screen.getByRole("button", { name: "Save comment" }))
  expect(side()).toMatchObject({
    excerpts: [expect.objectContaining({ comment: "A note" })],
  })
  expect(useSessionStore.getState().promptDraft).toEqual(mainDraft)
  expect(useSessionStore.getState().promptExcerpts).toEqual([])
  // Source session IDs belong to the server; navigation resolves the owning local tab.
  act(() => {
    useSessionStore.getState().addPromptExcerpt({
      id: "main-copy",
      text: "Side explanation",
      source: {
        kind: "message",
        label: "Saved side source",
        sessionId: "side-source",
        messageId: "response",
      },
    })
    useWorkspaceStore.getState().addTab("browser")
  })
  await user.click(screen.getByRole("button", { name: "1 annotation" }))
  await user.click(
    screen.getByRole("button", { name: "Go to source for excerpt 1" }),
  )
  expect(
    selectWorkspacePresentation(useWorkspaceStore.getState()).activeId,
  ).toBe(tabId)
  act(() => useSessionStore.getState().removePromptExcerpt("main-copy"))
  await user.click(screen.getByRole("button", { name: "1 annotation" }))
  await user.click(screen.getByRole("button", { name: "Remove excerpt 1" }))
  expect(side()).toMatchObject({ excerpts: [] })
  selectQuote(response)
  await user.click(screen.getByRole("button", { name: "Ask in side chat" }))
  expect(
    selectWorkspacePresentation(useWorkspaceStore.getState()).activeId,
  ).not.toBe(tabId)
  expect(
    rpc.request.mock.calls.filter(([method]) => method === "session/input"),
  ).toEqual([])
})

it("dismisses a selection on tab changes and does not recapture hidden side text", async () => {
  const user = userEvent.setup()
  vi.spyOn(Range.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(100, 100, 120, 20),
  )
  render(
    <WorkspaceFrame>
      <p
        {...contextSourceAttributes({
          kind: "message",
          label: "Main",
          sessionId: "main",
          messageId: "response",
        })}
      >
        Quote
      </p>
    </WorkspaceFrame>,
  )
  selectQuote(screen.getByText("Quote"))
  expect(screen.getByRole("toolbar")).toBeDefined()
  act(() => {
    useWorkspaceStore.getState().addTab("chat")
  })
  expect(screen.queryByRole("toolbar")).toBeNull()
  await user.click(screen.getByRole("textbox", { name: "Message side chat" }))
  expect(screen.queryByRole("toolbar")).toBeNull()
  expect(useSessionStore.getState().promptExcerpts).toEqual([])
})

it("ignores delayed native selections after tab or session changes and accepts only the active browser", () => {
  const browserId = useWorkspaceStore.getState().addTab("browser")
  render(
    <WorkspaceFrame>
      <Composer />
    </WorkspaceFrame>,
  )
  const callback = browserSelections.get(browserId)
  if (!callback) throw new Error("Missing browser selection callback")
  const selection = {
    action: "add" as const,
    text: "Browser quote",
    title: "Page",
    url: "https://example.com",
  }
  act(() => callback(selection))
  expect(useSessionStore.getState().promptExcerpts).toEqual([
    expect.objectContaining({ text: "Browser quote" }),
  ])
  expect(document.activeElement).toBe(
    screen.getByRole("textbox", { name: "Message the Mate" }),
  )
  act(() => {
    useWorkspaceStore.getState().addTab("chat")
  })
  act(() => {
    callback(selection)
    callback({ ...selection, action: "chat" })
  })
  expect(useSessionStore.getState().promptExcerpts).toHaveLength(1)
  expect(
    useWorkspaceStore.getState().tabs.find((tab) => tab.kind === "chat"),
  ).toMatchObject({ excerpts: [] })
  act(() => {
    useSessionStore.setState({
      selection: { sessionId: "other" },
      promptExcerpts: [],
    })
  })
  act(() => {
    callback(selection)
    callback({ ...selection, action: "chat" })
  })
  expect(useSessionStore.getState().promptExcerpts).toEqual([])
  expect(
    useWorkspaceStore.getState().tabs.filter((tab) => tab.kind === "chat"),
  ).toHaveLength(1)
  expect(
    useWorkspaceStore.getState().tabs.find((tab) => tab.kind === "chat"),
  ).toMatchObject({ excerpts: [] })
})

it("keeps the goal draft in its native thread across conversation and engine switches", () => {
  const select = (id: string) =>
    setTestRendererState({
      selection: { sessionId: id },
      selectedSession: session(id, "/project/one"),
    })
  select("goal-origin")
  render(<WorkspaceFrame>Conversation</WorkspaceFrame>)
  act(() => useWorkspaceStore.getState().openGoal("edit"))
  fireEvent.change(screen.getByRole("textbox", { name: "Goal" }), {
    target: { value: "Native draft" },
  })
  act(() => select("goal-other"))
  expect(screen.queryByRole("tab", { name: "Goal" })).toBeNull()
  act(() => select("goal-origin"))
  act(() => useEngineStore.setState({ engineId: "external" }))
  try {
    expect(screen.queryByRole("tab", { name: "Goal" })).toBeNull()
    expect(screen.queryByRole("textbox", { name: "Goal" })).toBeNull()
  } finally {
    act(() => useEngineStore.setState({ engineId: undefined }))
  }
  expect(screen.getByRole("textbox", { name: "Goal" })).toHaveProperty(
    "value",
    "Native draft",
  )
})

it("Escape closes the model picker before a narrow workspace and ignores key repeats", async () => {
  measuredWidth = 799
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    value: measuredWidth,
  })
  render(
    <WorkspaceFrame>
      <ModelSelector />
    </WorkspaceFrame>,
  )
  const picker = screen.getByRole("button", { name: "Select model and effort" })
  fireEvent.click(picker)
  expect(picker.getAttribute("aria-expanded")).toBe("true")
  for (const detail of [
    { isComposing: true },
    { keyCode: 229 },
    { repeat: true },
    { ctrlKey: true },
    { shiftKey: true },
    { altKey: true },
    { metaKey: true },
  ]) {
    fireEvent.keyDown(picker, { key: "Escape", ...detail })
    expect(picker.getAttribute("aria-expanded")).toBe("true")
    expect(selectWorkspacePresentation(useWorkspaceStore.getState()).open).toBe(
      true,
    )
  }
  fireEvent.keyDown(picker, { key: "Escape" })
  expect(picker.getAttribute("aria-expanded")).toBe("false")
  expect(selectWorkspacePresentation(useWorkspaceStore.getState()).open).toBe(
    true,
  )
  fireEvent.keyDown(picker, { key: "Escape", repeat: true })
  expect(selectWorkspacePresentation(useWorkspaceStore.getState()).open).toBe(
    true,
  )
  fireEvent.keyDown(picker, { key: "Escape" })
  expect(selectWorkspacePresentation(useWorkspaceStore.getState()).open).toBe(
    false,
  )
})
