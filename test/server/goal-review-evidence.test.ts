import { execFileSync } from "node:child_process"
import { existsSync } from "node:fs"
import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import { devNull, tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { inspectGoalEvidence } from "../../src/server/goal-review-evidence.ts"

let root: string
let workspace: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "yakitori-evidence-"))
  workspace = join(root, "workspace")
  await mkdir(workspace)
  await writeFile(join(workspace, "answer.txt"), "alpha\nanswer 42\nomega\n")
})

afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})

const enabled = ["read_file", "grep", "exec_command"]
function inspect(
  request: unknown,
  enabledTools = enabled,
  signal = new AbortController().signal,
) {
  return inspectGoalEvidence({ request, workspace, enabledTools, signal })
}

it("reads only the requested page and searches content using ripgrep's regular expressions", async () => {
  const page = await inspect({
    kind: "read",
    path: "answer.txt",
    offset: 2,
    limit: 1,
  })
  expect(page).toContain("answer 42")
  expect(page).not.toMatch(/alpha|omega/)
  expect(await inspect({ kind: "search", pattern: "answer [0-9]+" })).toContain(
    "answer.txt:2:answer 42",
  )
})

it.each([
  ["read_file", { kind: "read", path: "answer.txt" }],
  ["grep", { kind: "search", pattern: "answer" }],
  ["exec_command", { kind: "diff" }],
] as const)("does not bypass a disabled %s", async (tool, request) => {
  await expect(
    inspect(
      request,
      enabled.filter((name) => name !== tool),
    ),
  ).rejects.toThrow(/disabled/)
})

it("rejects unknown operations, invalid parameters and cancelled requests", async () => {
  for (const request of [
    null,
    { kind: "exec_command", cmd: "echo ignored" },
    { kind: "read" },
    { kind: "read", path: "answer.txt", offset: 0 },
    { kind: "read", path: "answer.txt", limit: 2001 },
    { kind: "search", pattern: "" },
    { kind: "search", pattern: "x", glob: "*" },
    { kind: "diff", args: ["--output=other"] },
  ])
    await expect(inspect(request)).rejects.toThrow()
  await expect(
    inspect({ kind: "read", path: "answer.txt" }, enabled, AbortSignal.abort()),
  ).rejects.toMatchObject({ name: "AbortError" })
})

it("blocks path traversal, Git internals and symlink escapes for every evidence operation", async () => {
  await mkdir(join(workspace, ".git"))
  await writeFile(join(workspace, ".git", "private"), "answer PRIVATE")
  await writeFile(join(root, "outside"), "answer EXTERNAL")
  await symlink(root, join(workspace, "escape"))
  await symlink(join(workspace, ".git"), join(workspace, "internal"))
  for (const path of [
    join(workspace, "answer.txt"),
    "../outside",
    "sub/../answer.txt",
    "C:\\Windows\\outside",
    ".Git/private",
    "internal/private",
    "escape/outside",
  ]) {
    for (const request of [
      { kind: "read", path },
      { kind: "search", path, pattern: "answer" },
      { kind: "diff", path },
    ])
      await expect(inspect(request)).rejects.toThrow(/workspace|\.git/)
  }
  const config = join(root, "ripgreprc")
  await writeFile(config, "--follow\n--fixed-strings\n")
  vi.stubEnv("RIPGREP_CONFIG_PATH", config)
  const matches = await inspect({ kind: "search", pattern: "answer .+" })
  expect(matches).toContain("answer 42")
  expect(matches).not.toMatch(/EXTERNAL|PRIVATE/)
})

function git(...args: string[]) {
  execFileSync(
    "git",
    ["-c", `core.hooksPath=${devNull}`, "-c", "core.fsmonitor=false", ...args],
    {
      cwd: workspace,
      env: {
        PATH: process.env.PATH,
        GIT_CONFIG_GLOBAL: devNull,
        GIT_CONFIG_NOSYSTEM: "1",
        HOME: root,
      },
    },
  )
}

function commitFixture() {
  git("init", "-q")
  git("add", ".")
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.test",
    "commit",
    "-qm",
    "baseline",
  )
}

it("shows staged content before the first commit and never reads a parent repository", async () => {
  git("init", "-q")
  git("add", "answer.txt")
  expect(await inspect({ kind: "diff" })).toContain("+answer 42")
  const nested = join(workspace, "child")
  await mkdir(nested)
  await expect(
    inspectGoalEvidence({
      request: { kind: "diff" },
      workspace: nested,
      enabledTools: enabled,
      signal: new AbortController().signal,
    }),
  ).rejects.toThrow(/workspace root/)
})

it("diffs tracked work without changing the index or invoking configured programs", async () => {
  commitFixture()
  await appendFile(join(workspace, "answer.txt"), "staged text\n")
  git("add", "answer.txt")
  await appendFile(join(workspace, "answer.txt"), "unstaged text\n")
  await writeFile(join(workspace, ".gitattributes"), "*.txt diff=controlled\n")
  const marker = join(root, "ran-hook")
  const command = `touch "${marker}"`
  for (const key of [
    "core.fsmonitor",
    "diff.external",
    "diff.controlled.textconv",
    "diff.controlled.command",
  ])
    git("config", key, command)
  vi.stubEnv("GIT_EXTERNAL_DIFF", command)
  vi.stubEnv("GIT_INDEX_FILE", join(root, "wrong"))
  vi.stubEnv("GIT_DIR", join(root, "other"))
  const index = join(workspace, ".git", "index")
  const before = await readFile(index)
  const diff = await inspect({ kind: "diff" })
  expect(diff).toContain("+staged text")
  expect(diff).toContain("+unstaged text")
  expect(await readFile(index)).toEqual(before)
  expect(existsSync(marker)).toBe(false)
})

it("treats a diff path as a literal and supports deleted files", async () => {
  const path = "--flag;echo unsafe"
  await writeFile(join(workspace, path), "tracked baseline\n")
  commitFixture()
  await rm(join(workspace, path))
  await appendFile(join(workspace, "answer.txt"), "different file\n")
  const diff = await inspect({ kind: "diff", path })
  expect(diff).toContain("-tracked baseline")
  expect(diff).not.toContain("different file")
  expect(await inspect({ kind: "diff", path: ":(glob)*" })).not.toContain(
    "different file",
  )
})

it("refuses external clean filters even if the filter was configured via an include", async () => {
  commitFixture()
  const marker = join(root, "ran-filter")
  await writeFile(join(workspace, ".gitattributes"), "*.txt filter=unsafe\n")
  await appendFile(join(workspace, "answer.txt"), "new line\n")
  const included = join(root, "config")
  await writeFile(included, `[filter "unsafe"]\nclean = touch ${marker}\n`)
  git("config", "include.path", included)
  await expect(inspect({ kind: "diff" })).rejects.toThrow(/filters/)
  expect(existsSync(marker)).toBe(false)
})

it("applies the review preview bound to multi-byte content and large patches", async () => {
  commitFixture()
  await writeFile(
    join(workspace, "answer.txt"),
    `${"结果".repeat(80)}\n`.repeat(3000),
  )
  for (const request of [
    { kind: "read", path: "answer.txt" },
    { kind: "search", pattern: "结果" },
    { kind: "diff" },
  ]) {
    const text = await inspect(request)
    expect(text).toContain("结果")
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(50 * 1024)
    expect(text.split("\n").length).toBeLessThanOrEqual(2000)
    expect(text).not.toContain("�")
  }
})
