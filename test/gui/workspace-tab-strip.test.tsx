// @vitest-environment happy-dom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import { userEvent } from "@testing-library/user-event"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { WorkspaceTabStrip } from "../../src/gui/components/workspace-tab-strip.tsx"
import { workspaceTabPresentation } from "../../src/gui/components/workspace-views.ts"
import { translators } from "../../src/gui/i18n/messages.ts"
import { textInputDraft } from "../../src/gui/input-draft.ts"
import { useNoticeStore } from "../../src/gui/store/notice-store.ts"
import { useSessionReadStore } from "../../src/gui/store/session-read-store.ts"
import type { WorkspaceTab } from "../../src/gui/store/workspace-store.ts"
import type { ApiSideChatSummary } from "../../src/protocol/application.ts"
import { setTestRendererState } from "../support/renderer-state-fixture.ts"

const chatTab = (
  overrides: Partial<Extract<WorkspaceTab, { kind: "chat" }>> = {},
): Extract<WorkspaceTab, { kind: "chat" }> => ({
  id: "tab-chat",
  kind: "chat",
  sessionId: "side-1",
  sourceSessionId: "parent-1",
  draft: textInputDraft(""),
  excerpts: [],
  ...overrides,
})

const sideChatSummary = (
  overrides: Partial<ApiSideChatSummary> = {},
): ApiSideChatSummary => ({
  id: "side-1",
  rolloutId: "rollout-1",
  running: false,
  title: "Liquidity analysis",
  updatedAt: "2026-10-08T00:00:00Z",
  ...overrides,
})

beforeEach(() => {
  setTestRendererState({ apiBase: "http://127.0.0.1:4100" })
  useSessionReadStore.setState({ readSeqs: {} })
  useNoticeStore.setState({ notices: [] })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

it("replaces the side chat leading icon by status priority and omits the inline menu trigger", () => {
  const baseProps = {
    tabs: [chatTab()],
    activeId: "tab-chat",
    onActivate: vi.fn(),
    onClose: vi.fn(),
    onNewTab: vi.fn(),
  }

  const { rerender } = render(
    <WorkspaceTabStrip
      {...baseProps}
      sideChats={[
        sideChatSummary({
          running: true,
          lastTurnStatus: "failed",
          latestCompletionSeq: 5,
        }),
      ]}
    />,
  )

  const tab = screen.getByRole("tab", { name: /Liquidity analysis/ })
  expect(within(tab).getByRole("img", { name: "Running" })).toBeDefined()
  expect(tab.querySelectorAll(".workspace-tab-leading")).toHaveLength(1)
  expect(tab.querySelectorAll("svg")).toHaveLength(1)
  expect(
    screen.queryByRole("button", { name: /Side chat actions|Tab actions/ }),
  ).toBeNull()

  rerender(
    <WorkspaceTabStrip
      {...baseProps}
      sideChats={[
        sideChatSummary({
          running: false,
          lastTurnStatus: "failed",
          latestCompletionSeq: 5,
        }),
      ]}
    />,
  )
  expect(within(tab).getByRole("img", { name: "Failed" })).toBeDefined()
  expect(within(tab).queryByRole("status", { name: "Unread result" })).toBeNull()
  expect(tab.querySelectorAll("svg")).toHaveLength(1)

  rerender(
    <WorkspaceTabStrip
      {...baseProps}
      sideChats={[
        sideChatSummary({
          running: false,
          lastTurnStatus: "completed",
          latestCompletionSeq: 5,
        }),
      ]}
    />,
  )
  expect(
    within(tab).getByRole("status", { name: "Unread result" }),
  ).toBeDefined()
  expect(tab.querySelectorAll("svg")).toHaveLength(0)

  rerender(
    <WorkspaceTabStrip
      {...baseProps}
      sideChats={[sideChatSummary({ running: false })]}
    />,
  )
  expect(within(tab).queryByRole("img")).toBeNull()
  expect(within(tab).queryByRole("status")).toBeNull()
  expect(tab.querySelectorAll("svg")).toHaveLength(1)
})

it("renders dirty file state as a leading icon badge instead of appending text to the label", () => {
  const fileTab: WorkspaceTab = {
    id: "tab-file",
    kind: "file",
    path: "src/gui/components/workspace-tab-strip.tsx",
    cwd: "/project",
    dirty: true,
  }
  const filesTab: WorkspaceTab = { id: "tab-files", kind: "files" }
  const skillTab: WorkspaceTab = {
    id: "tab-skill",
    kind: "skill",
    path: "/skills/refactor/SKILL.md",
    name: "refactor",
  }

  expect(workspaceTabPresentation(fileTab, translators.en).icon).not.toBe(
    workspaceTabPresentation(filesTab, translators.en).icon,
  )
  expect(workspaceTabPresentation(skillTab, translators.en).icon).not.toBe(
    workspaceTabPresentation(filesTab, translators.en).icon,
  )
  expect(workspaceTabPresentation(fileTab, translators.en).icon).not.toBe(
    workspaceTabPresentation(skillTab, translators.en).icon,
  )

  render(
    <WorkspaceTabStrip
      tabs={[fileTab, filesTab, skillTab]}
      activeId="tab-file"
      onActivate={vi.fn()}
      onClose={vi.fn()}
      onNewTab={vi.fn()}
    />,
  )

  const tab = screen.getByRole("tab", { name: /workspace-tab-strip\.tsx/ })
  const label = tab.querySelector(".workspace-tab-label")
  expect(label?.textContent).toBe("workspace-tab-strip.tsx")
  const badge = within(tab).getByRole("status", { name: "Unsaved changes" })
  expect(badge.closest(".workspace-tab-leading")).not.toBeNull()
})

it("opens a unified context menu for chat, file, and static tabs and supports keyboard invocation", async () => {
  const user = userEvent.setup()
  const writeText = vi.fn().mockResolvedValue(undefined)
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  })

  const onClose = vi.fn()
  const onCloseOthers = vi.fn()
  const onManageChat = vi.fn()
  const runningChat = chatTab({ running: true })
  const fileTab: WorkspaceTab = {
    id: "tab-file",
    kind: "file",
    path: "src/app.ts",
    cwd: "/project",
  }
  const browserTab: WorkspaceTab = {
    id: "tab-browser",
    kind: "browser",
    title: "Docs",
  }

  render(
    <WorkspaceTabStrip
      tabs={[runningChat, fileTab, browserTab]}
      activeId="tab-chat"
      sideChats={[sideChatSummary({ running: true })]}
      onActivate={vi.fn()}
      onClose={onClose}
      onCloseOthers={onCloseOthers}
      onManageChat={onManageChat}
      onNewTab={vi.fn()}
    />,
  )

  const sideTab = screen.getByRole("tab", { name: /Liquidity analysis/ })
  fireEvent.contextMenu(sideTab, { clientX: 120, clientY: 28 })
  const chatMenu = screen.getByRole("menu", { name: "Tab actions" })
  expect(
    within(chatMenu)
      .getByRole("menuitem", { name: "Delete" })
      .hasAttribute("disabled"),
  ).toBe(true)
  await user.click(
    within(chatMenu).getByRole("menuitem", {
      name: "Move to main conversations",
    }),
  )
  expect(onManageChat).toHaveBeenCalledWith("side-1", "promote")
  expect(screen.queryByRole("menu", { name: "Tab actions" })).toBeNull()

  const openFileTab = screen.getByRole("tab", { name: "app.ts" })
  fireEvent.contextMenu(openFileTab, { clientX: 200, clientY: 28 })
  const fileMenu = screen.getByRole("menu", { name: "Tab actions" })
  await user.click(within(fileMenu).getByRole("menuitem", { name: "Copy path" }))
  expect(writeText).toHaveBeenCalledWith("src/app.ts")
  await waitFor(() => {
    expect(useNoticeStore.getState().notices[0]?.message).toBe("Copied path")
  })

  const docsTab = screen.getByRole("tab", { name: "Docs" })
  docsTab.focus()
  await user.keyboard("{Shift>}{F10}{/Shift}")
  const docsMenu = screen.getByRole("menu", { name: "Tab actions" })
  expect(
    within(docsMenu).queryByRole("menuitem", { name: "Copy path" }),
  ).toBeNull()
  await user.keyboard("{Escape}")
  expect(screen.queryByRole("menu", { name: "Tab actions" })).toBeNull()
  expect(document.activeElement).toBe(docsTab)

  fireEvent.contextMenu(docsTab, { clientX: 260, clientY: 28 })
  await user.click(screen.getByRole("menuitem", { name: "Close other tabs" }))
  expect(onCloseOthers).toHaveBeenCalledWith(browserTab)
})

it("disables Close other tabs when only a single tab is open", () => {
  const onlyTab: WorkspaceTab = { id: "tab-files", kind: "files" }
  render(
    <WorkspaceTabStrip
      tabs={[onlyTab]}
      activeId="tab-files"
      onActivate={vi.fn()}
      onClose={vi.fn()}
      onCloseOthers={vi.fn()}
      onNewTab={vi.fn()}
    />,
  )

  fireEvent.contextMenu(screen.getByRole("tab", { name: "Files" }), {
    clientX: 80,
    clientY: 24,
  })
  expect(
    screen
      .getByRole("menuitem", { name: "Close other tabs" })
      .hasAttribute("disabled"),
  ).toBe(true)
})
