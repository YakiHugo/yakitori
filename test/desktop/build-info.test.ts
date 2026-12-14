import { execFile } from "node:child_process"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { afterEach, describe, expect, it } from "vitest"
import { prepareDesktopBuildInfo } from "../../scripts/build-desktop-info.ts"
import { parseDesktopBuildInfo } from "../../src/desktop/build-info.ts"

const repository = "YakiHugo/yakitori"
const run = promisify(execFile)

describe("desktop build identity from the checkout", () => {
  const roots: string[] = []
  afterEach(async () => {
    await Promise.all(
      roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
    )
  })

  async function checkout(remote = "git@github.com:YakiHugo/yakitori.git") {
    const root = await mkdtemp(join(tmpdir(), "yakitori-build-info-"))
    roots.push(root)
    await writeFile(join(root, "package.json"), '{"version":"1.2.3"}\n')
    await writeFile(join(root, ".gitignore"), "dist/\n")
    await run("git", ["init", "-q", root])
    await run("git", ["-C", root, "add", "."])
    await run("git", [
      "-C",
      root,
      "-c",
      "user.name=Build test",
      "-c",
      "user.email=build@example.test",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-qm",
      "fixture",
    ])
    await run("git", ["-C", root, "remote", "add", "origin", remote])
    return root
  }

  it("records identity and ignores generated build output while detecting preexisting source changes", async () => {
    const cwd = await checkout()
    await mkdir(join(cwd, "dist"))
    await writeFile(join(cwd, "dist", "build-info.json"), "{}")
    const clean = await prepareDesktopBuildInfo({
      cwd,
      env: {},
      builtAt: new Date("2026-11-15T00:00:00Z"),
    })
    expect(clean).toEqual({
      repository,
      version: "1.2.3",
      commit: expect.stringMatching(/^[a-f0-9]{40}$/),
      dirty: false,
      builtAt: "2026-11-15T00:00:00.000Z",
      platform: "darwin",
      arch: "arm64",
    })
    // The installed app reads the same file back through the parser.
    expect(parseDesktopBuildInfo(JSON.parse(JSON.stringify(clean)))).toEqual(
      clean,
    )
    await writeFile(join(cwd, "source.ts"), "export const changed = true\n")
    expect((await prepareDesktopBuildInfo({ cwd, env: {} })).dirty).toBe(true)
  })

  it.each([
    "https://github.com/YakiHugo/yakitori.git",
    "ssh://git@github.com/YakiHugo/yakitori.git",
  ])("safely resolves GitHub origin %s", async (remote) => {
    const cwd = await checkout(remote)
    expect((await prepareDesktopBuildInfo({ cwd, env: {} })).repository).toBe(
      repository,
    )
  })

  it.each([
    "https://evil.test/YakiHugo/yakitori.git",
    "https://github.com/unknown/repository.git",
    "git@github.com:unknown/repository.git",
    "https://github.com/YakiHugo/yakitori.git?token=secret",
  ])("rejects an unknown or non-GitHub origin %s", async (remote) => {
    const cwd = await checkout(remote)
    await expect(prepareDesktopBuildInfo({ cwd, env: {} })).rejects.toThrow()
  })

  it("rejects untrusted repository overrides", async () => {
    const cwd = await checkout()
    await expect(
      prepareDesktopBuildInfo({
        cwd,
        env: { GITHUB_REPOSITORY: "unknown/repo" },
      }),
    ).rejects.toThrow(/require the YakiHugo/)
  })
})

describe("installed build identity", () => {
  const build = {
    repository,
    version: "0.0.0",
    commit: "a".repeat(40),
    dirty: false,
    builtAt: "2026-11-15T01:02:03.000Z",
    platform: "darwin",
    arch: "arm64",
  }

  it("reads apps built before CI release fields were removed", () => {
    expect(
      parseDesktopBuildInfo({
        ...build,
        channel: "main",
        buildNumber: 42,
        buildAttempt: 2,
      }),
    ).toEqual(build)
  })

  it.each([
    { repository: "other/repo" },
    { commit: "HEAD" },
    { builtAt: "yesterday" },
    { arch: "x64" },
  ])("rejects an untrusted or malformed identity %o", (override) => {
    expect(() => parseDesktopBuildInfo({ ...build, ...override })).toThrow(
      /trusted repository/,
    )
  })
})
