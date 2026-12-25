import "./setup-store-environment.ts"
import { beforeEach, expect, it, vi } from "vitest"
import { selectWorkspacePresentation } from "../../src/gui/store/workspace-store.ts"

beforeEach(() => {
  localStorage.clear()
  vi.resetModules()
})

it("keeps user and project config drafts separate from unallocated chat tabs", async () => {
  const { settingsWorkspaceId, useWorkspaceStore } = await import(
    "../../src/gui/store/workspace-store.ts"
  )
  const store = useWorkspaceStore.getState()
  const presentation = () =>
    selectWorkspacePresentation(useWorkspaceStore.getState())
  const chat = store.addTab("chat")
  store.setExpanded(true)
  store.setSession(settingsWorkspaceId)
  expect(presentation().open).toBe(false)
  store.openConfigFile()
  const user = presentation().activeId
  store.openConfigFile("/repo", "project")
  const project = presentation().activeId
  if (!project) throw new Error("Expected an active project configuration")
  expect(project).not.toBe(user)
  store.setFileDirty(project, true)
  store.setExpanded(true)
  store.setOpen(false)
  store.openConfigFile()
  expect(presentation()).toMatchObject({
    activeId: user,
    expanded: false,
    open: true,
  })
  store.setSession(undefined)
  expect(presentation()).toMatchObject({
    activeId: chat,
    expanded: true,
    open: true,
  })
  store.setSession(settingsWorkspaceId)
  store.openConfigFile("/repo", "project")
  expect(presentation().activeId).toBe(project)
  expect(useWorkspaceStore.getState().tabs).toHaveLength(3)
  expect(
    useWorkspaceStore.getState().tabs.find((tab) => tab.id === project),
  ).toMatchObject({ dirty: true, kind: "config" })
})

it("keeps file and browser tabs in their opening session and closes the panel when emptied", async () => {
  const { useWorkspaceStore } = await import(
    "../../src/gui/store/workspace-store.ts"
  )
  const store = useWorkspaceStore.getState()
  store.setSession("session-one")
  store.openFile("notes.ts", "/repo")
  store.openBrowser("https://example.com")
  const first = useWorkspaceStore.getState()
  expect(
    first.tabs
      .filter((tab) => tab.workspaceSessionId === "session-one")
      .map((tab) => tab.kind),
  ).toEqual(["file", "browser"])

  first.setSession("session-two")
  expect(selectWorkspacePresentation(useWorkspaceStore.getState())).toEqual({
    open: false,
    expanded: false,
    activeId: undefined,
  })
  expect(
    useWorkspaceStore
      .getState()
      .tabs.filter((tab) => tab.workspaceSessionId === "session-two")
      .map((tab) => tab.kind),
  ).toEqual([])
  useWorkspaceStore.getState().openFile("notes.ts", "/repo")
  expect(
    useWorkspaceStore.getState().tabs.filter((tab) => tab.kind === "file"),
  ).toHaveLength(2)

  useWorkspaceStore.getState().setSession("session-one")
  expect(
    selectWorkspacePresentation(useWorkspaceStore.getState()).activeId,
  ).toBe(selectWorkspacePresentation(first).activeId)
  useWorkspaceStore.getState().setExpanded(true)
  for (const tab of useWorkspaceStore
    .getState()
    .tabs.filter((entry) => entry.workspaceSessionId === "session-one")) {
    useWorkspaceStore.getState().closeTab(tab.id)
  }
  expect(selectWorkspacePresentation(useWorkspaceStore.getState())).toEqual({
    open: false,
    expanded: false,
    activeId: undefined,
    goalReturn: undefined,
  })
  useWorkspaceStore.getState().setSession("session-two")
  useWorkspaceStore.getState().setSession("session-one")
  expect(
    selectWorkspacePresentation(useWorkspaceStore.getState()),
  ).toMatchObject({
    open: false,
    expanded: false,
    activeId: undefined,
  })
  expect(
    useWorkspaceStore
      .getState()
      .tabs.filter((tab) => tab.workspaceSessionId === "session-one"),
  ).toEqual([])
})

it("restores each session's pane and active tab after switching, including agent sizing", async () => {
  const { useWorkspaceStore } = await import(
    "../../src/gui/store/workspace-store.ts"
  )
  const store = useWorkspaceStore.getState()
  store.setSession("session-one")
  const firstTab = store.addTab("files")
  store.setExpanded(true)
  store.setSession("session-two")
  const secondTab = store.addTab("computer")
  store.openAgents("session-two")
  expect(
    selectWorkspacePresentation(useWorkspaceStore.getState()),
  ).toMatchObject({
    open: true,
    expanded: false,
  })
  store.setOpen(false)

  store.setSession("session-one")
  expect(
    selectWorkspacePresentation(useWorkspaceStore.getState()),
  ).toMatchObject({
    open: true,
    expanded: true,
    activeId: firstTab,
  })
  store.setSession("session-two")
  expect(
    selectWorkspacePresentation(useWorkspaceStore.getState()),
  ).toMatchObject({
    open: false,
    expanded: false,
  })
  store.activate(secondTab)
  expect(
    selectWorkspacePresentation(useWorkspaceStore.getState()).activeId,
  ).toBe(secondTab)
  expect(localStorage.getItem("yakitori.workspaceTab")).toBeNull()
})

it("removes a deleted session's workspace tabs and leaves other sessions intact", async () => {
  const { useWorkspaceStore } = await import(
    "../../src/gui/store/workspace-store.ts"
  )
  const store = useWorkspaceStore.getState()
  store.setSession("parent")
  store.addTab("chat", "parent")
  store.openFile("unsaved.ts", "/repo")
  store.setSession("other")
  const otherTab = store.addTab("files")
  store.removeSession("parent")
  expect(
    useWorkspaceStore
      .getState()
      .tabs.some((tab) => tab.workspaceSessionId === "parent"),
  ).toBe(false)
  expect(
    selectWorkspacePresentation(useWorkspaceStore.getState()).activeId,
  ).toBe(otherTab)

  store.removeSession("other")
  expect(useWorkspaceStore.getState().sessionId).toBeUndefined()
  expect(
    useWorkspaceStore
      .getState()
      .tabs.every((tab) => tab.workspaceSessionId === undefined),
  ).toBe(true)
  store.setSession("parent")
  expect(
    useWorkspaceStore
      .getState()
      .tabs.filter((tab) => tab.workspaceSessionId === "parent")
      .map((tab) => tab.kind),
  ).toEqual([])
})

it("repairs an inactive session's selection without changing the active session", async () => {
  const { useWorkspaceStore } = await import(
    "../../src/gui/store/workspace-store.ts"
  )
  const store = useWorkspaceStore.getState()
  store.setSession("first")
  const fallback = store.addTab("files")
  const removed = store.addTab("browser")
  store.setSession("second")
  const second = store.addTab("computer")
  store.closeTab(removed)
  expect(
    selectWorkspacePresentation(useWorkspaceStore.getState()).activeId,
  ).toBe(second)
  store.setSession("first")
  expect(
    selectWorkspacePresentation(useWorkspaceStore.getState()).activeId,
  ).toBe(fallback)
  expect(
    useWorkspaceStore.getState().tabs.some((tab) => tab.id === removed),
  ).toBe(false)
})

it("cannot activate or add excerpts to a tab owned by another session", async () => {
  const { useWorkspaceStore } = await import(
    "../../src/gui/store/workspace-store.ts"
  )
  const store = useWorkspaceStore.getState()
  store.setSession("first")
  const first = store.addTab("chat", "first")
  store.setSession("second")
  const second = store.addTab("chat", "second")
  store.activate(first)
  store.addChatExcerpt(first, {
    id: "quote",

    text: "Text",
    source: {
      sessionId: "session_1",
      messageId: "response_1",
      kind: "message",
      label: "Response",
    },
  })
  expect(
    selectWorkspacePresentation(useWorkspaceStore.getState()).activeId,
  ).toBe(second)
  expect(
    useWorkspaceStore.getState().tabs.find((tab) => tab.id === first),
  ).toMatchObject({ excerpts: [] })
})

it("reuses a previously running side chat once its background turn ends", async () => {
  const { useWorkspaceStore } = await import(
    "../../src/gui/store/workspace-store.ts"
  )
  const store = useWorkspaceStore.getState()
  store.setSession("first")
  const first = store.reopenSideChat("first", {
    id: "child",
    rolloutId: "rollout",
    running: true,
    updatedAt: "2026-11-01",
  })
  const excerpt = {
    id: "quote",
    text: "Context",
    source: { kind: "file" as const, label: "File", path: "/repo/file.ts" },
  }
  store.askInSideChat(excerpt, "first")
  const second = selectWorkspacePresentation(
    useWorkspaceStore.getState(),
  ).activeId
  expect(second).not.toBe(first)
  if (second) store.closeTab(second)
  store.setSession("second")
  store.setChatRunning(first, false)
  expect(
    selectWorkspacePresentation(useWorkspaceStore.getState()).activeId,
  ).toBeUndefined()
  store.setSession("first")
  store.askInSideChat(excerpt, "first")
  expect(
    selectWorkspacePresentation(useWorkspaceStore.getState()).activeId,
  ).toBe(first)
  expect(
    useWorkspaceStore.getState().tabs.find((tab) => tab.id === first),
  ).toMatchObject({ excerpts: [excerpt] })
})

it("edits and removes an excerpt only in the named side draft", async () => {
  const { useWorkspaceStore } = await import(
    "../../src/gui/store/workspace-store.ts"
  )
  const store = useWorkspaceStore.getState()
  store.setSession("parent")
  const first = store.addTab("chat", "parent")
  const second = store.addTab("chat", "parent")
  const excerpt = {
    id: "shared_source",
    text: "Original",
    source: { kind: "file" as const, label: "File", path: "/repo/file.ts" },
  }
  store.addChatExcerpt(first, excerpt)
  store.addChatExcerpt(second, excerpt)
  store.updateChatExcerpt(first, { ...excerpt, comment: "First only" })
  expect(
    useWorkspaceStore.getState().tabs.find((tab) => tab.id === second),
  ).toMatchObject({ excerpts: [excerpt] })
  store.removeChatExcerpt(first, excerpt.id)
  expect(
    useWorkspaceStore.getState().tabs.find((tab) => tab.id === first),
  ).toMatchObject({ excerpts: [] })
  expect(
    useWorkspaceStore.getState().tabs.find((tab) => tab.id === second),
  ).toMatchObject({ excerpts: [excerpt] })
})
