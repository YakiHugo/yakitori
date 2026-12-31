// @vitest-environment happy-dom
import { act, cleanup, render, screen, within } from "@testing-library/react"
import { userEvent } from "@testing-library/user-event"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { WorkspaceFileTree } from "../../src/gui/components/workspace-file-tree.tsx"
import { WorkspaceFilePreview } from "../../src/gui/components/workspace-files.tsx"
import { WorkspaceLauncher } from "../../src/gui/components/workspace-launcher.tsx"
import { usePreferencesStore } from "../../src/gui/store/preferences-store.ts"
import { useSessionStore } from "../../src/gui/store/renderer-stores.ts"
import { createInitialSessionState } from "../../src/gui/store/session-state.ts"
import type { WorkspaceListResponse } from "../../src/server/workspace.ts"

const { request } = vi.hoisted(() => ({
  request:
    vi.fn<
      (method: string, params: Record<string, unknown>) => Promise<unknown>
    >(),
}))
vi.mock("../../src/gui/lib/rpc-client.ts", () => ({
  getAppRpcClient: () => ({ request }),
}))

beforeEach(() => {
  usePreferencesStore.setState({ developerTools: true })
  request.mockReset()
  useSessionStore.setState(createInitialSessionState())
})
afterEach(() => {
  cleanup()
  useSessionStore.setState(createInitialSessionState())
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((complete) => {
    resolve = complete
  })
  return { promise, resolve }
}

it("keeps side chat history actions named and keyboard accessible while a running chat cannot be deleted", async () => {
  const user = userEvent.setup()
  const manage = vi.fn()
  const chat = {
    id: "running",
    title: "Working",
    rolloutId: "rollout-running",
    updatedAt: "2026-12-02",
    running: true,
  }
  render(
    <WorkspaceLauncher
      active
      apiBase="http://localhost"
      cwd={undefined}
      external={false}
      inputRef={undefined}
      sideChats={[
        chat,
        {
          ...chat,
          id: "idle",
          title: "Finished",
          rolloutId: "rollout-idle",
          running: false,
        },
      ]}
      onManageChat={manage}
      onOpenView={vi.fn()}
      onOpenFile={vi.fn()}
      onOpenUrl={vi.fn()}
    />,
  )
  const history = within(
    screen.getByRole("region", { name: "Side chat history" }),
  )
  const running = within(history.getByRole("group", { name: "Working" }))
  const idle = within(history.getByRole("group", { name: "Finished" }))
  const promote = running.getByRole("button", {
    name: "Move to main conversations",
  })
  const idleDelete = idle.getByRole("button", { name: "Delete" })
  expect(running.getByRole("button", { name: "Delete" })).toHaveProperty(
    "disabled",
    true,
  )
  running.getByRole("button", { name: "Working" }).focus()
  await user.tab()
  expect(document.activeElement).toBe(promote)
  expect(promote.title).toBe("Move to main conversations")
  await user.keyboard("{Enter}")
  await user.tab()
  expect(document.activeElement).toBe(
    idle.getByRole("button", { name: "Finished" }),
  )
  await user.tab()
  await user.tab()
  expect(document.activeElement).toBe(idleDelete)
  expect(idleDelete.title).toBe("Delete")
  await user.keyboard("{Enter}")
  expect(manage.mock.calls).toEqual([
    ["running", "promote"],
    ["idle", "delete"],
  ])
})

it("ignores a previous directory response after collapsing it", async () => {
  const directory = deferred<WorkspaceListResponse>()
  request.mockImplementation(async (_method, params) => {
    if (params.path === "src") return directory.promise
    return {
      cwd: "/repo",
      path: ".",
      entries: [{ name: "src", path: "src", kind: "directory" }],
      truncated: false,
    }
  })
  const user = userEvent.setup()
  render(
    <WorkspaceFileTree
      cwd="/repo"
      apiBase="http://localhost"
      onOpenFile={vi.fn()}
    />,
  )
  await user.click(await screen.findByRole("button", { name: "src" }))
  await user.click(screen.getByRole("button", { name: "src" }))
  await screen.findByRole("button", { name: "src" })
  await act(async () =>
    directory.resolve({
      cwd: "/repo",
      path: "src",
      entries: [{ name: "stale.ts", path: "src/stale.ts", kind: "file" }],
      truncated: false,
    }),
  )
  expect(screen.queryByRole("button", { name: "stale.ts" })).toBeNull()
  expect(screen.getByRole("button", { name: "src" })).toBeDefined()
})

it("only invokes Quick Look on request and keeps the external fallback after a failed preview", async () => {
  const path = "artwork.psd"
  request.mockResolvedValue({
    path,
    offset: 1,
    binary: true,
    content: "",
    truncated: false,
  })
  const previewFile = vi
    .fn()
    .mockRejectedValue(new Error("private IPC details"))
  const openFile = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal("yakitoriDesktop", { previewFile, openFile })
  try {
    const user = userEvent.setup()
    render(
      <WorkspaceFilePreview
        cwd="/repo"
        path={path}
        apiBase="http://localhost"
      />,
    )
    await screen.findByText("No inline preview for this file type.")
    expect(previewFile).not.toHaveBeenCalled()
    await user.click(screen.getByRole("button", { name: "Quick Look" }))
    expect(previewFile).toHaveBeenCalledWith({ workspaceRoot: "/repo", path })
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Could not open Quick Look.",
    )
    expect(openFile).not.toHaveBeenCalled()
    await user.click(screen.getByRole("button", { name: "Open externally" }))
    expect(openFile).toHaveBeenCalledWith({ workspaceRoot: "/repo", path })
  } finally {
    vi.unstubAllGlobals()
  }
})

it("keeps partial file status visible while appending Markdown pages", async () => {
  request.mockImplementation(async (_method, params) =>
    params.offset === 3
      ? {
          path: "guide.md",
          content: "## Usage",
          offset: 3,
          truncated: false,
          binary: false,
        }
      : {
          path: "guide.md",
          content: "# Setup\n",
          offset: 1,
          nextOffset: 3,
          truncated: true,
          binary: false,
        },
  )
  const user = userEvent.setup()
  render(
    <WorkspaceFilePreview
      path="guide.md"
      cwd="/repo"
      apiBase="http://localhost"
    />,
  )
  await screen.findByRole("heading", { name: "Setup" })
  expect(screen.getByText("2 lines loaded · Partial file")).toBeDefined()
  await user.click(screen.getByRole("button", { name: "Load more lines" }))
  expect(await screen.findByRole("heading", { name: "Usage" })).toBeDefined()
  expect(screen.getByText("3 lines")).toBeDefined()
  expect(screen.queryByText(/Partial file/)).toBeNull()
  await user.click(screen.getByRole("button", { name: "Source" }))
  expect(screen.getAllByRole("row").map((row) => row.textContent)).toEqual([
    "1# Setup",
    "2",
    "3## Usage",
  ])
})

it("loads a window around deep line targets and falls back to line 1 past EOF", async () => {
  request.mockImplementation(async (_method, params) => {
    if (params.path === "long.ts" && params.offset === 550) {
      return {
        path: "long.ts",
        content: Array.from(
          { length: 60 },
          (_, index) => `const line${550 + index} = ${550 + index}`,
        ).join("\n"),
        offset: 550,
        nextOffset: 610,
        truncated: true,
        binary: false,
      }
    }
    if (params.path === "long.ts" && params.offset === 50) {
      return {
        path: "long.ts",
        content: "const earlier = 50",
        offset: 50,
        truncated: true,
        binary: false,
      }
    }
    if (params.path === "short.ts" && params.offset === 850) {
      return {
        path: "short.ts",
        content: "",
        offset: 850,
        truncated: false,
        binary: false,
      }
    }
    return {
      path: "short.ts",
      content: "const first = 1\nconst second = 2",
      offset: 1,
      truncated: false,
      binary: false,
    }
  })

  const user = userEvent.setup()
  const { container, unmount } = render(
    <WorkspaceFilePreview
      path="long.ts"
      cwd="/repo"
      apiBase="http://localhost"
      lineTarget={{ startLine: 600, endLine: 602, requestId: "deep-1" }}
    />,
  )
  await screen.findByRole("table", { name: "Source code for long.ts" })
  expect(request).toHaveBeenCalledWith("workspace/read", {
    cwd: "/repo",
    path: "long.ts",
    offset: 550,
  })
  expect(
    Array.from(
      container.querySelectorAll<HTMLElement>(
        'tr.source-code-line[data-highlighted="true"]',
      ),
    ).map((row) => row.dataset.line),
  ).toEqual(["600", "601", "602"])

  await user.click(screen.getByRole("button", { name: "Load earlier lines" }))
  expect(request).toHaveBeenCalledWith("workspace/read", {
    cwd: "/repo",
    path: "long.ts",
    offset: 50,
    limit: 500,
  })
  unmount()

  render(
    <WorkspaceFilePreview
      path="short.ts"
      cwd="/repo"
      apiBase="http://localhost"
      lineTarget={{ startLine: 900, requestId: "eof-1" }}
    />,
  )
  await screen.findByRole("table", { name: "Source code for short.ts" })
  expect(screen.getAllByRole("row").map((row) => row.textContent)).toEqual([
    "1const first = 1",
    "2const second = 2",
  ])
})

it("discards an old root response when the workspace changes", async () => {
  const listing = (
    entries: WorkspaceListResponse["entries"],
  ): WorkspaceListResponse => ({
    cwd: "/repo",
    path: ".",
    entries,
    truncated: false,
  })
  const previous = deferred<WorkspaceListResponse>()
  request.mockImplementation(async (_method, params) =>
    params.cwd === "/old"
      ? previous.promise
      : listing([{ name: "current.ts", path: "current.ts", kind: "file" }]),
  )
  const view = render(
    <WorkspaceFileTree
      cwd="/old"
      apiBase="http://localhost"
      onOpenFile={() => {}}
    />,
  )
  view.rerender(
    <WorkspaceFileTree
      cwd="/new"
      apiBase="http://localhost"
      onOpenFile={() => {}}
    />,
  )
  await screen.findByRole("button", { name: "current.ts" })
  await act(async () =>
    previous.resolve(
      listing([{ name: "stale.ts", path: "stale.ts", kind: "file" }]),
    ),
  )
  expect(screen.queryByRole("button", { name: "stale.ts" })).toBeNull()
  expect(screen.getByRole("button", { name: "new" })).toBeDefined()
})
