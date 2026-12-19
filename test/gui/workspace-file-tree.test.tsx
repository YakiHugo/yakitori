// @vitest-environment happy-dom
import { act, cleanup, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { WorkspaceFileTree } from "../../src/gui/components/workspace-file-tree.tsx"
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
  request.mockReset()
  useSessionStore.setState(createInitialSessionState())
})
afterEach(cleanup)

function listing(
  entries: WorkspaceListResponse["entries"],
): WorkspaceListResponse {
  return { cwd: "/repo", path: ".", entries, truncated: false }
}
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((complete) => {
    resolve = complete
  })
  return { promise, resolve }
}

it("discards an old root response when the workspace changes", async () => {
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
