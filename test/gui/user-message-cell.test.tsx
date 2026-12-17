// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react"
import { userEvent } from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { UserMessageCell } from "../../src/gui/components/cells/user-message-cell.tsx"
import { Transcript } from "../../src/gui/components/transcript.tsx"
import { createExecutionViewState } from "../../src/gui/execution-view.ts"
import {
  defaultPreferences,
  usePreferencesStore,
} from "../../src/gui/store/preferences-store.ts"
import { useSessionStore } from "../../src/gui/store/renderer-stores.ts"
import { createInitialSessionState } from "../../src/gui/store/session-state.ts"
import {
  selectWorkspacePresentation,
  useWorkspaceStore,
} from "../../src/gui/store/workspace-store.ts"
import {
  createEventEnvelope,
  EventType,
  InputRole,
} from "../../src/kernel/events.ts"
import type {
  ApiRevertSessionResponse,
  ApiSessionDetail,
} from "../../src/server/protocol.ts"
import { inputFixture } from "../fixtures/user-input.ts"
import { FakeRpcClient } from "./fake-rpc-client.ts"
import { inputParts } from "./input-fixtures.ts"
import { pastePrompt } from "./prompt-editor-helpers.ts"

const fakeRef = vi.hoisted(() => ({
  current: undefined as unknown as FakeRpcClient,
}))

vi.mock("../../src/gui/lib/rpc-client.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/gui/lib/rpc-client.ts")>()),
  getAppRpcClient: () => fakeRef.current,
}))

beforeEach(() => {
  fakeRef.current = new FakeRpcClient()
  useSessionStore.setState(createInitialSessionState())
  usePreferencesStore.setState(defaultPreferences)
})

afterEach(() => {
  cleanup()
})

const entry = {
  kind: "user_input" as const,
  inputId: "input_1",
  text: "Original request",
  at: "2026-08-17T00:00:00.000Z",
  content: inputParts("Original request"),
}

describe("attachments", () => {
  const image = {
    name: "screenshot.png",
    mediaType: "image/png" as const,
    detail: "high" as const,
    sizeBytes: 9,
    file: {
      rolloutId: "session_1",
      path: "attachments/staging/draft_1/1.png",
    },
  }

  it("opens and closes an image attachment preview", async () => {
    const user = userEvent.setup()
    render(
      <UserMessageCell
        entry={{ ...entry, content: inputParts("Original request", [image]) }}
        queued={false}
      />,
    )

    await user.click(
      screen.getByRole("button", { name: "Preview screenshot.png" }),
    )
    expect(
      screen.getByRole("dialog", { name: "Preview screenshot.png" }),
    ).toBeDefined()
    await user.click(screen.getByRole("button", { name: "Close preview" }))
    expect(screen.queryByRole("dialog")).toBeNull()
  })

  it("replaces a failed thumbnail's loading indicator with an unavailable state", () => {
    render(
      <UserMessageCell
        entry={{ ...entry, content: inputParts("Original request", [image]) }}
        queued={false}
      />,
    )
    expect(
      screen.getByRole("status", { name: "Loading screenshot.png" }),
    ).toBeDefined()
    fireEvent.error(screen.getByRole("img", { name: "screenshot.png" }))
    expect(screen.queryByRole("status")).toBeNull()
    expect(screen.getByText("Preview unavailable")).toBeDefined()
    expect(
      screen.getByRole("button", { name: "Preview screenshot.png" }),
    ).toBeDefined()
  })

  it("groups saved excerpts with read-only original feedback", async () => {
    const user = userEvent.setup()
    render(
      <UserMessageCell
        entry={{
          ...entry,
          contextAttachments: [
            {
              id: "excerpt_1",

              text: "The original source excerpt.",
              source: {
                kind: "file",
                label: "notes.md",
                path: "/workspace/notes.md",
              },
            },
            {
              id: "excerpt_2",

              text: "A previous response.",
              comment: "Please check this.",
              source: {
                sessionId: "session_1",
                messageId: "response_1",
                kind: "message",
                label: "Assistant message",
              },
              anchor: { startOffset: 0, endOffset: 20 },
            },
          ],
        }}
        queued={false}
      />,
    )
    await user.click(screen.getByRole("button", { name: "2 annotations" }))
    const popover = screen.getByRole("dialog", { name: "Annotations" })
    expect(popover.textContent).toContain("A previous response.")
    expect(within(popover).getAllByRole("listitem")).toHaveLength(2)
    expect(popover.textContent).toContain("Please check this.")
    expect(screen.queryByRole("textbox")).toBeNull()
  })
})

describe("skill mentions", () => {
  it("renders trailing skill mentions as chips and strips them from the text", () => {
    render(
      <UserMessageCell
        entry={{
          ...entry,
          text: "Use this please [$Template Creator](/repo/.agents/skills/template/SKILL.md)",
          content: inputParts(
            "Use this please [$Template Creator](/repo/.agents/skills/template/SKILL.md)",
          ),
        }}
        queued={false}
      />,
    )

    expect(screen.getByText("$Template Creator")).toBeDefined()
    expect(screen.getByText("Use this please")).toBeDefined()
    expect(screen.queryByText(/SKILL\.md/)).toBeNull()
  })

  it("opens the same skill preview from an admitted message", async () => {
    useWorkspaceStore.getState().setSession("session_1")
    render(
      <UserMessageCell
        entry={{
          ...entry,
          text: "Use [$Review](/repo/.agents/skills/review/SKILL.md)",
          content: inputParts(
            "Use [$Review](/repo/.agents/skills/review/SKILL.md)",
          ),
        }}
        queued={false}
      />,
    )
    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: "View Review skill" }))
    expect(
      useWorkspaceStore
        .getState()
        .tabs.find(
          (tab) =>
            tab.id ===
            selectWorkspacePresentation(useWorkspaceStore.getState()).activeId,
        ),
    ).toMatchObject({
      kind: "skill",
      name: "Review",
      path: "/repo/.agents/skills/review/SKILL.md",
      workspaceSessionId: "session_1",
    })
  })

  it("renders side-chat and browser-tab mentions as clickable chips that reopen their workspace targets", async () => {
    const user = userEvent.setup()
    useWorkspaceStore.setState({
      sessionId: "session_1",
      presentationBySession: {
        "": { open: false, expanded: false, activeId: undefined },
        session_1: { open: false, expanded: false, activeId: undefined },
      },
      tabs: [],
    })
    const text =
      "Use [@Cache root cause](yakitori://side-chat/side_cache) and [@ACP Spec](yakitori://browser-tab/tab_acp?url=https%3A%2F%2Fagentclientprotocol.com)"
    render(
      <UserMessageCell
        entry={{
          ...entry,
          text,
          content: inputParts(text),
        }}
        queued={false}
      />,
    )
    await user.click(
      screen.getByRole("button", { name: "Open side chat Cache root cause" }),
    )
    expect(
      useWorkspaceStore
        .getState()
        .tabs.find(
          (tab) =>
            tab.id ===
            selectWorkspacePresentation(useWorkspaceStore.getState()).activeId,
        ),
    ).toMatchObject({
      kind: "chat",
      sessionId: "side_cache",
      title: "Cache root cause",
    })

    await user.click(
      screen.getByRole("button", { name: "Open browser tab ACP Spec" }),
    )
    expect(
      useWorkspaceStore
        .getState()
        .tabs.find(
          (tab) =>
            tab.id ===
            selectWorkspacePresentation(useWorkspaceStore.getState()).activeId,
        ),
    ).toMatchObject({
      kind: "browser",
      initialUrl: "https://agentclientprotocol.com",
    })
  })
})

describe("user message revert actions", () => {
  it("offers only copy and edit actions below a message", () => {
    render(<UserMessageCell entry={entry} queued={false} />)
    expect(
      screen
        .getAllByRole("button")
        .map((button) => button.getAttribute("aria-label")),
    ).toEqual(["Copy message", "Edit & resubmit"])
  })

  it("honors the configured send shortcut while editing a message", async () => {
    const user = userEvent.setup()
    const revertSession = vi.fn(async () => {})
    usePreferencesStore.setState({ sendShortcut: "mod-enter" })
    useSessionStore.setState({ revertSession })
    render(<UserMessageCell entry={entry} queued={false} />)
    await user.click(screen.getByRole("button", { name: "Edit & resubmit" }))
    await user.keyboard("{Enter}")
    expect(revertSession).not.toHaveBeenCalled()
    await user.keyboard("{Control>}{Enter}{/Control}")
    expect(revertSession).toHaveBeenCalledWith(
      "input_1",
      "edit",
      inputFixture(inputParts("Original request")),
    )
  })
  it("edits and resubmits the message in the same session", async () => {
    const user = userEvent.setup()
    const revertSession = vi.fn(async () => {})
    useSessionStore.setState({ revertSession })
    render(<UserMessageCell entry={entry} queued={false} />)

    await user.click(screen.getByRole("button", { name: "Edit & resubmit" }))
    const editor = screen.getByRole("textbox", { name: "Edit message" })
    await pastePrompt(editor, "Replacement request", true)
    await user.click(screen.getByRole("button", { name: "Send" }))

    expect(revertSession).toHaveBeenCalledWith(
      "input_1",
      "edit",
      inputFixture(inputParts("Replacement request")),
    )
  })

  it("disables revert actions and edit controls while the session is busy", async () => {
    const user = userEvent.setup()
    const revertSession = vi.fn(async () => {})
    useSessionStore.setState({ busy: true, revertSession })
    render(<UserMessageCell entry={entry} queued={false} />)

    expect(
      screen.getByRole("button", { name: "Edit & resubmit" }),
    ).toHaveProperty("disabled", true)
    expect(screen.getByRole("button", { name: "Copy message" })).toHaveProperty(
      "disabled",
      false,
    )

    act(() => useSessionStore.setState({ busy: false }))
    await user.click(screen.getByRole("button", { name: "Edit & resubmit" }))
    act(() => useSessionStore.setState({ busy: true }))

    expect(
      screen
        .getByRole("textbox", { name: "Edit message" })
        .getAttribute("aria-disabled"),
    ).toBe("true")
    expect(screen.getByRole("button", { name: "Send" })).toHaveProperty(
      "disabled",
      true,
    )
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveProperty(
      "disabled",
      true,
    )
    await user.keyboard("{Enter}")
    expect(revertSession).not.toHaveBeenCalled()
  })

  it("blocks submitting an emptied edit unless attachments remain", async () => {
    const user = userEvent.setup()
    const revertSession = vi.fn(async () => {})
    useSessionStore.setState({ revertSession })
    render(<UserMessageCell entry={entry} queued={false} />)

    await user.click(screen.getByRole("button", { name: "Edit & resubmit" }))
    const editor = screen.getByRole("textbox", { name: "Edit message" })
    await pastePrompt(editor, " ", true)

    expect(screen.getByRole("button", { name: "Send" })).toHaveProperty(
      "disabled",
      true,
    )
    await user.keyboard("{Enter}")
    expect(revertSession).not.toHaveBeenCalled()
  })
})

it("edits in place, cancels with Escape and preserves skill mentions when sending", async () => {
  const user = userEvent.setup()
  const revertSession = vi.fn(async () => {})
  useSessionStore.setState({ revertSession })
  render(
    <UserMessageCell
      entry={{
        ...entry,
        text: "Original request [$review](/skills/review/SKILL.md)",
        content: inputParts(
          "Original request [$review](/skills/review/SKILL.md)",
        ),
      }}
      queued={false}
    />,
  )
  await user.click(screen.getByRole("button", { name: "Edit & resubmit" }))
  let editor = screen.getByRole("textbox", { name: "Edit message" })
  expect(document.activeElement).toBe(editor)
  expect(editor.textContent).toBe("Original request review")
  await user.keyboard("{Escape}")
  expect(screen.getByText("Original request")).toBeDefined()
  expect(revertSession).not.toHaveBeenCalled()
  await user.click(screen.getByRole("button", { name: "Edit & resubmit" }))
  editor = screen.getByRole("textbox", { name: "Edit message" })
  await pastePrompt(
    editor,
    "Updated request [$review](/skills/review/SKILL.md)",
    true,
  )
  await user.keyboard("{Enter}")
  expect(revertSession).toHaveBeenCalledWith(
    "input_1",
    "edit",
    inputFixture(
      inputParts("Updated request [$review](/skills/review/SKILL.md)"),
    ),
  )
})

it("keeps the edited draft until replacement history is activated in the same session", async () => {
  const user = userEvent.setup()
  const source: ApiSessionDetail = {
    id: "session_source",
    rolloutId: "rollout_source",
    conversationId: "conversation_source",
    seq: 2,
    createdAt: entry.at,
    updatedAt: entry.at,
    pendingInputs: [],
    pendingPermissions: [],
    counts: {
      inputs: 1,
      pendingInputs: 0,
      turns: 0,
      items: 0,
      permissions: 0,
      tools: 0,
    },
  }
  let completeRevert!: (response: ApiRevertSessionResponse) => void
  const response = new Promise<ApiRevertSessionResponse>((resolve) => {
    completeRevert = resolve
  })
  const replacement: ApiSessionDetail = {
    ...source,
    rolloutId: "rollout_replacement",
    seq: 3,
  }
  fakeRef.current.respond = (method) => {
    if (method === "session/revert") return response
    if (method === "skill/list") return { skills: [] }
    if (method === "workbench/list") return { sessions: [replacement] }
    throw new Error(`Unexpected RPC: ${method}`)
  }
  useSessionStore.setState({
    apiBase: "http://api.test",
    selection: { sessionId: source.id },
    selectedSession: source,
    execution: { ...createExecutionViewState(source), entries: [entry] },
  })
  render(<Transcript />)
  await user.click(screen.getByRole("button", { name: "Edit & resubmit" }))
  await pastePrompt(
    screen.getByRole("textbox", { name: "Edit message" }),
    "Keep this draft",
    true,
  )
  await user.keyboard("{Enter}")
  expect(fakeRef.current.requestsFor("session/revert")).toEqual([
    {
      method: "session/revert",
      params: {
        sessionId: "session_source",
        atInputId: "input_1",
        reason: "edit",
        content: inputFixture(inputParts("Keep this draft")),
      },
    },
  ])
  expect(useSessionStore.getState().selection.sessionId).toBe("session_source")
  expect(screen.getByRole("textbox", { name: "Edit message" })).toHaveProperty(
    "textContent",
    "Keep this draft",
  )
  await act(async () => {
    completeRevert({
      session: replacement,
      historyEndSeqExclusive: 2,
    })
    await response
    await Promise.resolve()
    fakeRef.current.streams.at(-1)?.emitSnapshot({
      session: replacement,
      events: [
        createEventEnvelope({
          sessionId: source.id,
          seq: 2,
          event: {
            type: EventType.InputAdmitted,
            data: {
              requestId: "request_replacement",
              inputId: "input_replacement",
              role: InputRole.User,
              content: inputFixture(inputParts("Keep this draft")),
              parentInputId: "input_1",
            },
          },
        }),
      ],
    })
  })
  expect(useSessionStore.getState().selection.sessionId).toBe("session_source")
  expect(screen.queryByRole("textbox", { name: "Edit message" })).toBeNull()
  expect(screen.getByText("Keep this draft", { selector: "p" })).toBeDefined()
  expect(screen.queryByText("Original request")).toBeNull()
  expect(useSessionStore.getState().message).toBeUndefined()
})
