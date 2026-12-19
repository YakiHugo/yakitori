// @vitest-environment happy-dom
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import { userEvent } from "@testing-library/user-event"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { WorkspaceChanges } from "../../src/gui/components/workspace-changes.tsx"
import { WorkspaceFileTree } from "../../src/gui/components/workspace-file-tree.tsx"
import { WorkspaceFilePreview } from "../../src/gui/components/workspace-files.tsx"
import { WorkspaceLauncher } from "../../src/gui/components/workspace-launcher.tsx"
import { usePreferencesStore } from "../../src/gui/store/preferences-store.ts"
import { useSessionStore } from "../../src/gui/store/renderer-stores.ts"
import { createInitialSessionState } from "../../src/gui/store/session-state.ts"
import type {
  GitDiffResponse,
  WorkspaceListResponse,
} from "../../src/server/workspace.ts"
import { listWorkspaceDirectory } from "../../src/server/workspace.ts"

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

it("opens URLs without searching the project when developer tools are off", () => {
  usePreferencesStore.setState({ developerTools: false })
  const openUrl = vi.fn()
  vi.useFakeTimers()
  try {
    render(
      <WorkspaceLauncher
        active
        apiBase="http://localhost"
        cwd="/repo"
        external={false}
        inputRef={undefined}
        onOpenView={vi.fn()}
        onOpenFile={vi.fn()}
        onOpenUrl={openUrl}
      />,
    )
    const input = screen.getByRole("textbox", { name: "Enter a URL" })
    fireEvent.change(input, { target: { value: "example.test" } })
    act(() => { vi.runOnlyPendingTimers() })
    fireEvent.submit(screen.getByRole("form", { name: "Enter a URL" }))
    expect(openUrl).toHaveBeenCalledWith("https://example.test/")
    expect(request).not.toHaveBeenCalled()
  } finally {
    vi.useRealTimers()
  }
})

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

it("lists the real workspace root with a relative dot path on entry and re-expansion", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "yakitori-workspace-panel-"))
  try {
    await mkdir(join(cwd, "src"))
    request.mockImplementation(async (method, params) => {
      if (
        method !== "workspace/list" ||
        typeof params.cwd !== "string" ||
        typeof params.path !== "string"
      )
        throw new Error("Expected a workspace directory request.")
      return listWorkspaceDirectory({ cwd: params.cwd, path: params.path })
    })
    const user = userEvent.setup()
    render(<WorkspaceFileTree cwd={cwd} apiBase="http://localhost" onOpenFile={vi.fn()} />)
    await user.click(await screen.findByRole("button", { name: "src" }))
    await screen.findByText("This directory is empty.")
    const root = screen.getByRole("button", {
      name: cwd.split("/").at(-1) ?? cwd,
    })
    await user.click(root)
    await user.click(root)
    expect(await screen.findByRole("button", { name: "src" })).toBeDefined()
    expect(request.mock.calls).toEqual([
      ["workspace/list", { cwd, path: "." }],
      ["workspace/list", { cwd, path: "src" }],
      ["workspace/list", { cwd, path: "." }],
    ])
  } finally {
    cleanup()
    await rm(cwd, { recursive: true, force: true })
  }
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
  render(<WorkspaceFileTree cwd="/repo" apiBase="http://localhost" onOpenFile={vi.fn()} />)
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

it("appends file pages with their source line numbers", async () => {
  request.mockImplementation(async (_method, params) => {
    return params.offset === 3
      ? {
          path: "notes.txt",
          content: "third",
          offset: 3,
          truncated: false,
          binary: false,
        }
      : {
          path: "notes.txt",
          content: "first\nsecond",
          offset: 1,
          nextOffset: 3,
          truncated: true,
          binary: false,
        }
  })
  const user = userEvent.setup()
  render(
    <WorkspaceFilePreview
      cwd="/repo"
      path="notes.txt"
      apiBase="http://localhost"
    />,
  )
  await user.click(
    await screen.findByRole("button", { name: "Load more lines" }),
  )
  const rows = screen.getAllByRole("row")
  expect(
    rows.map((row) =>
      within(row)
        .getAllByRole("cell")
        .map((cell) => cell.textContent),
    ),
  ).toEqual([
    ["1", "first"],
    ["2", "second"],
    ["3", "third"],
  ])
  expect(screen.queryByRole("button", { name: "Load more lines" })).toBeNull()
})

it("previews a workspace image with a floating bottom dock instead of a top heading", async () => {
  const writeClipboardText = vi.fn(async () => {})
  const openFile = vi.fn(async () => {})
  Object.defineProperty(window, "yakitoriDesktop", {
    configurable: true,
    value: { writeClipboardText, openFile },
  })
  request.mockResolvedValue({
    url: "/api/assets/tok_diagram/diagram.png",
    expiresAt: Date.now() + 3_600_000,
    mimeType: "image/png",
    revision: "1:2:3:4:5",
    width: 842,
    height: 512,
  })
  try {
    const user = userEvent.setup()
    const { container } = render(
      <WorkspaceFilePreview
        cwd="/repo"
        path="assets/diagram.png"
        apiBase="http://localhost"
      />,
    )
    const image = await screen.findByRole("img", { name: "diagram.png" })
    expect(image.getAttribute("src")).toBe(
      "http://localhost/api/assets/tok_diagram/diagram.png",
    )
    expect(request).toHaveBeenCalledWith("assets/createUrl", {
      resource: {
        kind: "workspace-image",
        cwd: "/repo",
        path: "assets/diagram.png",
      },
    })
    expect(container.querySelector(".file-preview-heading")).toBeNull()
    const dock = container.querySelector(".file-preview-image-pill")
    expect(dock?.textContent).toContain("842 × 512")

    await user.click(screen.getByRole("button", { name: "Copy path" }))
    expect(writeClipboardText).toHaveBeenCalledWith("/repo/assets/diagram.png")
    await user.click(screen.getByRole("button", { name: "Open in editor" }))
    expect(openFile).toHaveBeenCalledWith({
      path: "assets/diagram.png",
      workspaceRoot: "/repo",
    })

    await user.click(
      screen.getByRole("button", { name: "Zoom assets/diagram.png" }),
    )
    expect(
      screen.getByRole("dialog", { name: "Preview diagram.png" }),
    ).toBeDefined()
  } finally {
    Object.defineProperty(window, "yakitoriDesktop", {
      configurable: true,
      value: undefined,
    })
  }
})

it("renders an SVG as an image and retains a source view for editing", async () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"><circle r="8"/></svg>'
  request.mockImplementation(async (method) =>
    method === "assets/createUrl"
      ? {
          url: "/api/assets/tok_logo/logo.svg",
          expiresAt: Date.now() + 3_600_000,
          mimeType: "image/svg+xml",
          revision: "1:2:3:4:5",
        }
      : {
          path: "assets/logo.svg",
          content: svg,
          offset: 1,
          truncated: false,
          binary: false,
        },
  )
  const user = userEvent.setup()
  const { container } = render(
    <WorkspaceFilePreview
      cwd="/repo"
      path="assets/logo.svg"
      apiBase="http://localhost"
    />,
  )
  const image = await screen.findByRole("img", { name: "logo.svg" })
  expect(image.getAttribute("src")).toBe(
    "http://localhost/api/assets/tok_logo/logo.svg",
  )
  expect(container.querySelector(".file-preview-heading")).toBeNull()
  expect(container.querySelector(".file-preview-image-pill")).not.toBeNull()
  expect(request).toHaveBeenCalledWith("assets/createUrl", {
    resource: {
      kind: "workspace-image",
      cwd: "/repo",
      path: "assets/logo.svg",
    },
  })
  expect(request).toHaveBeenCalledTimes(1)
  await user.click(screen.getByRole("button", { name: "Source" }))
  expect(
    await screen.findByRole("table", {
      name: "Source code for assets/logo.svg",
    }),
  ).toBeDefined()
  expect(container.querySelector(".file-preview-heading")).not.toBeNull()
  expect(container.querySelector(".file-preview-image-pill")).toBeNull()
  expect(request).toHaveBeenCalledWith("workspace/read", {
    cwd: "/repo",
    path: "assets/logo.svg",
  })
  expect(screen.getByRole("button", { name: "Edit file" })).toBeDefined()
  await user.click(screen.getByRole("button", { name: "Preview" }))
  expect(screen.getByRole("img", { name: "logo.svg" })).toBeDefined()
  expect(container.querySelector(".file-preview-heading")).toBeNull()
  await user.click(screen.getByRole("button", { name: "Zoom assets/logo.svg" }))
  expect(screen.getByRole("dialog", { name: "Preview logo.svg" })).toBeDefined()
})

it("shows rendered HTML in an isolated frame and retains its source view", async () => {
  request.mockResolvedValue({
    path: "index.html",
    content: "<h1>Local page</h1>",
    offset: 1,
    truncated: false,
    binary: false,
  })
  const user = userEvent.setup()
  render(
    <WorkspaceFilePreview
      cwd="/repo"
      path="index.html"
      apiBase="http://localhost"
    />,
  )
  const frame = await screen.findByTitle("HTML file preview")
  expect(frame.getAttribute("sandbox")).toBe("")
  expect(frame.getAttribute("srcdoc")).toContain("<h1>Local page</h1>")
  await user.click(screen.getByRole("button", { name: "Source" }))
  expect(
    screen.getByRole("table", { name: "Source code for index.html" }),
  ).toBeDefined()
})

it("opens a Word document preview through the office reader", async () => {
  request.mockResolvedValue({
    path: "report.docx",
    kind: "docx",
    blocks: [
      { kind: "paragraph", text: "Quarterly report" },
      {
        kind: "table",
        rows: [
          ["Team", "Total"],
          ["Alpha", "42"],
        ],
      },
    ],
    truncated: false,
  })
  render(
    <WorkspaceFilePreview
      cwd="/repo"
      path="report.docx"
      apiBase="http://localhost"
    />,
  )
  expect(await screen.findByText("Quarterly report")).toBeDefined()
  expect(screen.getByRole("table", { name: "Document table 2" })).toBeDefined()
  expect(request).toHaveBeenCalledWith("workspace/readOffice", {
    cwd: "/repo",
    path: "report.docx",
  })
  expect(screen.queryByRole("button", { name: "Edit file" })).toBeNull()
})

it("switches workbook sheets and presentation slides within file previews", async () => {
  request.mockImplementation(async (_method, params) =>
    params.path === "numbers.xlsx"
      ? {
          path: "numbers.xlsx",
          kind: "xlsx",
          sheets: [
            { name: "Summary", rows: [["Total"], ["42"]] },
            {
              name: "Details",
              rows: [
                ["Name", "Value"],
                ["Alpha", "9"],
              ],
            },
          ],
          truncated: false,
        }
      : {
          path: "slides.pptx",
          kind: "pptx",
          slides: [
            { number: 1, paragraphs: ["Overview"], notes: [] },
            {
              number: 2,
              paragraphs: ["Results"],
              notes: ["Explain the chart"],
            },
          ],
          truncated: false,
        },
  )
  const user = userEvent.setup()
  const view = render(
    <WorkspaceFilePreview
      cwd="/repo"
      path="numbers.xlsx"
      apiBase="http://localhost"
    />,
  )
  await user.click(await screen.findByRole("button", { name: "Details" }))
  expect(screen.getByRole("table", { name: "Details worksheet" })).toBeDefined()
  expect(screen.getByText("Alpha")).toBeDefined()
  expect(screen.getByText(/Raw cell values are shown/)).toBeDefined()

  view.rerender(
    <WorkspaceFilePreview
      cwd="/repo"
      path="slides.pptx"
      apiBase="http://localhost"
    />,
  )
  await user.click(await screen.findByRole("button", { name: "Next slide" }))
  expect(screen.getByRole("region", { name: "Slide 2" })).toBeDefined()
  expect(screen.getByText("Explain the chart")).toBeDefined()
})

it("stages untracked files and renders renamed staged entries", async () => {
  let staged = false
  request.mockImplementation(async (method, params) => {
    if (method === "git/stage") {
      staged = true
      return {}
    }
    if (method === "git/diff")
      return {
        path: params.path,
        text: "+current content",
        truncated: false,
      }
    return {
      repository: true,
      branch: "main",
      entries: [
        {
          path: "new.ts",
          indexStatus: staged ? "A" : "?",
          worktreeStatus: staged ? " " : "?",
        },
        {
          path: "renamed.ts",
          originalPath: "before.ts",
          indexStatus: "R",
          worktreeStatus: " ",
        },
      ],
    }
  })
  const user = userEvent.setup()
  render(<WorkspaceChanges cwd="/repo" apiBase="http://localhost" />)
  await user.click(await screen.findByRole("button", { name: "Stage new.ts" }))
  await screen.findByRole("button", { name: "Unstage new.ts" })
  expect(screen.queryByRole("button", { name: "new.ts, unstaged" })).toBeNull()
  await user.click(screen.getByRole("combobox", { name: "Change scope" }))
  await user.click(screen.getByRole("option", { name: "Staged" }))
  expect(screen.getByRole("button", { name: "new.ts, staged" })).toBeDefined()
  await user.click(screen.getByRole("button", { name: "renamed.ts, staged" }))
  expect(
    within(
      screen.getByRole("region", { name: "Staged changes in renamed.ts" }),
    ).getByText("Staged · before.ts → renamed.ts"),
  ).toBeDefined()
  expect(request).toHaveBeenCalledWith("git/stage", {
    cwd: "/repo",
    path: "new.ts",
  })
})

it("reloads changes when the active agent turn completes", async () => {
  useSessionStore.setState((state) => ({
    execution: { ...state.execution, activeTurnId: "turn-editing" },
  }))
  let edited = false
  request.mockImplementation(async (method) =>
    method === "git/status"
      ? {
          repository: true,
          entries: edited
            ? [{ path: "edited.ts", indexStatus: " ", worktreeStatus: "M" }]
            : [],
        }
      : { path: "edited.ts", text: "+edited content", truncated: false },
  )
  render(<WorkspaceChanges cwd="/repo" apiBase="http://localhost" />)
  await screen.findByText("Working tree clean")

  edited = true
  act(() => {
    useSessionStore.setState((state) => ({
      execution: { ...state.execution, activeTurnId: undefined },
    }))
  })

  expect(
    await screen.findByRole("button", { name: "edited.ts, unstaged" }),
  ).toBeDefined()
  expect(screen.queryByText("Working tree clean")).toBeNull()
  expect(screen.getByText("1 changed file")).toBeDefined()
  expect(
    await within(
      screen.getByRole("region", { name: "Unstaged changes in edited.ts" }),
    ).findByText("+edited content"),
  ).toBeDefined()
})

it("discards a diff from the previous scope and refreshes on focus", async () => {
  const unstagedDiff = deferred<GitDiffResponse>()
  request.mockImplementation(async (method, params) => {
    if (method === "git/status")
      return {
        repository: true,
        entries: [{ path: "both.ts", indexStatus: "M", worktreeStatus: "M" }],
      }
    if (!params.staged) return unstagedDiff.promise
    return { path: "both.ts", text: "+staged content", truncated: false }
  })
  const user = userEvent.setup()
  render(<WorkspaceChanges cwd="/repo" apiBase="http://localhost" />)
  await screen.findByText("Loading diff…")
  await user.click(screen.getByRole("combobox", { name: "Change scope" }))
  await user.click(screen.getByRole("option", { name: "Staged" }))
  await screen.findByText("+staged content")
  await act(async () =>
    unstagedDiff.resolve({
      path: "both.ts",
      text: "+stale unstaged",
      truncated: false,
    }),
  )
  expect(screen.queryByText("+stale unstaged")).toBeNull()
  expect(
    within(
      screen.getByRole("region", { name: "Staged changes in both.ts" }),
    ).getByText("+staged content"),
  ).toBeDefined()
  request.mockImplementation(async (method) =>
    method === "git/status"
      ? { repository: true, entries: [] }
      : { path: "both.ts", text: "", truncated: false },
  )
  await act(async () => window.dispatchEvent(new Event("focus")))
  expect(await screen.findByText("Working tree clean")).toBeDefined()
})

it("copies the full file path on desktop without opening the editor", async () => {
  const writeClipboardText = vi.fn(async () => {})
  const openFile = vi.fn(async () => {})
  Object.defineProperty(window, "yakitoriDesktop", {
    configurable: true,
    value: { writeClipboardText, openFile },
  })
  request.mockResolvedValue({
    path: "./src/app.ts",
    content: "export {}",
    offset: 1,
    truncated: false,
    binary: false,
  })
  try {
    const user = userEvent.setup()
    render(
      <WorkspaceFilePreview
        path="./src/app.ts"
        cwd="/repo"
        apiBase="http://localhost"
      />,
    )
    await user.click(screen.getByRole("button", { name: "Copy path" }))
    expect(writeClipboardText).toHaveBeenCalledWith("/repo/src/app.ts")
    expect(openFile).not.toHaveBeenCalled()
    expect(screen.getByRole("button", { name: "Copied path" })).toBeDefined()
    expect(screen.getByRole("button", { name: "Open in editor" })).toBeDefined()
  } finally {
    Object.defineProperty(window, "yakitoriDesktop", {
      configurable: true,
      value: undefined,
    })
  }
})

it("keeps finished documents readable and copyable without developer controls", async () => {
  usePreferencesStore.setState({ developerTools: false })
  request.mockResolvedValue({
    path: "report.md",
    content: "# Report\n\nComplete.",
    offset: 1,
    truncated: false,
    binary: false,
  })
  render(<WorkspaceFilePreview path="report.md" cwd="/repo" apiBase="http://localhost" />)
  expect(await screen.findByRole("heading", { name: "Report" })).toBeDefined()
  expect(screen.getByRole("button", { name: "Copy file content" })).toBeDefined()
  expect(screen.queryByRole("button", { name: /Source|Edit file|Copy path/ })).toBeNull()
  expect(screen.queryByText(/3 lines/)).toBeNull()
  act(() => usePreferencesStore.setState({ developerTools: true }))
  expect(screen.getByRole("button", { name: "Copy path" })).toBeDefined()
  expect(screen.getByRole("button", { name: "Edit file" })).toBeDefined()
  await userEvent.click(screen.getByRole("button", { name: "Source" }))
  expect(screen.queryByRole("heading", { name: "Report" })).toBeNull()
  act(() => usePreferencesStore.setState({ developerTools: false }))
  expect(screen.getByRole("heading", { name: "Report" })).toBeDefined()
})

it("switches Markdown between a rendered document and its unchanged source", async () => {
  request.mockResolvedValue({
    path: "docs/guide.md",
    content:
      "# Setup\n\n**Install** the package.\n\n<script>alert('no')</script>",
    offset: 1,
    truncated: false,
    binary: false,
  })
  const user = userEvent.setup()
  const { container } = render(
    <WorkspaceFilePreview
      path="docs/guide.md"
      cwd="/repo"
      apiBase="http://localhost"
    />,
  )
  expect(await screen.findByRole("heading", { name: "Setup" })).toBeDefined()
  expect(container.querySelector("script")).toBeNull()
  await user.click(screen.getByRole("button", { name: "Source" }))
  expect(screen.queryByRole("heading", { name: "Setup" })).toBeNull()
  expect(screen.getAllByRole("row")[0]?.textContent).toBe("1# Setup")
  expect(
    screen
      .getByRole("button", { name: "Wrap lines" })
      .getAttribute("aria-pressed"),
  ).toBe("false")
  await user.click(screen.getByRole("button", { name: "Wrap lines" }))
  expect(
    screen
      .getByRole("button", { name: "Wrap lines" })
      .getAttribute("aria-pressed"),
  ).toBe("true")
  await user.click(screen.getByRole("button", { name: "Preview" }))
  expect(screen.getByRole("heading", { name: "Setup" })).toBeDefined()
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

it("highlights and scrolls to the target line range, switching rendered files to source view", async () => {
  const scrollIntoView = vi.fn()
  const originalScrollIntoView = Element.prototype.scrollIntoView
  Element.prototype.scrollIntoView = scrollIntoView
  request.mockResolvedValue({
    path: "docs/guide.md",
    content: "# One\nTwo\nThree\nFour\nFive",
    offset: 1,
    truncated: false,
    binary: false,
  })
  try {
    const { container, rerender } = render(
      <WorkspaceFilePreview
        path="docs/guide.md"
        cwd="/repo"
        apiBase="http://localhost"
        lineTarget={{ startLine: 2, endLine: 4, requestId: "jump-1" }}
      />,
    )
    await screen.findByRole("table", { name: "Source code for docs/guide.md" })
    const highlighted = Array.from(
      container.querySelectorAll<HTMLElement>(
        'tr.source-code-line[data-highlighted="true"]',
      ),
    ).map((row) => row.dataset.line)
    expect(highlighted).toEqual(["2", "3", "4"])
    expect(scrollIntoView).toHaveBeenCalledTimes(1)

    rerender(
      <WorkspaceFilePreview
        path="docs/guide.md"
        cwd="/repo"
        apiBase="http://localhost"
        lineTarget={{ startLine: 5, requestId: "jump-2" }}
      />,
    )
    const nextHighlighted = Array.from(
      container.querySelectorAll<HTMLElement>(
        'tr.source-code-line[data-highlighted="true"]',
      ),
    ).map((row) => row.dataset.line)
    expect(nextHighlighted).toEqual(["5"])
    expect(scrollIntoView).toHaveBeenCalledTimes(2)
  } finally {
    Element.prototype.scrollIntoView = originalScrollIntoView
  }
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
