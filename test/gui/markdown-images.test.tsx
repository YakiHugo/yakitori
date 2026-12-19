// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { MarkdownView } from "../../src/gui/components/markdown.tsx"
import { clearAssetAccessCache } from "../../src/gui/lib/asset-access.ts"
import { useSessionStore } from "../../src/gui/store/renderer-stores.ts"

const { request, getClient } = vi.hoisted(() => {
  const request =
    vi.fn<
      (method: string, params: Record<string, unknown>) => Promise<unknown>
    >()
  return { request, getClient: vi.fn(() => ({ request })) }
})
vi.mock("../../src/gui/lib/rpc-client.ts", () => ({
  getAppRpcClient: getClient,
}))

function assetResponse(overrides?: Partial<Record<string, unknown>>) {
  return {
    url: "/api/assets/tok_1/diagram.png",
    expiresAt: Date.now() + 3_600_000,
    mimeType: "image/png",
    revision: "1:2:3:4:5",
    width: 16,
    height: 16,
    ...overrides,
  }
}

beforeEach(() => {
  clearAssetAccessCache()
  request.mockReset()
  getClient.mockClear()
  request.mockResolvedValue(assetResponse())
  useSessionStore.setState({ apiBase: "http://localhost:9999" })
})
afterEach(() => {
  clearAssetAccessCache()
  cleanup()
})

it("defaults to restricted/workspace-only when no conversation context is provided", () => {
  const { rerender } = render(<MarkdownView text="![Chart](chart.png)" />)
  expect(screen.queryByRole("img")).toBeNull()
  expect(screen.getByText("Image unavailable · Chart")).toBeTruthy()
  expect(request).not.toHaveBeenCalled()

  rerender(
    <MarkdownView text="![Chart](/outside/chart.png)" workspaceRoot="/repo" />,
  )
  expect(screen.queryByRole("img")).toBeNull()
  expect(screen.getByText("Image unavailable · Chart")).toBeTruthy()
  expect(request).not.toHaveBeenCalled()
})

it("performs one controlled asset refresh on image load error and then fails cleanly", async () => {
  request
    .mockResolvedValueOnce(
      assetResponse({ url: "/api/assets/tok_stale/chart.png" }),
    )
    .mockResolvedValueOnce(
      assetResponse({ url: "/api/assets/tok_fresh/chart.png" }),
    )
  render(
    <MarkdownView
      text="![Chart](/outside/chart.png)"
      imageScope="conversation"
      sessionId="session_1"
    />,
  )
  const first = await screen.findByRole("img", { name: "Chart" })
  expect(first.getAttribute("src")).toBe(
    "http://localhost:9999/api/assets/tok_stale/chart.png",
  )
  fireEvent.error(first)
  const refreshed = await screen.findByRole("img", { name: "Chart" })
  await waitFor(() =>
    expect(refreshed.getAttribute("src")).toBe(
      "http://localhost:9999/api/assets/tok_fresh/chart.png",
    ),
  )
  expect(request).toHaveBeenCalledTimes(2)
  fireEvent.error(refreshed)
  expect(await screen.findByText("Image unavailable · Chart")).toBeTruthy()
  expect(request).toHaveBeenCalledTimes(2)
})

it("coalesces duplicate concurrent asset requests across identical images", async () => {
  render(
    <MarkdownView
      text={"![One](chart.png)\n\n![Two](chart.png)"}
      workspaceRoot="/repo"
    />,
  )
  await screen.findByRole("img", { name: "One" })
  await screen.findByRole("img", { name: "Two" })
  expect(request).toHaveBeenCalledTimes(1)
})

it("discards late bytes when the source or workspace context changes", async () => {
  let finish!: (value: unknown) => void
  request
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        }),
    )
    .mockResolvedValueOnce(
      assetResponse({ url: "/api/assets/tok_new/chart.png" }),
    )
  const { rerender } = render(
    <MarkdownView text="![Chart](chart.png)" workspaceRoot="/old" />,
  )
  rerender(<MarkdownView text="![Chart](chart.png)" workspaceRoot="/new" />)
  await screen.findByRole("img", { name: "Chart" })
  await act(async () =>
    finish(assetResponse({ url: "/api/assets/tok_old/chart.png" })),
  )
  expect(screen.getByRole("img", { name: "Chart" }).getAttribute("src")).toBe(
    "http://localhost:9999/api/assets/tok_new/chart.png",
  )
  expect(request).toHaveBeenLastCalledWith("assets/createUrl", {
    resource: { kind: "workspace-image", cwd: "/new", path: "chart.png" },
  })
})

it.each([
  "/outside/report.pdf",
  "/etc/passwd",
  "/outside/.git/chart.png",
  "/dev/fd/3.png",
  "\\\\server\\share\\chart.png",
  "%5C%5Cserver%5Cshare%5Cchart.png",
  "file://///server/share/chart.png",
  "~/Pictures/chart.png",
])("blocks unsafe or non-image external absolute source %s", (source) => {
  render(
    <MarkdownView
      text={`![Chart](${source})`}
      workspaceRoot="/repo"
      imageScope="conversation"
    />,
  )
  expect(screen.queryByRole("img")).toBeNull()
  expect(screen.getByText("Image unavailable · Chart")).toBeTruthy()
  expect(request).not.toHaveBeenCalled()
})

it.each([
  "file:///outside/chart.png",
  "/outside/chart.png",
  "../../outside/chart.png",
])("keeps Markdown document previews contained within the workspace root for %s", async (source) => {
  render(
    <MarkdownView
      text={`![Chart](${source})`}
      workspaceRoot="/repo"
      documentPath="/repo/docs/README.md"
      imageScope="workspace-document"
    />,
  )
  await screen.findByText("Image unavailable · Chart")
  expect(request).not.toHaveBeenCalled()
})
