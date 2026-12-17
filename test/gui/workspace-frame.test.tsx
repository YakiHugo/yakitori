// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render as renderWithTestingLibrary,
  screen,
  within,
} from "@testing-library/react"
import { userEvent } from "@testing-library/user-event"
import { createRef, type ReactNode } from "react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { setClientState } from "../../src/gui/store/client-state-store.ts"
import type { BrowserPanelProps } from "../../src/gui/components/browser-panel.tsx"
import { Composer } from "../../src/gui/components/composer.tsx"
import { ConversationFind } from "../../src/gui/components/conversation-find.tsx"
import { ModelSelector } from "../../src/gui/components/model-selector.tsx"
import { GoalBar } from "../../src/gui/components/session-goal.tsx"
import { SessionItems } from "../../src/gui/components/sidebar-sessions.tsx"
import { TooltipProvider } from "../../src/gui/components/ui/tooltip.tsx"
import { WorkspaceFrame } from "../../src/gui/components/workspace-frame.tsx"
import { contextSourceAttributes } from "../../src/gui/conversation-context.ts"
import type { SessionStreamHandlers } from "../../src/gui/lib/rpc-client.ts"
import { useEngineStore } from "../../src/gui/store/engine-store.ts"
import {
  useSessionStore,
  useSidebarStore,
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
vi.mock("../../src/gui/components/workspace-files.tsx", () => ({
  WorkspaceFiles: ({ cwd }: { cwd: string }) => <p>Files at {cwd}</p>,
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
const resizeCallbacks = new Set<() => void>()
beforeEach(() => {
  measuredWidth = 1440
  browserSelections.clear()
  resizeCallbacks.clear()
  vi.stubGlobal(
    "ResizeObserver",
    class {
      callback: () => void
      constructor(callback: () => void) {
        this.callback = callback
      }
      observe() {
        resizeCallbacks.add(this.callback)
      }
      unobserve() {}
      disconnect() {
        resizeCallbacks.delete(this.callback)
      }
    },
  )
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

it("opens project actions in a dismissible overview instead of a persistent card", async () => {
  const user = userEvent.setup()
  setTestRendererState({
    selection: { sessionId: "session-two" },
    selectedSession: {
      ...session("session-two", "/project/two"),
      projectId: "project-two",
    },
    projects: [
      project("project-one", "/project/one"),
      project("project-two", "/project/two"),
    ],
  })
  useWorkspaceStore.getState().setSession("session-two")
  useWorkspaceStore.getState().setOpen(false)
  render(
    <WorkspaceFrame>
      <main>
        <button type="button">Conversation action</button>
      </main>
    </WorkspaceFrame>,
  )
  expect(screen.queryByRole("dialog", { name: "Project overview" })).toBeNull()
  await user.click(
    screen.getByRole("button", { name: "Show project overview" }),
  )
  const card = screen.getByRole("dialog", { name: "Project overview" })
  expect(within(card).getByText("project-two")).toBeDefined()
  await user.click(within(card).getByRole("button", { name: "Changes" }))
  expect(screen.getByText("Changes at /project/two")).toBeDefined()
  expect(
    screen.getByRole("tab", { name: "Changes" }).getAttribute("aria-selected"),
  ).toBe("true")
  expect(screen.queryByRole("dialog", { name: "Project overview" })).toBeNull()
  await user.click(screen.getByRole("button", { name: "Hide workspace" }))
  await user.click(
    screen.getByRole("button", { name: "Show project overview" }),
  )
  fireEvent.pointerDown(document.body)
  expect(screen.queryByRole("dialog", { name: "Project overview" })).toBeNull()
  await user.click(
    screen.getByRole("button", { name: "Show project overview" }),
  )
  fireEvent.keyDown(document, { key: "Escape" })
  expect(screen.queryByRole("dialog", { name: "Project overview" })).toBeNull()
  expect(
    document.activeElement ===
      screen.getByRole("button", { name: "Show project overview" }),
  ).toBe(true)
  await user.click(
    screen.getByRole("button", { name: "Show project overview" }),
  )
  await user.tab({ shift: true })
  expect(screen.queryByRole("dialog", { name: "Project overview" })).toBeNull()
  expect(document.activeElement).toBe(
    screen.getByRole("button", { name: "Conversation action" }),
  )
  await user.click(
    screen.getByRole("button", { name: "Show project overview" }),
  )
  await user.click(screen.getByRole("button", { name: "Open project files" }))
  expect(
    screen.getByRole("tab", { name: "Files" }).getAttribute("aria-selected"),
  ).toBe("true")
  expect(screen.getByText("Files at /project/two")).toBeDefined()
  await user.click(
    screen.getByRole("button", { name: "Show project overview" }),
  )
  expect(screen.getByRole("dialog", { name: "Project overview" })).toBeDefined()
  expect(selectWorkspacePresentation(useWorkspaceStore.getState()).open).toBe(
    true,
  )
  expect(
    screen.getByRole("tab", { name: "Files", selected: true }),
  ).toBeDefined()
})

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
    screen.getByRole("dialog", { name: "Discard changes to notes.txt?" }),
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
  expect(
    screen.queryByRole("complementary", { name: "Workspace" }),
  ).toBeNull()
  expect(document.activeElement).toBe(
    screen.getByRole("button", { name: "Show workspace" }),
  )
})

it("restores the collapsed workspace, width, and selected tab after remounting", async () => {
  const user = userEvent.setup()
  const view = render(
    <WorkspaceFrame>
      <main>Conversation</main>
    </WorkspaceFrame>,
  )
  await addView(user, "Files")
  screen.getByRole("separator", { name: "Workspace width" }).focus()
  await user.keyboard("{ArrowLeft}{ArrowLeft}")
  expect(
    screen
      .getByRole("separator", { name: "Workspace width" })
      .getAttribute("aria-valuenow"),
  ).toBe("472")
  await user.keyboard("{Control>}{Shift>}b{/Shift}{/Control}")
  view.unmount()

  render(
    <WorkspaceFrame>
      <main>Conversation</main>
    </WorkspaceFrame>,
  )
  expect(screen.queryByRole("complementary", { name: "Workspace" })).toBeNull()
  expect(screen.getByRole("main").textContent).toBe("Conversation")
  await user.click(screen.getByRole("button", { name: "Show workspace" }))
  expect(
    screen.getByRole("tab", { name: "Files", selected: true }),
  ).toBeDefined()
  expect(screen.getByText("Files at /project/one")).toBeDefined()
  expect(
    screen
      .getByRole("separator", { name: "Workspace width" })
      .getAttribute("aria-valuenow"),
  ).toBe("472")
})

it("resizes from the keyboard and keeps the width within its accessible bounds", async () => {
  const user = userEvent.setup()
  render(
    <WorkspaceFrame>
      <main>Conversation</main>
    </WorkspaceFrame>,
  )
  const handle = screen.getByRole("separator", { name: "Workspace width" })
  handle.focus()
  await user.keyboard("{ArrowLeft>30/}")
  expect(handle.getAttribute("aria-valuenow")).toBe("685")
  await user.keyboard("{ArrowRight}")
  expect(handle.getAttribute("aria-valuenow")).toBe("669")
  await user.keyboard("{ArrowRight>30/}")
  expect(handle.getAttribute("aria-valuenow")).toBe("320")
  await user.keyboard("{ArrowLeft}")
  expect(handle.getAttribute("aria-valuenow")).toBe("336")
  expect(document.activeElement).toBe(handle)
})

it("keeps the saved split proportion when the window resizes and reserves space for the conversation", () => {
  setClientState("workspaceSplit", "0.5")
  measuredWidth = 1275
  render(
    <WorkspaceFrame>
      <main>Conversation</main>
    </WorkspaceFrame>,
  )
  const handle = screen.getByRole("separator", { name: "Workspace width" })
  expect(handle.getAttribute("aria-valuenow")).toBe("500")
  act(() => {
    measuredWidth = 1475
    for (const update of resizeCallbacks) update()
  })
  expect(handle.getAttribute("aria-valuenow")).toBe("600")
  act(() => {
    measuredWidth = 1080
    for (const update of resizeCallbacks) update()
  })
  expect(handle.getAttribute("aria-valuenow")).toBe("325")
  act(() => {
    measuredWidth = 1275
    for (const update of resizeCallbacks) update()
  })
  expect(handle.getAttribute("aria-valuenow")).toBe("500")
})

it("moves tab selection and focus with arrow, Home, and End keys", async () => {
  const user = userEvent.setup()
  render(
    <WorkspaceFrame>
      <main>Conversation</main>
    </WorkspaceFrame>,
  )
  await addView(user, "Files")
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
    expect(screen.getByRole("tabpanel", { name }).textContent).toContain(
      content,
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

it("restores each session's workspace tabs and roots across selection changes", async () => {
  setTestRendererState({
    projects: [
      project("project-one", "/project/one"),
      project("project-two", "/project/two"),
    ],
    selection: { sessionId: "session-one" },
    selectedSession: session("session-one", "/session/one"),
  })
  const user = userEvent.setup()
  render(
    <WorkspaceFrame>
      <main>Conversation</main>
    </WorkspaceFrame>,
  )
  expect(screen.getByText("Changes at /session/one")).toBeDefined()

  act(() => useSidebarStore.setState({ currentProject: "project-two" }))
  expect(screen.getByText("Changes at /session/one")).toBeDefined()
  expect(screen.queryByText("Changes at /project/two")).toBeNull()
  await addView(user, "Files")
  expect(screen.getByText("Files at /session/one")).toBeDefined()

  act(() =>
    useSessionStore.setState({
      selection: { sessionId: "session-two" },
      selectedSession: session("session-two", "/session/two"),
    }),
  )
  expect(
    screen.queryByRole("complementary", { name: "Workspace" }),
  ).toBeNull()
  await user.click(screen.getByRole("button", { name: "Show workspace" }))
  await addView(user, "Changes")
  expect(screen.getByText("Changes at /session/two")).toBeDefined()
  expect(screen.queryByRole("tab", { name: "Files" })).toBeNull()
  expect(screen.queryByText("Files at /session/one")).toBeNull()
  await addView(user, "Browser")
  expect(screen.getByRole("tab", { name: "Browser" })).toBeDefined()

  act(() =>
    useSessionStore.setState({
      selection: { sessionId: "session-one" },
      selectedSession: session("session-one", "/session/one"),
    }),
  )
  expect(
    screen.getByRole("tab", { name: "Files", selected: true }),
  ).toBeDefined()
  expect(screen.queryByRole("tab", { name: "Browser" })).toBeNull()
  expect(screen.getByText("Files at /session/one")).toBeDefined()

  act(() =>
    useSessionStore.setState({ selection: {}, selectedSession: undefined }),
  )
  await user.click(screen.getByRole("button", { name: "Show workspace" }))
  await addView(user, "Changes")
  expect(screen.getByText("Changes at /project/two")).toBeDefined()
  expect(screen.queryByRole("tab", { name: "Files" })).toBeNull()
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
  await addView(user, "Files")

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
  expect(screen.getByText("Files at /session/one")).toBeDefined()
})

it("keeps a hidden skill tab bound to its owning session", () => {
  useSessionStore.setState({
    selection: { sessionId: "session-one" },
    selectedSession: session("session-one", "/session/one"),
    threadId: "draft-one",
    sessionThreadIds: { "session-one": "draft-one" },
  })
  render(
    <WorkspaceFrame>
      <main>Conversation</main>
    </WorkspaceFrame>,
  )
  act(() => useWorkspaceStore.getState().openSkill("review.md", "Review"))
  expect(
    document
      .querySelector("[data-skill-session-id]")
      ?.getAttribute("data-skill-session-id"),
  ).toBe("session-one")

  act(() =>
    useSessionStore.setState({
      selection: { sessionId: "session-two" },
      selectedSession: session("session-two", "/session/two"),
    }),
  )
  expect(
    document
      .querySelector("[data-skill-session-id]")
      ?.getAttribute("data-skill-session-id"),
  ).toBe("session-one")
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
  expect(screen.getByText("Changes at /session/one")).toBeDefined()
  act(() =>
    useSessionStore.setState({
      selection: { sessionId: "session-two" },
    }),
  )
  expect(screen.queryByText("Changes at /session/one")).toBeNull()
  expect(screen.queryByText("Changes at /project/one")).toBeNull()
  expect(
    screen.queryByRole("complementary", { name: "Workspace" }),
  ).toBeNull()
  await user.click(screen.getByRole("button", { name: "Show workspace" }))
  expect(
    (screen.getByRole("button", { name: "Files" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true)
})

it("restores each session's workspace visibility and expansion", async () => {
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
  await user.click(screen.getByRole("button", { name: "Expand workspace" }))
  act(() =>
    useSessionStore.setState({
      selection: { sessionId: "session-two" },
      selectedSession: session("session-two", "/session/two"),
    }),
  )
  expect(screen.getByRole("button", { name: "Show workspace" })).toBeDefined()
  expect(
    selectWorkspacePresentation(useWorkspaceStore.getState()),
  ).toMatchObject({ open: false, expanded: false })
  await user.click(screen.getByRole("button", { name: "Show workspace" }))
  await addView(user, "Files")
  await user.click(screen.getByRole("button", { name: "Hide workspace" }))
  act(() =>
    useSessionStore.setState({
      selection: { sessionId: "session-one" },
      selectedSession: session("session-one", "/session/one"),
    }),
  )
  expect(
    screen.getByRole("button", { name: "Restore workspace size" }),
  ).toBeDefined()
  expect(
    screen.getByRole("tab", { name: "Changes", selected: true }),
  ).toBeDefined()
  act(() =>
    useSessionStore.setState({
      selection: { sessionId: "session-two" },
      selectedSession: session("session-two", "/session/two"),
    }),
  )
  expect(screen.getByRole("button", { name: "Show workspace" })).toBeDefined()
  expect(
    selectWorkspacePresentation(useWorkspaceStore.getState()).expanded,
  ).toBe(false)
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

it("closes the workspace when the last tab closes and resets expansion", async () => {
  const user = userEvent.setup()
  useWorkspaceStore.setState({
    tabs: [],
    presentationBySession: {
      "": { open: false, expanded: false, activeId: undefined },
    },
  })
  render(
    <WorkspaceFrame>
      <main>Conversation</main>
    </WorkspaceFrame>,
  )
  await user.click(screen.getByRole("button", { name: "Show workspace" }))
  expect(screen.getAllByRole("tab")).toEqual([
    screen.getByRole("tab", { name: "New tab", selected: true }),
  ])

  await addView(user, "Browser")
  expect(screen.queryByRole("tab", { name: "New tab" })).toBeNull()
  await user.click(screen.getByRole("button", { name: "Add workspace tab" }))
  const input = screen.getByRole("textbox", {
    name: "Search files or enter a URL",
  })
  expect(document.activeElement).toBe(input)
  await user.type(input, "https://example.com")
  await user.click(screen.getByRole("tab", { name: "Browser" }))
  await user.click(screen.getByRole("tab", { name: "New tab" }))
  expect((input as HTMLInputElement).value).toBe("https://example.com")
  await user.click(screen.getByRole("button", { name: "Close New tab" }))
  expect(screen.queryByRole("tab", { name: "New tab" })).toBeNull()
  expect(
    screen.getByRole("tab", { name: "Browser", selected: true }),
  ).toBeDefined()

  await user.click(screen.getByRole("button", { name: "Expand workspace" }))
  await user.click(screen.getByRole("button", { name: "Close Browser" }))
  expect(
    screen.queryByRole("complementary", { name: "Workspace" }),
  ).toBeNull()
  expect(screen.queryByRole("tab", { name: "New tab" })).toBeNull()
  expect(
    selectWorkspacePresentation(useWorkspaceStore.getState()),
  ).toMatchObject({ open: false, expanded: false, activeId: undefined })
  expect(document.activeElement).toBe(
    screen.getByRole("button", { name: "Show workspace" }),
  )

  await user.click(screen.getByRole("button", { name: "Show workspace" }))
  expect(
    screen.getByRole("button", { name: "Expand workspace" }),
  ).toBeDefined()
  await addView(user, "Browser")
  await user.click(screen.getByRole("button", { name: "Add workspace tab" }))
  await user.click(screen.getByRole("button", { name: "Close Browser" }))
  expect(
    screen.getByRole("tab", { name: "New tab", selected: true }),
  ).toBeDefined()
  await user.click(screen.getByRole("button", { name: "Close New tab" }))
  expect(
    screen.queryByRole("complementary", { name: "Workspace" }),
  ).toBeNull()
  expect(document.activeElement).toBe(
    screen.getByRole("button", { name: "Show workspace" }),
  )

  await user.click(screen.getByRole("button", { name: "Show workspace" }))
  await user.click(screen.getByRole("button", { name: "Expand workspace" }))
  await user.click(screen.getByRole("button", { name: "Close New tab" }))
  expect(
    selectWorkspacePresentation(useWorkspaceStore.getState()),
  ).toMatchObject({ open: false, expanded: false })

  act(() => useWorkspaceStore.getState().openFile("draft.txt", "/project/one"))
  await user.click(screen.getByRole("button", { name: "Change file" }))
  await user.click(screen.getByRole("button", { name: "Close draft.txt" }))
  await user.click(screen.getByRole("button", { name: "Discard changes" }))
  expect(
    screen.queryByRole("complementary", { name: "Workspace" }),
  ).toBeNull()
  expect(document.activeElement).toBe(
    screen.getByRole("button", { name: "Show workspace" }),
  )
})

it("clears the localized unread indicator from the parent, tab and history when the side chat is viewed", async () => {
  vi.spyOn(navigator, "languages", "get").mockReturnValue(["zh-CN"])
  vi.spyOn(document, "hasFocus").mockReturnValue(true)
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible")
  const user = userEvent.setup()
  const parent = session("parent-unread", "/repo")
  const child = {
    ...session("child-unread", "/repo"),
    latestCompletionSeq: 8,
    seq: 8,
    title: "接口约定",
  }
  const summary = {
    id: child.id,
    title: child.title,
    rolloutId: child.rolloutId,
    updatedAt: child.updatedAt,
    latestCompletionSeq: 8,
    running: false,
  }
  setTestRendererState({
    selection: { sessionId: parent.id },
    selectedSession: parent,
    sessionsByProject: {
      "": {
        sessions: [{ ...parent, title: "代码审阅", sideChats: [summary] }],
      },
    },
  })
  rpc.request.mockImplementation(async (method: string) =>
    method === "session/listSideChats"
      ? { sideChats: [summary] }
      : { skills: [] },
  )
  const workspace = useWorkspaceStore.getState()
  workspace.setSession(parent.id)
  workspace.reopenSideChat(parent.id, summary)
  workspace.addTab("launcher")
  render(
    <>
      <SessionItems />
      <WorkspaceFrame>
        <main />
      </WorkspaceFrame>
    </>,
  )
  const history = await screen.findByRole("group", { name: child.title })
  const tab = screen.getByRole("tab", { name: /接口约定/ })
  const sidebar = screen.getByRole("button", { name: "代码审阅" })
  const stream = rpc.openSessionStream.mock.calls.findLast(
    ([id]) => id === child.id,
  )?.[2]
  if (!stream) throw new Error("Missing child stream")
  act(() => stream.onSnapshot({ session: child, completedTurns: [] }))
  for (const surface of [sidebar, tab, history])
    expect(
      within(surface).getByRole("status", { name: "有未读回复" }),
    ).toBeDefined()
  expect(within(history).queryByText("有未读回复")).toBeNull()
  await user.click(tab)
  expect(
    within(sidebar).queryByRole("status", { name: "有未读回复" }),
  ).toBeNull()
  expect(within(tab).queryByRole("status", { name: "有未读回复" })).toBeNull()
  act(() => useUiOverlayStore.getState().openSettings())
  act(() => {
    stream.onSnapshot({
      session: { ...child, latestCompletionSeq: 9, seq: 9 },
      completedTurns: [],
    })
    useSidebarStore.setState({
      sessionsByProject: {
        "": {
          sessions: [
            {
              ...parent,
              title: "代码审阅",
              sideChats: [{ ...summary, latestCompletionSeq: 9 }],
            },
          ],
        },
      },
    })
  })
  expect(
    within(sidebar).getByRole("status", { name: "有未读回复" }),
  ).toBeDefined()
  act(() => useUiOverlayStore.getState().closeSettings())
  expect(
    within(sidebar).queryByRole("status", { name: "有未读回复" }),
  ).toBeNull()
  await user.click(screen.getByRole("tab", { name: "新建标签页" }))
  expect(
    within(screen.getByRole("group", { name: child.title })).queryByRole(
      "status",
      { name: "有未读回复" },
    ),
  ).toBeNull()
})

it("opens views from the launcher and closes only the chosen tab", async () => {
  const user = userEvent.setup()
  render(
    <WorkspaceFrame>
      <main>Conversation</main>
    </WorkspaceFrame>,
  )
  await addView(user, "Files")
  expect(
    screen.getByRole("tab", { name: "Files", selected: true }),
  ).toBeDefined()
  await addView(user, "Side chat")
  expect(
    screen.getByRole("tab", { name: "Side chat", selected: true }),
  ).toBeDefined()
  await user.type(
    screen.getByRole("textbox", { name: "Message side chat" }),
    "Keep this draft",
  )
  await addView(user, "Browser")
  expect(
    screen.getByRole("tab", { name: "Browser", selected: true }),
  ).toBeDefined()

  await user.click(screen.getByRole("button", { name: "Close Files" }))
  expect(screen.queryByRole("tab", { name: "Files" })).toBeNull()
  expect(
    screen.getByRole("tab", { name: "Browser", selected: true }),
  ).toBeDefined()
  expect(screen.getByRole("tab", { name: "Changes" })).toBeDefined()
  await user.click(screen.getByRole("button", { name: "Close Browser" }))
  expect(
    screen.getByRole("tab", { name: "Side chat", selected: true }),
  ).toBeDefined()
  expect(
    (
      screen.getByRole("textbox", {
        name: "Message side chat",
      }) as HTMLTextAreaElement
    ).textContent,
  ).toBe("Keep this draft")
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

it("queues selected text in a side chat draft without sending it", async () => {
  const user = userEvent.setup()
  render(
    <WorkspaceFrame>
      <main>
        <p
          {...contextSourceAttributes({
            kind: "message",
            label: "Assistant message",
            sessionId: "session-source",
            messageId: "answer-source",
          })}
        >
          Consider this explanation.
        </p>
      </main>
    </WorkspaceFrame>,
  )
  const text = screen.getByText("Consider this explanation.")
  const range = document.createRange()
  range.selectNodeContents(text)
  Object.defineProperty(range, "getBoundingClientRect", {
    value: () => ({ left: 100, bottom: 120 }),
  })
  window.getSelection()?.addRange(range)
  fireEvent.pointerUp(text)
  await user.click(screen.getByRole("button", { name: "Ask in side chat" }))
  expect(
    screen.getByRole("tab", { name: "Side chat", selected: true }),
  ).toBeDefined()
  await user.click(
    screen.getByRole("button", {
      name: "1 annotation",
    }),
  )
  expect(
    screen.getByRole("dialog", { name: "Annotations" }).textContent,
  ).toContain("Consider this explanation.")
  expect(useSessionStore.getState().promptExcerpts).toEqual([])
  expect(
    rpc.request.mock.calls.filter(([method]) => method === "session/input"),
  ).toEqual([])
})

it("reuses an idle side discussion after browsing and closes its tab without interrupting the session", async () => {
  const user = userEvent.setup()
  render(
    <WorkspaceFrame>
      <main>Conversation</main>
    </WorkspaceFrame>,
  )
  const excerpt = {
    id: "selection-1",

    text: "First quote",
    source: {
      kind: "file" as const,
      label: "file.ts",
      path: "/project/one/file.ts",
    },
  }
  act(() => {
    useWorkspaceStore.getState().askInSideChat(excerpt)
  })
  await addView(user, "Browser")
  act(() => {
    useWorkspaceStore
      .getState()
      .askInSideChat({ ...excerpt, id: "selection-2", text: "Second quote" })
  })
  expect(screen.getAllByRole("tab", { name: "Side chat" })).toHaveLength(1)
  expect(screen.getByRole("button", { name: "2 annotations" })).toBeDefined()
  await user.click(screen.getByRole("button", { name: "Close Side chat" }))
  expect(screen.queryByRole("tab", { name: "Side chat" })).toBeNull()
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

it("opens a new main excerpt at its source and Escape removes it without changing the side chat", async () => {
  const user = userEvent.setup()
  useWorkspaceStore.getState().addTab("chat")
  render(
    <WorkspaceFrame>
      <main>
        <p
          {...contextSourceAttributes({
            kind: "message",
            label: "Main response",
            sessionId: "main",
            messageId: "response",
          })}
        >
          Main explanation
        </p>
        <Composer />
      </main>
    </WorkspaceFrame>,
  )
  selectQuote(screen.getByText("Main explanation"))
  await user.click(screen.getByRole("button", { name: "Add to chat" }))
  expect(useSessionStore.getState().promptExcerpts).toEqual([
    expect.objectContaining({ text: "Main explanation" }),
  ])
  expect(document.activeElement).toBe(
    screen.getByRole("textbox", { name: "Excerpt comment (optional)" }),
  )
  await user.keyboard("{Escape}")
  expect(useSessionStore.getState().promptExcerpts).toEqual([])
  expect(document.activeElement).toBe(
    screen.getByRole("textbox", { name: "Message the Mate" }),
  )
  expect(
    useWorkspaceStore.getState().tabs.find((tab) => tab.kind === "chat"),
  ).toMatchObject({ excerpts: [] })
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

it("Escape dismisses the selection toolbar without closing a narrow side workspace", () => {
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    value: 1000,
  })
  vi.spyOn(Range.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(100, 100, 120, 20),
  )
  useWorkspaceStore.getState().addTab("chat")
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
  fireEvent.keyDown(document, { key: "Escape" })
  expect(screen.queryByRole("toolbar")).toBeNull()
  expect(selectWorkspacePresentation(useWorkspaceStore.getState()).open).toBe(
    true,
  )
  expect(window.getSelection()?.isCollapsed).toBe(true)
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

it("rebinds native shortcuts to the selected session and releases listeners on unmount", () => {
  const listeners = new Set<(action: "new-side-chat") => void>()
  vi.stubGlobal("yakitoriDesktop", {
    browser: {
      onShowRequest: () => () => {},
      onState: () => () => {},
      claimShow: async () => false,
      completeShow: async () => false,
      onShortcut: (listener: (action: "new-side-chat") => void) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    },
  })
  const view = render(
    <WorkspaceFrame>
      <main>Conversation</main>
    </WorkspaceFrame>,
  )
  try {
    act(() => {
      useSessionStore.setState({ selection: { sessionId: "second" } })
    })
    act(() => {
      for (const listener of listeners) listener("new-side-chat")
    })
    expect(listeners.size).toBe(1)
    expect(
      useWorkspaceStore.getState().tabs.filter((tab) => tab.kind === "chat"),
    ).toMatchObject([
      { workspaceSessionId: "second", sourceSessionId: "second" },
    ])
    view.unmount()
    expect(listeners.size).toBe(0)
    const before = useWorkspaceStore.getState().tabs
    fireEvent.keyDown(window, { key: "t", ctrlKey: true })
    expect(useWorkspaceStore.getState().tabs).toBe(before)
  } finally {
    view.unmount()
    vi.unstubAllGlobals()
  }
})

it("a workspace shortcut leaves the goal draft in one refocusable tab", () => {
  setTestRendererState({
    selection: { sessionId: "session-two" },
    selectedSession: session("session-two", "/project/two"),
  })
  render(<WorkspaceFrame>Conversation</WorkspaceFrame>)
  act(() => useWorkspaceStore.getState().openGoal("edit"))
  const goal = screen.getByRole("textbox", { name: "Goal" })
  expect(document.activeElement).toBe(goal)
  fireEvent.change(goal, { target: { value: "Keep this goal draft" } })
  fireEvent.keyDown(goal, { key: "p", metaKey: true })
  expect(screen.queryByRole("textbox", { name: "Goal" })).toBeNull()
  expect(screen.getByText("Files at /project/two")).toBeTruthy()
  act(() => useWorkspaceStore.getState().openGoal("edit"))
  expect(screen.getAllByRole("tab", { name: "Goal" })).toHaveLength(1)
  const restored = screen.getByRole("textbox", { name: "Goal" })
  expect(restored).toHaveProperty("value", "Keep this goal draft")
  screen.getByRole("tab", { name: "Goal" }).focus()
  act(() => useWorkspaceStore.getState().openGoal("edit"))
  expect(document.activeElement).toBe(
    screen.getByRole("textbox", { name: "Goal" }),
  )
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

it("Escape from goal details restores the previous side chat and its draft", async () => {
  const user = userEvent.setup()
  const main = session("goal-main", "/project/one")
  setTestRendererState({
    selection: { sessionId: main.id },
    selectedSession: {
      ...main,
      goal: {
        id: "goal-1",
        threadId: main.id,
        status: "active",
        objective: "Verify the sidebar",
        tokensUsed: 0,
        timeUsedSeconds: 0,
        createdAt: main.createdAt,
        updatedAt: main.updatedAt,
      },
    },
  })
  render(
    <WorkspaceFrame>
      <GoalBar />
    </WorkspaceFrame>,
  )
  await addView(user, "Side chat")
  const side = screen.getByRole("textbox", { name: "Message side chat" })
  await user.click(side)
  await user.paste("Keep this message")
  await addView(user, "Files")
  await user.click(screen.getByRole("tab", { name: "Side chat" }))
  const trigger = screen.getByRole("button", { name: /Verify the sidebar/ })
  await user.click(trigger)
  expect(screen.getByRole("tab", { name: "Goal", selected: true })).toBeDefined()
  expect(screen.getAllByRole("tab", { name: /Side chat/ })).toHaveLength(1)
  await user.keyboard("{Escape}")
  expect(screen.queryByRole("tab", { name: "Goal" })).toBeNull()
  expect(
    screen.getByRole("tab", { name: "Side chat", selected: true }),
  ).toBeDefined()
  expect(
    screen.getByRole("textbox", { name: "Message side chat" }).textContent,
  ).toBe("Keep this message")
  expect(document.activeElement).toBe(trigger)
})

it("closing a lone goal tab hides the workspace and returns focus to the composer", async () => {
  const user = userEvent.setup()
  useWorkspaceStore.getState().closeTab("changes")
  useWorkspaceStore.getState().setOpen(false)
  setTestRendererState({
    selection: { sessionId: "goal-only" },
    selectedSession: session("goal-only", "/project/one"),
  })
  render(
    <WorkspaceFrame>
      <Composer />
    </WorkspaceFrame>,
  )
  act(() => useWorkspaceStore.getState().openGoal("edit"))
  await user.click(screen.getByRole("button", { name: "Close Goal" }))
  expect(screen.getByRole("button", { name: "Show workspace" })).toBeDefined()
  expect(document.activeElement).toBe(
    screen.getByRole("textbox", { name: "Message the Mate" }),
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

it("Escape dismisses conversation find before a narrow workspace", () => {
  measuredWidth = 799
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    value: measuredWidth,
  })
  const containerRef = createRef<HTMLDivElement>()
  const contentRef = createRef<HTMLDivElement>()
  render(
    <WorkspaceFrame>
      <div ref={containerRef}>
        <ConversationFind
          sessionId="session"
          apiBase="http://api.test"
          scopeId="session"
          containerRef={containerRef}
          contentRef={contentRef}
          onJump={() => {}}
        />
        <div ref={contentRef}>Conversation</div>
      </div>
    </WorkspaceFrame>,
  )
  fireEvent.keyDown(document, { key: "f", ctrlKey: true })
  const search = screen.getByRole("searchbox")
  fireEvent.keyDown(search, { key: "Escape" })
  expect(screen.queryByRole("searchbox")).toBeNull()
  expect(selectWorkspacePresentation(useWorkspaceStore.getState()).open).toBe(
    true,
  )
})

it("omits consumed external history highlights and tones active main and side excerpts separately", () => {
  const rect = new DOMRect(100, 100, 120, 20)
  const rectSpy = vi
    .spyOn(Range.prototype, "getClientRects")
    .mockReturnValue(
      Object.assign([rect], {
        item: (index: number) => (index === 0 ? rect : null),
      }),
    )
  try {
    const source = {
      kind: "message" as const,
      label: "Assistant message",
      sessionId: "engine-session",
      messageId: "answer-1",
    }
    const consumedExcerpt = {
      id: "excerpt_consumed",
      text: "Consumed quote",
      source,
      anchor: { startOffset: 0, endOffset: 14 },
    }
    const mainDraftExcerpt = {
      id: "excerpt_main",
      text: "Main draft",
      source,
      anchor: { startOffset: 16, endOffset: 26 },
    }
    const sideDraftExcerpt = {
      id: "excerpt_side",
      text: "Side draft",
      source,
      anchor: { startOffset: 28, endOffset: 38 },
    }
    rpc.request.mockImplementation(async (method: string) =>
      method === "engineSession/read"
        ? {
            session: {
              id: "engine-session",
              engineId: "codex-acp",
              title: "Engine session",
              cwd: "/project/one",
              createdAt: "2026-12-17T00:00:00Z",
              updatedAt: "2026-12-17T00:00:00Z",
            },
            events: [],
            requests: [],
          }
        : method === "engineSession/list"
          ? { sessions: [] }
          : method === "session/listSideChats"
            ? { sideChats: [] }
            : { skills: [] },
    )
    useEngineStore.setState({
      engineId: "codex-acp",
      sessionId: "engine-session",
      threadId: "engine-thread",
      engines: [
        {
          id: "codex-acp",
          kind: "acp",
          label: "Codex",
          available: true,
          capabilities: {
            resume: true,
            load: true,
            list: true,
            fork: true,
            steer: false,
            queue: false,
            subagents: false,
            prompt: { embeddedContext: true },
          },
        },
      ],
      draft: {
        ...inputParts(""),
        references: [mainDraftExcerpt],
      },
      view: {
        chrome: {
          controls: [],
          commands: [],
          prompt: { embeddedContext: true },
        },
        executionView: {
          entries: [
            {
              kind: "user_input",
              inputId: "input-1",
              at: "2026-12-17T00:00:00Z",
              text: "Already sent",
              content: inputParts("Already sent"),
              contextAttachments: [consumedExcerpt],
            },
          ],
          turnTimings: {},
          pendingQuestionIds: [],
          admittedRequestIds: {},
          lastSeq: 1,
        },
        uncertain: [],
        awaitingAcknowledgement: false,
      } as never,
    })
    useWorkspaceStore.getState().setSession("engine-session")
    useWorkspaceStore
      .getState()
      .askInSideChat(sideDraftExcerpt, "engine-session", undefined, {
        engineId: "codex-acp",
      })
    render(
      <WorkspaceFrame>
        <p {...contextSourceAttributes(source)}>
          Consumed quote. Main draft. Side draft.
        </p>
      </WorkspaceFrame>,
    )
    expect(
      screen.queryByRole("button", { name: "Open excerpt 1 in Annotations" }),
    ).toBeNull()
    const mainMarker = screen.getByRole("button", {
      name: "Open excerpt 1 in engine conversation",
    })
    const sideMarker = screen.getByRole("button", {
      name: "Open excerpt 1 in Side chat",
    })
    expect(mainMarker.getAttribute("data-excerpt-tone")).toBe("main")
    expect(sideMarker.getAttribute("data-excerpt-tone")).toBe("side")
    expect(
      screen
        .getByRole("button", { name: "1 annotation" })
        .closest(".context-excerpts")
        ?.getAttribute("data-excerpt-tone"),
    ).toBe("side")
  } finally {
    rectSpy.mockRestore()
  }
})
