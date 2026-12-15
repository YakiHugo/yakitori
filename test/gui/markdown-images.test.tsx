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
import { conversationFindRanges } from "../../src/gui/components/conversation-find-text.ts"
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

it.each([
  ["./figures/chart%20one.png", "./figures/chart one.png"],
  ["/repo/figures/chart.png", "figures/chart.png"],
  ["file:///repo/figures/chart%20one.png", "figures/chart one.png"],
])("loads workspace image %s through the asset URL boundary", async (source, path) => {
  render(<MarkdownView text={`![Chart](${source})`} workspaceRoot="/repo" />)
  const image = await screen.findByRole("img", { name: "Chart" })
  await waitFor(() =>
    expect(image.getAttribute("src")).toBe(
      "http://localhost:9999/api/assets/tok_1/diagram.png",
    ),
  )
  expect(image.getAttribute("width")).toBe("16")
  expect(image.getAttribute("height")).toBe("16")
  expect(request).toHaveBeenCalledExactlyOnceWith("assets/createUrl", {
    resource: { kind: "workspace-image", cwd: "/repo", path },
  })
})

it("resolves README images from the document directory within the original workspace", async () => {
  render(
    <MarkdownView
      text="![Chart](../images/chart.png?raw=true#section)"
      workspaceRoot="/repo"
      documentPath="/repo/docs/README.md"
    />,
  )
  await waitFor(() =>
    expect(request).toHaveBeenCalledExactlyOnceWith("assets/createUrl", {
      resource: {
        kind: "workspace-image",
        cwd: "/repo",
        path: "images/chart.png",
      },
    }),
  )
  expect(
    (await screen.findByRole("img", { name: "Chart" })).getAttribute("src"),
  ).toBe("http://localhost:9999/api/assets/tok_1/diagram.png#section")
})

it.each([
  "https://example.com/chart.png",
  "http://localhost:8080/chart.png",
  "//example.com/chart.png",
  "data:image/png;base64,aW1hZ2U=",
  "data:image/svg+xml,%3Csvg%20xmlns=%22http://www.w3.org/2000/svg%22/%3E",
])("keeps browser-displayable image source %s", (source) => {
  render(<MarkdownView text={`![Chart](${source})`} workspaceRoot="/repo" />)
  expect(screen.getByRole("img", { name: "Chart" }).getAttribute("src")).toBe(
    source,
  )
  expect(request).not.toHaveBeenCalled()
})

it.each([
  "data:text/html;base64,PHNjcmlwdD4=",
  "javascript:alert%281%29",
  "file://server/share/chart.png",
  "file:chart.png",
  "#section",
])("renders an unavailable label instead of loading unsupported source %s", (source) => {
  render(
    <MarkdownView
      text={`![Chart](${source})`}
      workspaceRoot="/repo"
      imageContext={{ kind: "conversation", workspaceRoot: "/repo" }}
    />,
  )
  expect(screen.queryByRole("img")).toBeNull()
  expect(screen.getByText("Image unavailable · Chart")).toBeTruthy()
  expect(request).not.toHaveBeenCalled()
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

it("reports missing workspace images and direct image decode failures", async () => {
  request.mockRejectedValue(new Error("File was not found."))
  const { rerender } = render(
    <MarkdownView text="![Chart](missing.png)" workspaceRoot="/repo" />,
  )
  expect(await screen.findByText("Image unavailable · Chart")).toBeTruthy()
  rerender(
    <MarkdownView
      text="![Chart](https://example.com/missing.png)"
      workspaceRoot="/repo"
    />,
  )
  fireEvent.error(screen.getByRole("img", { name: "Chart" }))
  expect(screen.getByText("Image unavailable · Chart")).toBeTruthy()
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
      imageContext={{ kind: "conversation", sessionId: "session_1" }}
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

it("keeps a completed image stable across trailing stream deltas", async () => {
  const { rerender } = render(
    <MarkdownView streaming text="![Chart](chart.png" workspaceRoot="/repo" />,
  )
  expect(request).not.toHaveBeenCalled()
  rerender(
    <MarkdownView streaming text="![Chart](chart.png)" workspaceRoot="/repo" />,
  )
  const image = await screen.findByRole("img", { name: "Chart" })
  rerender(
    <MarkdownView
      streaming
      text="![Chart](chart.png)\n\nMore text"
      workspaceRoot="/repo"
    />,
  )
  expect(screen.getByRole("img", { name: "Chart" })).toBe(image)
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

it("uses the explicit API environment while retaining the message workspace", async () => {
  useSessionStore.setState({
    execution: {
      ...useSessionStore.getState().execution,
      workingDirectory: "/selected",
    },
  })
  render(
    <MarkdownView
      text="![Chart](chart.png)"
      workspaceRoot="/parked"
      apiBase="http://localhost:7777"
    />,
  )
  await screen.findByRole("img", { name: "Chart" })
  expect(getClient).toHaveBeenCalledExactlyOnceWith("http://localhost:7777")
  expect(request).toHaveBeenCalledExactlyOnceWith("assets/createUrl", {
    resource: { kind: "workspace-image", cwd: "/parked", path: "chart.png" },
  })
})

it.each([
  ["/outside/scratch/chart.png", "/outside/scratch/chart.png", ""],
  [
    "file:///outside/scratch/chart%20one.png#preview",
    "/outside/scratch/chart one.png",
    "#preview",
  ],
  ["file://localhost/outside/chart.png", "/outside/chart.png", ""],
  ["C:\\outside\\scratch\\chart.png", "C:\\outside\\scratch\\chart.png", ""],
])("delegates absolute conversation image %s to the server without fabricating cwd", async (source, path, fragment) => {
  render(
    <MarkdownView
      text={`![Chart](${source})`}
      workspaceRoot="/repo"
      imageContext={{
        kind: "conversation",
        workspaceRoot: "/repo",
        sessionId: "session_abc",
      }}
    />,
  )
  const image = await screen.findByRole("img", { name: "Chart" })
  await waitFor(() =>
    expect(image.getAttribute("src")).toBe(
      `http://localhost:9999/api/assets/tok_1/diagram.png${fragment}`,
    ),
  )
  expect(request).toHaveBeenCalledExactlyOnceWith("assets/createUrl", {
    resource: {
      kind: "conversation-image",
      cwd: "/repo",
      path,
      sessionId: "session_abc",
    },
  })
})

it("loads an absolute conversation image even when no workspace root is attached", async () => {
  render(
    <MarkdownView
      text="![Chart](/outside/chart.png)"
      imageContext={{ kind: "conversation", sessionId: "session_abc" }}
    />,
  )
  const image = await screen.findByRole("img", { name: "Chart" })
  await waitFor(() =>
    expect(image.getAttribute("src")).toBe(
      "http://localhost:9999/api/assets/tok_1/diagram.png",
    ),
  )
  expect(request).toHaveBeenCalledExactlyOnceWith("assets/createUrl", {
    resource: {
      kind: "conversation-image",
      path: "/outside/chart.png",
      sessionId: "session_abc",
    },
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
      imageContext={{ kind: "conversation", workspaceRoot: "/repo" }}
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
      imageContext={{
        kind: "workspace-document",
        workspaceRoot: "/repo",
        documentPath: "/repo/docs/README.md",
      }}
    />,
  )
  await screen.findByText("Image unavailable · Chart")
  expect(request).not.toHaveBeenCalled()
})

it("renders a replacement source after an earlier decode failure", () => {
  const { rerender } = render(
    <MarkdownView text="![Chart](https://example.com/old.png)" />,
  )
  fireEvent.error(screen.getByRole("img", { name: "Chart" }))
  expect(screen.getByText("Image unavailable · Chart")).toBeTruthy()
  rerender(<MarkdownView text="![Chart](https://example.com/new.png)" />)
  expect(screen.getByRole("img", { name: "Chart" }).getAttribute("src")).toBe(
    "https://example.com/new.png",
  )
  expect(screen.queryByText("Image unavailable · Chart")).toBeNull()
})

it("excludes image loading and failure labels from conversation text search", async () => {
  let reject!: (error: Error) => void
  request.mockImplementationOnce(
    () =>
      new Promise((_resolve, fail) => {
        reject = fail
      }),
  )
  const { container } = render(
    <MarkdownView text="Chart ![Chart](missing.png)" workspaceRoot="/repo" />,
  )
  expect(screen.getByRole("status").textContent).toContain("Chart")
  expect(conversationFindRanges(container, "Chart")).toHaveLength(1)
  await act(async () => reject(new Error("Missing image")))
  expect(screen.getByText("Image unavailable · Chart")).toBeTruthy()
  expect(conversationFindRanges(container, "Chart")).toHaveLength(1)
})
