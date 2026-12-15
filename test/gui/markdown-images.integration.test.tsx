// @vitest-environment happy-dom
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { cleanup, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { MarkdownView } from "../../src/gui/components/markdown.tsx"
import { clearAssetAccessCache } from "../../src/gui/lib/asset-access.ts"
import type { AssetCreateUrlParams } from "../../src/protocol/asset-access.ts"
import {
  type AssetAccessService,
  createAssetAccess,
} from "../../src/server/asset-access.ts"

const { request } = vi.hoisted(() => ({
  request:
    vi.fn<(method: string, params: AssetCreateUrlParams) => Promise<unknown>>(),
}))
vi.mock("../../src/gui/lib/rpc-client.ts", () => ({
  getAppRpcClient: () => ({ request }),
}))

const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jqWQAAAAASUVORK5CYII="
const pngBytes = Buffer.from(png, "base64")
let root: string
let cwd: string
let internalStore: string
let assetAccess: AssetAccessService

beforeEach(async () => {
  clearAssetAccessCache()
  root = await mkdtemp(join(tmpdir(), "yakitori-markdown-images-"))
  cwd = join(root, "project")
  internalStore = join(root, "yakitori-internal")
  await mkdir(join(cwd, "docs", "assets"), { recursive: true })
  await mkdir(join(cwd, "images"))
  await mkdir(join(internalStore, "provider-keys"), { recursive: true })
  await writeFile(join(cwd, "docs", "assets", "chart one.png"), pngBytes)
  await writeFile(join(cwd, "images", "chart.png"), pngBytes)
  assetAccess = createAssetAccess({ internalRoots: [internalStore] })
  request.mockReset()
  request.mockImplementation(async (method, params) => {
    expect(method).toBe("assets/createUrl")
    return assetAccess.createUrl(params.resource)
  })
})

afterEach(async () => {
  assetAccess.revokeAll()
  clearAssetAccessCache()
  cleanup()
  await rm(root, { recursive: true, force: true })
})

async function readIssuedBytes(src: string | null): Promise<Buffer> {
  if (!src) throw new Error("Expected image src")
  const parsed = new URL(src)
  const [, api, assets, token, encodedName] = parsed.pathname.split("/")
  expect([api, assets]).toEqual(["api", "assets"])
  if (!token || !encodedName) throw new Error("Expected asset route segments")
  const resolved = await assetAccess.resolveHttp({
    token,
    filename: decodeURIComponent(encodedName),
  })
  expect(resolved?.kind).toBe("stream")
  if (resolved?.kind !== "stream") throw new Error("Expected image stream")
  const chunks: Buffer[] = []
  for await (const chunk of resolved.stream) chunks.push(Buffer.from(chunk))
  return Buffer.concat(chunks)
}

it("renders actual workspace bytes from relative, absolute, file-URL and README image sources", async () => {
  const chart = join(cwd, "docs", "assets", "chart one.png")
  const cases = [
    { source: "docs/assets/chart%20one.png" },
    { source: chart.replaceAll(" ", "%20") },
    { source: pathToFileURL(chart).href },
    {
      source: "./assets/chart%20one.png",
      documentPath: join(cwd, "docs", "README.md"),
    },
    {
      source: "../images/chart.png",
      documentPath: join(cwd, "docs", "README.md"),
    },
  ]
  for (const { source, documentPath } of cases) {
    clearAssetAccessCache()
    const { unmount } = render(
      <MarkdownView
        text={`![Actual chart](${source})`}
        workspaceRoot={cwd}
        documentPath={documentPath}
        apiBase="http://127.0.0.1:8787"
      />,
    )
    const img = await screen.findByRole("img", { name: "Actual chart" })
    expect(await readIssuedBytes(img.getAttribute("src"))).toEqual(pngBytes)
    unmount()
  }
  expect(request).toHaveBeenCalledTimes(5)
})

it("loads verified absolute external images in conversation context while keeping document previews, internal roots, spoofed files, relative escapes, symlinks and .git blocked", async () => {
  const outside = join(root, "outside.png")
  const fakePng = join(root, "spoofed.png")
  const outsidePdf = join(root, "outside.pdf")
  const internalPng = join(internalStore, "provider-keys", "secret.png")
  const outsideLinkDir = join(root, "links")
  const outsideLink = join(outsideLinkDir, "linked.png")
  await mkdir(outsideLinkDir)
  await writeFile(outside, pngBytes)
  await writeFile(fakePng, "not actually png bytes")
  await writeFile(outsidePdf, "%PDF-1.4\n")
  await writeFile(internalPng, pngBytes)
  await symlink(outside, outsideLink)
  await symlink(outside, join(cwd, "escape.png"))
  await mkdir(join(cwd, ".git"))
  await writeFile(join(cwd, ".git", "private.png"), pngBytes)

  for (const source of [outside, pathToFileURL(outside).href]) {
    clearAssetAccessCache()
    const { unmount } = render(
      <MarkdownView
        text={`![External](${source})`}
        workspaceRoot={cwd}
        imageContext={{
          kind: "conversation",
          workspaceRoot: cwd,
          sessionId: "session_test",
        }}
        apiBase="http://127.0.0.1:8787"
      />,
    )
    const img = await screen.findByRole("img", { name: "External" })
    expect(await readIssuedBytes(img.getAttribute("src"))).toEqual(pngBytes)
    unmount()
  }

  for (const source of [
    "../outside.png",
    "escape.png",
    ".git/private.png",
    outsideLink,
    outsidePdf,
    fakePng,
    internalPng,
    join(cwd, ".git", "private.png"),
  ]) {
    clearAssetAccessCache()
    const { unmount } = render(
      <MarkdownView
        text={`![Blocked](${source})`}
        workspaceRoot={cwd}
        imageContext={{
          kind: "conversation",
          workspaceRoot: cwd,
          sessionId: "session_test",
        }}
        apiBase="http://127.0.0.1:8787"
      />,
    )
    await screen.findByText("Image unavailable · Blocked")
    expect(screen.queryByRole("img")).toBeNull()
    unmount()
  }

  for (const source of [outside, pathToFileURL(outside).href]) {
    clearAssetAccessCache()
    const { unmount } = render(
      <MarkdownView
        text={`![DocOutside](${source})`}
        workspaceRoot={cwd}
        documentPath={join(cwd, "docs", "README.md")}
        imageContext={{
          kind: "workspace-document",
          workspaceRoot: cwd,
          documentPath: join(cwd, "docs", "README.md"),
        }}
        apiBase="http://127.0.0.1:8787"
      />,
    )
    await screen.findByText("Image unavailable · DocOutside")
    expect(screen.queryByRole("img")).toBeNull()
    unmount()
  }
})
