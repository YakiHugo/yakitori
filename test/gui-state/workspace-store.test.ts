import "./setup-store-environment.ts"
import { beforeEach, expect, it, vi } from "vitest"
import { selectWorkspacePresentation } from "../../src/gui/store/workspace-store.ts"
import { inputParts } from "../gui/input-fixtures.ts"

beforeEach(() => {
  localStorage.clear()
  vi.resetModules()
})

it("starts each app window closed even when the previous window had an open workspace", async () => {
  const first = await import("../../src/gui/store/workspace-store.ts")
  expect(
    selectWorkspacePresentation(first.useWorkspaceStore.getState()).open,
  ).toBe(false)
  first.useWorkspaceStore.getState().setOpen(true)
  expect(
    selectWorkspacePresentation(first.useWorkspaceStore.getState()).open,
  ).toBe(true)
  vi.resetModules()
  const next = await import("../../src/gui/store/workspace-store.ts")
  expect(
    selectWorkspacePresentation(next.useWorkspaceStore.getState()).open,
  ).toBe(false)
})

it("keeps unvisited empty sessions closed while remembering explicitly opened ones", async () => {
  const { useWorkspaceStore } = await import(
    "../../src/gui/store/workspace-store.ts"
  )
  const store = useWorkspaceStore.getState()
  store.setOpen(true)
  store.setExpanded(true)
  store.setSession("first")
  expect(
    selectWorkspacePresentation(useWorkspaceStore.getState()),
  ).toEqual({
    open: false,
    expanded: false,
    activeId: undefined,
  })
  store.setOpen(true)
  store.setExpanded(true)
  store.adoptAgentBrowser("browser_second", "second")
  store.setSession("second")
  expect(
    selectWorkspacePresentation(useWorkspaceStore.getState()),
  ).toEqual({
    open: true,
    expanded: true,
    activeId: "browser_second",
  })
  store.setSession(undefined)
  expect(selectWorkspacePresentation(useWorkspaceStore.getState())).toEqual({
    open: true,
    expanded: true,
    activeId: undefined,
  })
  expect(
    useWorkspaceStore
      .getState()
      .tabs.filter((tab) => tab.workspaceSessionId === undefined),
  ).toEqual([])
  store.setSession("first")
  expect(
    selectWorkspacePresentation(useWorkspaceStore.getState()),
  ).toEqual({
    open: true,
    expanded: true,
    activeId: undefined,
  })
})

it("keeps the selected tab when closing another and can empty an inactive new-session workspace", async () => {
  const { useWorkspaceStore } = await import(
    "../../src/gui/store/workspace-store.ts"
  )
  const store = useWorkspaceStore.getState()
  const changes = store.addTab("changes")
  const selected = store.addTab("files")
  store.closeTab(changes)
  expect(
    selectWorkspacePresentation(useWorkspaceStore.getState()).activeId,
  ).toBe(selected)
  store.setSession("first")
  const active = store.addTab("computer")
  store.closeTab(selected)
  expect(
    selectWorkspacePresentation(useWorkspaceStore.getState()).activeId,
  ).toBe(active)
  store.setSession(undefined)
  expect(
    selectWorkspacePresentation(useWorkspaceStore.getState()).activeId,
  ).toBeUndefined()
  expect(
    useWorkspaceStore
      .getState()
      .tabs.filter((tab) => tab.workspaceSessionId === undefined),
  ).toEqual([])
})

it("reuses the current root's subagent tab while keeping other roots separate", async () => {
  const { useWorkspaceStore } = await import(
    "../../src/gui/store/workspace-store.ts"
  )
  useWorkspaceStore.getState().openAgents("root-one", "child-one")
  const first = selectWorkspacePresentation(
    useWorkspaceStore.getState(),
  ).activeId
  useWorkspaceStore.getState().openAgents("root-one", "child-two")
  expect(
    selectWorkspacePresentation(useWorkspaceStore.getState()).activeId,
  ).toBe(first)
  expect(
    useWorkspaceStore.getState().tabs.filter((tab) => tab.kind === "agents"),
  ).toHaveLength(1)
  useWorkspaceStore.getState().openAgents("root-two", "child-three")
  expect(
    selectWorkspacePresentation(useWorkspaceStore.getState()).activeId,
  ).not.toBe(first)
  useWorkspaceStore.getState().openAgents("root-one")
  expect(
    useWorkspaceStore.getState().tabs.find((tab) => tab.id === first),
  ).not.toHaveProperty("selectedAgentId")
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
  expect(
    selectWorkspacePresentation(useWorkspaceStore.getState()),
  ).toEqual({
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
  expect(
    selectWorkspacePresentation(useWorkspaceStore.getState()),
  ).toEqual({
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

it("reuses the same skill preview per session and keeps another session separate", async () => {
  const { useWorkspaceStore } = await import(
    "../../src/gui/store/workspace-store.ts"
  )
  const store = useWorkspaceStore.getState()
  store.setSession("first")
  store.openSkill("/home/.agents/skills/review/SKILL.md", "review")
  const first = selectWorkspacePresentation(
    useWorkspaceStore.getState(),
  ).activeId
  store.openSkill("/home/.agents/skills/review/SKILL.md", "review")
  expect(
    selectWorkspacePresentation(useWorkspaceStore.getState()).activeId,
  ).toBe(first)
  store.setSession("second")
  store.openSkill("/home/.agents/skills/review/SKILL.md", "review")
  expect(
    selectWorkspacePresentation(useWorkspaceStore.getState()).activeId,
  ).not.toBe(first)
  expect(
    useWorkspaceStore.getState().tabs.filter((tab) => tab.kind === "skill"),
  ).toHaveLength(2)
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

it("keeps selected context in its explicit side draft and advances focus only when adding", async () => {
  const { useWorkspaceStore } = await import(
    "../../src/gui/store/workspace-store.ts"
  )
  const store = useWorkspaceStore.getState()
  store.setSession("main")
  const first = store.addTab("chat", "main")
  const second = store.addTab("chat", "main")
  const excerpt = {
    id: "quote",
    text: "Answer",
    source: {
      kind: "message" as const,
      label: "Response",
      sessionId: "side",
      messageId: "answer",
    },
  }
  store.addChatExcerpt(first, excerpt)
  expect(
    selectWorkspacePresentation(useWorkspaceStore.getState()).activeId,
  ).toBe(first)
  expect(
    useWorkspaceStore.getState().tabs.find((tab) => tab.id === first),
  ).toMatchObject({ excerpts: [excerpt], composerFocusRevision: 2 })
  expect(
    useWorkspaceStore.getState().tabs.find((tab) => tab.id === second),
  ).toMatchObject({ excerpts: [] })
  store.updateChatDraft(first, inputParts(""), [])
  store.addChatExcerpt(first, { ...excerpt, id: "again" })
  expect(
    useWorkspaceStore.getState().tabs.find((tab) => tab.id === first),
  ).toMatchObject({ composerFocusRevision: 3 })
  store.setSession("another")
  store.addChatExcerpt(first, { ...excerpt, id: "stale" })
  expect(
    useWorkspaceStore.getState().tabs.find((tab) => tab.id === first),
  ).toMatchObject({ composerFocusRevision: 3 })
})

it("asks in a distinct side chat and reuses the most recently activated idle sibling", async () => {
  const { useWorkspaceStore } = await import(
    "../../src/gui/store/workspace-store.ts"
  )
  const store = useWorkspaceStore.getState()
  store.setSession("main")
  const first = store.addTab("chat", "main")
  const excerpt = {
    id: "quote",
    text: "Answer",
    source: {
      sessionId: "session_1",
      messageId: "response_1",
      kind: "message" as const,
      label: "Response",
    },
  }
  store.askInSideChat(excerpt, "main", first)
  const second = selectWorkspacePresentation(
    useWorkspaceStore.getState(),
  ).activeId
  expect(second).not.toBe(first)
  expect(
    useWorkspaceStore.getState().tabs.find((tab) => tab.id === first),
  ).toMatchObject({ excerpts: [] })
  store.addTab("browser")
  store.askInSideChat({ ...excerpt, id: "next" }, "main")
  expect(
    selectWorkspacePresentation(useWorkspaceStore.getState()).activeId,
  ).not.toBe(first)
  expect(
    selectWorkspacePresentation(useWorkspaceStore.getState()).activeId,
  ).toBe(second)
  expect(
    useWorkspaceStore.getState().tabs.filter((tab) => tab.kind === "chat"),
  ).toHaveLength(2)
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

it("closes an inactive session's panel when its last tab closes without affecting the active session", async () => {
  const { useWorkspaceStore } = await import(
    "../../src/gui/store/workspace-store.ts"
  )
  const store = useWorkspaceStore.getState()
  store.setSession("first")
  const firstTab = store.addTab("files")
  store.setExpanded(true)
  store.setSession("second")
  const secondTab = store.addTab("browser")
  store.closeTab(firstTab)
  expect(
    selectWorkspacePresentation(useWorkspaceStore.getState()),
  ).toMatchObject({
    open: true,
    expanded: false,
    activeId: secondTab,
  })
  store.setSession("first")
  expect(
    selectWorkspacePresentation(useWorkspaceStore.getState()),
  ).toMatchObject({
    open: false,
    expanded: false,
    activeId: undefined,
  })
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

it("updates and clears file line targets when reopening an existing file tab", async () => {
  const { useWorkspaceStore } = await import(
    "../../src/gui/store/workspace-store.ts"
  )
  const store = useWorkspaceStore.getState()
  store.setSession("session-lines")
  store.openFile("summary.tsx", "/repo", { startLine: 80, endLine: 189 })
  const firstTab = useWorkspaceStore.getState().tabs[0]
  expect(firstTab).toMatchObject({
    kind: "file",
    path: "summary.tsx",
    cwd: "/repo",
    lineTarget: { startLine: 80, endLine: 189 },
  })
  const firstRequestId =
    firstTab?.kind === "file" ? firstTab.lineTarget?.requestId : undefined
  expect(firstRequestId).toBeTruthy()

  store.openFile("summary.tsx", "/repo", { startLine: 80, endLine: 189 })
  const repeatedTab = useWorkspaceStore.getState().tabs[0]
  expect(useWorkspaceStore.getState().tabs).toHaveLength(1)
  expect(
    repeatedTab?.kind === "file" ? repeatedTab.lineTarget?.requestId : undefined,
  ).not.toBe(firstRequestId)

  store.openFile("summary.tsx", "/repo")
  const clearedTab = useWorkspaceStore.getState().tabs[0]
  expect(clearedTab).not.toHaveProperty("lineTarget")
})
