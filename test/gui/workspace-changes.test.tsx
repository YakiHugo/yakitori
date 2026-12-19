// @vitest-environment happy-dom
import { act, cleanup, render, screen, within } from "@testing-library/react"
import { userEvent } from "@testing-library/user-event"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { WorkspaceChanges } from "../../src/gui/components/workspace-changes.tsx"
import { useSessionStore } from "../../src/gui/store/renderer-stores.ts"
import { createInitialSessionState } from "../../src/gui/store/session-state.ts"
import { useWorkspaceStore } from "../../src/gui/store/workspace-store.ts"
import type {
  GitDiffResponse,
  GitStatusResponse,
} from "../../src/protocol/workspace.ts"

const { request } = vi.hoisted(() => ({
  request:
    vi.fn<
      (method: string, params: Record<string, unknown>) => Promise<unknown>
    >(),
}))
vi.mock("../../src/gui/lib/rpc-client.ts", () => ({
  getAppRpcClient: () => ({ request }),
}))

const status: GitStatusResponse = {
  repository: true,
  branch: "feat/review",
  entries: [
    {
      path: "src/both.ts",
      indexStatus: "M",
      worktreeStatus: "M",
      stagedStats: { additions: 4, deletions: 2, binary: false },
      unstagedStats: { additions: 7, deletions: 3, binary: false },
    },
    { path: "src/ready.ts", indexStatus: "A", worktreeStatus: " " },
    ...["three", "four", "five", "six"].map((name) => ({
      path: `src/${name}.ts`,
      indexStatus: "?",
      worktreeStatus: "?",
    })),
  ],
}

beforeEach(() => {
  useSessionStore.setState(createInitialSessionState())
  useWorkspaceStore.setState({
    tabs: [{ id: "changes", kind: "changes" }],
    sessionId: undefined,
    presentationBySession: {
      "": { open: false, expanded: false, activeId: "changes" },
    },
  })
  request.mockReset().mockImplementation(async (method, params) => {
    if (method === "git/status") return status
    if (method === "git/diff")
      return {
        path: params.path,
        text: `${params.staged ? "staged" : "unstaged"} patch ${params.path}`,
        truncated: false,
      }
    throw new Error(`Unexpected method ${method}`)
  })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

it("removes the previous patch when refreshed status cannot load its diff", async () => {
  let statusReads = 0
  let diffReads = 0
  request.mockImplementation(async (method) => {
    if (method === "git/status") {
      statusReads += 1
      return {
        repository: true,
        branch: "main",
        entries: [
          {
            path: "changed.ts",
            indexStatus: " ",
            worktreeStatus: "M",
            unstagedStats: {
              additions: statusReads === 1 ? 1 : 12,
              deletions: 0,
              binary: false,
            },
          },
        ],
      }
    }
    if (method === "git/diff") {
      diffReads += 1
      if (diffReads > 1) throw new Error("Could not read refreshed diff")
      return { path: "changed.ts", text: "Previous patch", truncated: false }
    }
    throw new Error(`Unexpected method ${method}`)
  })
  const user = userEvent.setup()
  render(<WorkspaceChanges cwd="/repo" apiBase="http://localhost" />)
  await screen.findByText("Previous patch")
  await user.click(screen.getByRole("button", { name: "Refresh changes" }))
  expect((await screen.findByRole("alert")).textContent).toBe(
    "Could not read refreshed diff",
  )
  const selected = screen.getByRole("region", {
    name: "Unstaged changes in changed.ts",
  })
  expect(within(selected).getByText("+12")).toBeDefined()
  expect(screen.queryByText("Previous patch")).toBeNull()
  expect(
    within(selected).queryByRole("region", { name: "File diff" }),
  ).toBeNull()
})

it("ignores a previous side's diff after selecting the staged file", async () => {
  let previousDiff!: (diff: GitDiffResponse) => void
  request.mockImplementation(async (method, params) => {
    if (method === "git/status") return status
    if (method === "git/diff") {
      if (!params.staged)
        return new Promise<GitDiffResponse>((resolve) => {
          previousDiff = resolve
        })
      return {
        path: params.path,
        text: "Current staged patch",
        truncated: false,
      }
    }
    throw new Error(`Unexpected method ${method}`)
  })
  const user = userEvent.setup()
  render(<WorkspaceChanges cwd="/repo" apiBase="http://localhost" />)
  await screen.findByText("Loading diff…")
  await user.click(screen.getByRole("button", { name: "src/both.ts, staged" }))
  await screen.findByText("Current staged patch")
  await act(async () => {
    previousDiff({
      path: "src/both.ts",
      text: "Old unstaged patch",
      truncated: false,
    })
  })
  expect(screen.getByText("Current staged patch")).toBeDefined()
  expect(screen.queryByText("Old unstaged patch")).toBeNull()
})

it("ignores status and diff responses from previous workspace scopes", async () => {
  let previousStatus!: (status: GitStatusResponse) => void
  let previousDiff!: (diff: GitDiffResponse) => void
  request.mockImplementation(async (method, params) => {
    if (method === "git/status") {
      if (params.cwd === "/first")
        return new Promise<GitStatusResponse>((resolve) => {
          previousStatus = resolve
        })
      return {
        repository: true,
        branch: params.cwd === "/second" ? "second" : "current",
        entries: [{ path: "same.ts", indexStatus: " ", worktreeStatus: "M" }],
      }
    }
    if (method === "git/diff") {
      if (params.cwd === "/second")
        return new Promise<GitDiffResponse>((resolve) => {
          previousDiff = resolve
        })
      return { path: "same.ts", text: "Current patch", truncated: false }
    }
    throw new Error(`Unexpected method ${method}`)
  })
  const view = render(
    <WorkspaceChanges cwd="/first" apiBase="http://localhost" />,
  )
  view.rerender(<WorkspaceChanges cwd="/second" apiBase="http://localhost" />)
  await screen.findByText("Loading diff…")
  view.rerender(<WorkspaceChanges cwd="/third" apiBase="http://localhost" />)
  await screen.findByText("Current patch")
  await act(async () => {
    previousStatus({ repository: true, branch: "stale", entries: [] })
    previousDiff({ path: "same.ts", text: "Stale patch", truncated: false })
  })
  expect(screen.getByText("current")).toBeDefined()
  expect(screen.getByText("Current patch")).toBeDefined()
  expect(screen.queryByText("stale")).toBeNull()
  expect(screen.queryByText("Stale patch")).toBeNull()
})
