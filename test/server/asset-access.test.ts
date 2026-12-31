import {
  mkdir,
  mkdtemp,
  open,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, it } from "vitest"
import {
  AssetAccessError,
  createAssetAccess,
} from "../../src/server/asset-access.ts"
import { createYakitoriHttpServer } from "../../src/server/http.ts"
import type { ServerHandlers } from "../../src/server/session-handler-contract.ts"

const pngBytes = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAGUlEQVQokWP4z8BAEmIY1cAwGkr/h2vSAACQ+f8BxdOlvwAAAABJRU5ErkJggg==",
  "base64",
)
const svgBytes = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16"/></svg>',
  "utf8",
)
// Mono 8 kHz PCM WAV with one 16-bit sample.
const wavBytes = Buffer.from(
  "524946462600000057415645666d74201000000001000100401f0000803e00000200100064617461020000003412",
  "hex",
)

let root: string
let workspace: string
let internalStore: string
let externalDir: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "yakitori-asset-access-"))
  workspace = join(root, "workspace")
  internalStore = join(root, "internal-store")
  externalDir = join(root, "external")
  await Promise.all([
    mkdir(join(workspace, "docs", "assets"), { recursive: true }),
    mkdir(join(workspace, ".git"), { recursive: true }),
    mkdir(join(internalStore, "provider-keys"), { recursive: true }),
    mkdir(externalDir, { recursive: true }),
  ])
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

async function startHttpFixture(
  options: Parameters<typeof createAssetAccess>[0],
) {
  const staticDir = join(root, "gui-dist")
  await mkdir(staticDir, { recursive: true })
  await writeFile(join(staticDir, "index.html"), "<html>spa-fallback</html>")
  const assetAccess = createAssetAccess(options)
  const server = createYakitoriHttpServer({
    handlers: {} as ServerHandlers,
    assetAccess,
    staticAssets: { directory: staticDir },
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const port = (server.address() as AddressInfo).port
  const baseUrl = `http://127.0.0.1:${port}`
  return {
    assetAccess,
    baseUrl,
    async close() {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      )
    },
  }
}

it("streams verified workspace assets and external conversation images through opaque URLs", async () => {
  const workspacePng = join(workspace, "docs", "assets", "chart one.png")
  const externalPng = join(externalDir, "sidebar-dark.png")
  const externalSvg = join(externalDir, "diagram.svg")
  await Promise.all([
    writeFile(workspacePng, pngBytes),
    writeFile(join(workspace, "sample.wav"), wavBytes),
    writeFile(externalPng, pngBytes),
    writeFile(externalSvg, svgBytes),
  ])
  const fixture = await startHttpFixture({ internalRoots: [internalStore] })
  try {
    const wsGrant = await fixture.assetAccess.createUrl({
      kind: "workspace-image",
      cwd: workspace,
      path: "docs/assets/chart one.png",
    })
    expect(wsGrant.url).toMatch(/^\/api\/assets\/[^/]+\/chart%20one\.png$/)
    expect(wsGrant.url).not.toContain(workspace)
    expect(wsGrant.mimeType).toBe("image/png")
    expect(wsGrant.width).toBe(16)
    expect(wsGrant.height).toBe(16)

    const wsResponse = await fetch(`${fixture.baseUrl}${wsGrant.url}`)
    expect(wsResponse.status).toBe(200)
    expect(wsResponse.headers.get("content-type")).toBe("image/png")
    expect(wsResponse.headers.get("cache-control")).toBe("private, no-store")
    expect(wsResponse.headers.get("x-content-type-options")).toBe("nosniff")
    expect(wsResponse.headers.get("referrer-policy")).toBe("no-referrer")
    expect(wsResponse.headers.get("content-security-policy")).toBe(
      "sandbox; default-src 'none'",
    )
    expect(Buffer.from(await wsResponse.arrayBuffer())).toEqual(pngBytes)

    const etag = wsResponse.headers.get("etag")
    if (!etag) throw new Error("Expected ETag header")
    const cached = await fetch(`${fixture.baseUrl}${wsGrant.url}`, {
      headers: { "If-None-Match": etag },
    })
    expect(cached.status).toBe(304)

    const audio = await fixture.assetAccess.createUrl({
      kind: "workspace-media",
      cwd: workspace,
      path: "sample.wav",
    })
    expect(audio.mimeType).toBe("audio/wav")
    const wav = await fetch(`${fixture.baseUrl}${audio.url}`)
    expect(wav.status).toBe(200)
    expect(wav.headers.get("content-type")).toBe("audio/wav")
    expect(Buffer.from(await wav.arrayBuffer())).toEqual(wavBytes)

    const extGrant = await fixture.assetAccess.createUrl({
      kind: "conversation-image",
      cwd: workspace,
      path: externalPng,
      sessionId: "session_test",
    })
    expect(extGrant.url).not.toContain(externalDir)
    const extResponse = await fetch(`${fixture.baseUrl}${extGrant.url}`)
    expect(extResponse.status).toBe(200)
    expect(Buffer.from(await extResponse.arrayBuffer())).toEqual(pngBytes)

    const svgGrant = await fixture.assetAccess.createUrl({
      kind: "conversation-image",
      path: externalSvg,
    })
    expect(svgGrant.mimeType).toBe("image/svg+xml")
    const svgResponse = await fetch(`${fixture.baseUrl}${svgGrant.url}`)
    expect(svgResponse.status).toBe(200)
    expect(svgResponse.headers.get("content-type")).toBe("image/svg+xml")
    expect(svgResponse.headers.get("content-security-policy")).toBe(
      "sandbox; default-src 'none'",
    )
    expect(await svgResponse.text()).toBe(svgBytes.toString("utf8"))
  } finally {
    await fixture.close()
  }
})

it("limits internal chat images to the session's current files at grant and read time", async () => {
  const store = await realpath(internalStore)
  const files = join(store, "sessions", "files")
  const own = join(files, "rollout_one")
  const other = join(files, "rollout_one_more")
  const image = join(own, "demo.png")
  await Promise.all(
    [own, other].map((path) => mkdir(path, { recursive: true })),
  )
  await Promise.all([
    writeFile(image, pngBytes),
    writeFile(join(other, "demo.png"), pngBytes),
    writeFile(join(store, "provider-keys", "demo.png"), pngBytes),
    symlink(other, join(own, "redirect")),
  ])

  let current = own
  const fixture = await startHttpFixture({
    internalRoots: [store, join(store, "sessions")],
    resolveSessionFilesRoot: async (id) =>
      id === "session_test" ? current : undefined,
  })
  try {
    const resource = {
      kind: "conversation-image",
      cwd: workspace,
      sessionId: "session_test",
      path: image,
    } as const
    const grant = await fixture.assetAccess.createUrl(resource)
    const url = `${fixture.baseUrl}${grant.url}`
    const response = await fetch(url)
    expect(response.status).toBe(200)
    expect(Buffer.from(await response.arrayBuffer())).toEqual(pngBytes)

    for (const blocked of [
      { kind: "conversation-image", path: image },
      { ...resource, sessionId: "rollout_one" },
      { ...resource, path: join(other, "demo.png") },
      { ...resource, path: join(own, "redirect", "demo.png") },
      { ...resource, path: join(store, "provider-keys", "demo.png") },
      { kind: "workspace-image", cwd: own, path: "demo.png" },
    ] as const) {
      await expect(
        fixture.assetAccess.createUrl(blocked),
      ).rejects.toMatchObject({
        code: "forbidden",
      })
    }

    current = other
    expect((await fetch(url)).status).toBe(404)
  } finally {
    await fixture.close()
  }
})

it("delivers the first TIFF page as a displayable PNG only for a validated workspace image", async () => {
  const { default: sharp } = await import("sharp")
  const path = "scan.tif"
  await writeFile(
    join(workspace, path),
    await sharp(pngBytes).tiff().toBuffer(),
  )
  const fixture = await startHttpFixture({})
  try {
    const grant = await fixture.assetAccess.createUrl({
      kind: "workspace-image",
      cwd: workspace,
      path,
    })
    expect(grant.mimeType).toBe("image/png")
    const response = await fetch(`${fixture.baseUrl}${grant.url}`)
    expect(response.headers.get("content-type")).toBe("image/png")
    const bytes = Buffer.from(await response.arrayBuffer())
    expect(bytes.length).toBe(Number(response.headers.get("content-length")))
    expect(await sharp(bytes).metadata()).toMatchObject({
      format: "png",
      width: 16,
      height: 16,
    })
    await writeFile(join(workspace, path), pngBytes)
    expect((await fetch(`${fixture.baseUrl}${grant.url}`)).status).toBe(404)
  } finally {
    await fixture.close()
  }
})

it("serves ranges beyond the image limit and rejects stale media URLs after an in-place rewrite", async () => {
  const resource = {
    kind: "workspace-media",
    cwd: workspace,
    path: "clip.mp4",
  } as const
  await using video = await open(join(workspace, resource.path), "w")
  // A 24-byte ftyp box followed by an mdat extending to EOF.
  await video.write("\0\0\0\x18ftypisom\0\0\x02\0isommp42\0\0\0\0mdat")
  const start = 16 * 1024 * 1024
  await video.write("old!", start)
  const size = start + 4
  await video.utimes(1, 1) // Keep the rewrite distinct even on coarse clocks.

  const fixture = await startHttpFixture({ internalRoots: [internalStore] })
  try {
    const range = `${start}-${start + 2}`
    const read = (url: string, bytes = range) =>
      fetch(`${fixture.baseUrl}${url}`, {
        headers: { Range: `bytes=${bytes}` },
      })
    const grant = await fixture.assetAccess.createUrl(resource)
    expect(grant.mimeType).toBe("video/mp4")
    const partial = await read(grant.url)
    expect(partial.status).toBe(206)
    expect(partial.headers.get("content-type")).toBe("video/mp4")
    expect(partial.headers.get("accept-ranges")).toBe("bytes")
    expect(partial.headers.get("content-range")).toBe(`bytes ${range}/${size}`)
    expect(partial.headers.get("content-length")).toBe("3")
    expect(Buffer.from(await partial.arrayBuffer())).toEqual(Buffer.from("old"))

    const pastEnd = await read(grant.url, `${size}-`)
    expect(pastEnd.status).toBe(416)
    expect(pastEnd.headers.get("content-range")).toBe(`bytes */${size}`)

    await video.write("new!", start)
    expect((await read(grant.url)).status).toBe(404)
    const fresh = await fixture.assetAccess.createUrl(resource)
    const updated = await read(fresh.url)
    expect(Buffer.from(await updated.arrayBuffer())).toEqual(Buffer.from("new"))
  } finally {
    await fixture.close()
  }
})

it("rejects tampered tokens, sibling guesses, expired grants (even with matching ETag), and never falls back to SPA", async () => {
  const image = join(externalDir, "shot.png")
  const sibling = join(externalDir, "sibling.png")
  await Promise.all([writeFile(image, pngBytes), writeFile(sibling, pngBytes)])
  let clock = 1_000
  const fixture = await startHttpFixture({
    internalRoots: [internalStore],
    ttlMs: 5_000,
    now: () => clock,
  })
  try {
    const grant = await fixture.assetAccess.createUrl({
      kind: "conversation-image",
      path: image,
    })
    const token = grant.url.split("/")[3]
    if (!token) throw new Error("Expected opaque asset token")
    const first = await fetch(`${fixture.baseUrl}${grant.url}`)
    expect(first.status).toBe(200)
    const etag = first.headers.get("etag")
    if (!etag) throw new Error("Expected ETag header")

    const siblingResponse = await fetch(
      `${fixture.baseUrl}/api/assets/${token}/sibling.png`,
    )
    expect(siblingResponse.status).toBe(404)
    expect(siblingResponse.headers.get("content-type")).toContain(
      "application/json",
    )

    const tampered = await fetch(
      `${fixture.baseUrl}/api/assets/${token}x/shot.png`,
    )
    expect(tampered.status).toBe(404)
    expect(await tampered.text()).not.toContain("spa-fallback")

    clock = 6_001
    const expired = await fetch(`${fixture.baseUrl}${grant.url}`, {
      headers: { "If-None-Match": etag },
    })
    expect(expired.status).toBe(404)

    const second = await fixture.assetAccess.createUrl({
      kind: "conversation-image",
      path: image,
    })
    fixture.assetAccess.revokeAll()
    expect((await fetch(`${fixture.baseUrl}${second.url}`)).status).toBe(404)
  } finally {
    await fixture.close()
  }
})

it("invalidates a grant when the file is replaced or overwritten with non-image bytes", async () => {
  const image = join(externalDir, "mutable.png")
  await writeFile(image, pngBytes)
  const fixture = await startHttpFixture({ internalRoots: [internalStore] })
  try {
    const grant = await fixture.assetAccess.createUrl({
      kind: "conversation-image",
      path: image,
    })
    expect((await fetch(`${fixture.baseUrl}${grant.url}`)).status).toBe(200)

    // In-place overwrite with non-image bytes is rejected on re-inspection.
    await writeFile(image, "not a png anymore")
    expect((await fetch(`${fixture.baseUrl}${grant.url}`)).status).toBe(404)

    // Restore valid PNG in-place (same inode), then replace inode via rename.
    await writeFile(image, pngBytes)
    expect((await fetch(`${fixture.baseUrl}${grant.url}`)).status).toBe(200)
    const replacement = join(externalDir, "replacement.png")
    await writeFile(replacement, pngBytes)
    await rename(replacement, image)
    expect((await fetch(`${fixture.baseUrl}${grant.url}`)).status).toBe(404)
  } finally {
    await fixture.close()
  }
})

it("rejects mismatched asset types and paths outside each grant's scope", async () => {
  const fakePng = join(externalDir, "fake.png")
  const wrongExt = join(externalDir, "actually-png.jpg")
  const fakeSvg = join(externalDir, "fake.svg")
  const pdf = join(externalDir, "doc.pdf")
  const gitPng = join(workspace, ".git", "secret.png")
  const internalPng = join(internalStore, "provider-keys", "key.png")
  const validOutside = join(externalDir, "valid.png")
  const outsideAudio = join(externalDir, "sample.wav")
  const externalSymlink = join(externalDir, "link.png")
  const workspaceEscape = join(workspace, "escape.png")
  const internalDirLink = join(externalDir, "link-to-internal")
  await Promise.all([
    writeFile(fakePng, "plain text pretending to be png"),
    writeFile(wrongExt, pngBytes),
    writeFile(fakeSvg, "just plain text without svg markup"),
    writeFile(pdf, "%PDF-1.4\n"),
    writeFile(gitPng, pngBytes),
    writeFile(internalPng, pngBytes),
    writeFile(validOutside, pngBytes),
    writeFile(outsideAudio, wavBytes),
    writeFile(join(workspace, "fake.mp4"), wavBytes),
    writeFile(join(workspace, "fake.pdf"), pngBytes),
    writeFile(join(workspace, "fake.avif"), wavBytes),
  ])
  await symlink(validOutside, externalSymlink)
  await symlink(validOutside, workspaceEscape)
  await symlink(outsideAudio, join(workspace, "escape.wav"))
  await symlink(join(internalStore, "provider-keys"), internalDirLink)

  const assetAccess = createAssetAccess({ internalRoots: [internalStore] })

  for (const resource of [
    { kind: "conversation-image", path: fakePng },
    { kind: "conversation-image", path: wrongExt },
    { kind: "conversation-image", path: fakeSvg },
    { kind: "conversation-image", path: pdf },
    { kind: "conversation-image", path: outsideAudio },
    { kind: "conversation-image", path: gitPng },
    { kind: "conversation-image", path: internalPng },
    { kind: "conversation-image", path: join(internalDirLink, "key.png") },
    { kind: "conversation-image", path: externalSymlink },
    {
      kind: "conversation-image",
      cwd: workspace,
      path: "../external/valid.png",
    },
    { kind: "conversation-image", cwd: workspace, path: "escape.png" },
    { kind: "conversation-image", path: "\\\\server\\share\\shot.png" },
    { kind: "conversation-image", path: "/dev/null" },
    { kind: "workspace-image", cwd: workspace, path: "../external/valid.png" },
    { kind: "workspace-image", cwd: workspace, path: "escape.png" },
    { kind: "workspace-image", cwd: workspace, path: ".git/secret.png" },
    { kind: "workspace-media", cwd: workspace, path: "fake.mp4" },
    { kind: "workspace-media", cwd: workspace, path: "escape.wav" },
    { kind: "workspace-pdf", cwd: workspace, path: "fake.pdf" },
    { kind: "workspace-image", cwd: workspace, path: "fake.avif" },
  ] as const) {
    await expect(assetAccess.createUrl(resource)).rejects.toBeInstanceOf(
      AssetAccessError,
    )
  }

  const restricted = createAssetAccess({
    internalRoots: [internalStore],
    allowExternalConversationImages: false,
  })
  const wsImage = join(workspace, "in-workspace.png")
  await writeFile(wsImage, pngBytes)
  await expect(
    restricted.createUrl({
      kind: "conversation-image",
      cwd: workspace,
      path: wsImage,
    }),
  ).resolves.toMatchObject({ mimeType: "image/png" })
  await expect(
    restricted.createUrl({
      kind: "conversation-image",
      cwd: workspace,
      path: validOutside,
    }),
  ).rejects.toMatchObject({ code: "forbidden" })
})
