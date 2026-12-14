import { execFile } from "node:child_process"
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { promisify } from "node:util"
import { afterEach, expect, test, vi } from "vitest"
import {
  checkLocalDesktopUpdate,
  type LocalDesktopUpdate,
  runLocalPackage,
} from "../../src/desktop/update-local.ts"
import { prepareDesktopUpdate } from "../../src/desktop/update-preparation.ts"
import type { DesktopBuildInfo } from "../../src/protocol/desktop-update.ts"

vi.mock("../../src/desktop/update-preparation.ts", () => ({
  prepareDesktopUpdate: vi.fn(),
}))

const exec = promisify(execFile)
const it = test.skipIf(process.platform !== "darwin")
const roots: string[] = []
const processes = new Set<number>()

afterEach(async () => {
  for (const pid of processes) {
    try {
      process.kill(pid, "SIGKILL")
    } catch (error) {
      if (
        !(error instanceof Error && "code" in error && error.code === "ESRCH")
      )
        throw error
    }
  }
  processes.clear()
  vi.unstubAllEnvs()
  vi.mocked(prepareDesktopUpdate).mockReset()
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  )
})

async function setup(program: string, workspaceName = "checkout") {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "yakitori-local-update-")),
  )
  roots.push(root)
  const workspace = join(root, workspaceName)
  const bin = join(root, "bin")
  const zdotdir = join(root, "shell")
  await Promise.all([workspace, bin, zdotdir].map((path) => mkdir(path)))
  for (const name of [".zprofile", ".zshrc"]) {
    await writeFile(
      join(zdotdir, name),
      'export PATH="$YAKITORI_TEST_BIN:$PATH"\n',
    )
  }
  const programPath = join(root, "fake-pnpm.cjs")
  await writeFile(programPath, program)
  const pnpm = join(bin, "pnpm")
  await writeFile(
    pnpm,
    '#!/bin/sh\nexec "$YAKITORI_TEST_NODE" "$YAKITORI_TEST_SCRIPT" "$@"\n',
  )
  await chmod(pnpm, 0o700)
  return {
    root,
    workspace,
    logPath: join(root, "build.log"),
    environment: {
      ...process.env,
      ZDOTDIR: zdotdir,
      YAKITORI_TEST_BIN: bin,
      YAKITORI_TEST_NODE: process.execPath,
      YAKITORI_TEST_SCRIPT: programPath,
    },
  }
}

const git = async (cwd: string, ...args: string[]) =>
  (
    await exec(
      "git",
      [
        "-c",
        "user.name=Local update test",
        "-c",
        "user.email=update@example.test",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { cwd },
    )
  ).stdout.trim()

async function commitAll(cwd: string, message: string) {
  await git(cwd, "add", ".")
  await git(cwd, "commit", "-qm", message)
  return git(cwd, "rev-parse", "HEAD")
}

const current: DesktopBuildInfo = {
  repository: "YakiHugo/yakitori",
  version: "2.3.4",
  commit: "a".repeat(40),
  dirty: false,
  builtAt: "2026-11-15T00:00:00.000Z",
  platform: "darwin",
  arch: "arm64",
}

// A local bare origin stands in for GitHub so checks and shallow clones stay offline.
async function repository(program = packageApplication) {
  const fixture = await setup(program)
  const origin = join(fixture.root, "origin.git")
  await writeFile(
    join(fixture.workspace, "package.json"),
    '{"name":"yakitori","version":"2.3.4"}\n',
  )
  await writeFile(
    join(fixture.workspace, ".gitignore"),
    "release/\nnode_modules/\n",
  )
  await writeFile(join(fixture.workspace, "tracked.txt"), "committed\n")
  await git(fixture.workspace, "init", "-q", "-b", "main")
  const commit = await commitAll(fixture.workspace, "fixture")
  await exec("git", ["init", "-q", "--bare", origin])
  await git(fixture.workspace, "remote", "add", "origin", origin)
  await git(fixture.workspace, "push", "-q", "origin", "main")
  const stage = join(fixture.root, "stage")
  const installedAppPath = join(fixture.root, "installed.app")
  const cacheDirectory = join(fixture.root, "cache")
  await Promise.all([mkdir(stage), mkdir(installedAppPath)])
  for (const [key, value] of Object.entries(fixture.environment)) {
    if (
      value !== undefined &&
      (key === "ZDOTDIR" || key.startsWith("YAKITORI_TEST_"))
    )
      vi.stubEnv(key, value)
  }
  const checkout = join(cacheDirectory, "repo")
  return {
    ...fixture,
    repositoryUrl: origin,
    stage,
    installedAppPath,
    cacheDirectory,
    checkout,
    commit,
    current,
  }
}

async function available(
  value: Awaited<ReturnType<typeof repository>>,
  overrides: Partial<Parameters<typeof checkLocalDesktopUpdate>[0]> = {},
): Promise<LocalDesktopUpdate> {
  const checked = await checkLocalDesktopUpdate({ ...value, ...overrides })
  if (!checked) throw new Error("Expected an available update")
  return checked
}

function stubPreparation() {
  vi.mocked(prepareDesktopUpdate).mockImplementation(async (options) => {
    const appPath = join(options.stageDirectory, "Yakitori.app")
    await mkdir(appPath, { recursive: true })
    return { appPath }
  })
}

const packageApplication = `
const { execFileSync } = require("node:child_process")
const { mkdirSync, readFileSync, writeFileSync } = require("node:fs")
const path = require("node:path")
const command = process.argv.slice(2).join(" ")
if (command === "install --frozen-lockfile") {
  mkdirSync("node_modules", { recursive: true })
  writeFileSync(path.join("node_modules", "installed"), "dependencies")
  console.log("fake install completed")
  process.exit(0)
}
if (command !== "package") throw new Error("Wrong package command: " + command)
const commit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim()
const dirty = execFileSync("git", ["status", "--porcelain"], { encoding: "utf8" }).length > 0
const metadata = {
  repository: "YakiHugo/yakitori",
  version: JSON.parse(readFileSync("package.json", "utf8")).version,
  commit: process.env.YAKITORI_TEST_WRONG_COMMIT ? "b".repeat(40) : commit,
  dirty, builtAt: "2026-11-16T00:00:00Z", platform: "darwin", arch: "arm64",
}
const resources = path.join("release", "mac-arm64", "Yakitori.app", "Contents", "Resources")
mkdirSync(resources, { recursive: true })
writeFileSync(path.join(resources, "build-info.json"), JSON.stringify(metadata))
console.log("fake package completed")
`

it("reports no update when the installed clean build matches main", async () => {
  const value = await repository()
  await expect(
    checkLocalDesktopUpdate({
      ...value,
      current: { ...current, commit: value.commit },
    }),
  ).resolves.toBeUndefined()
  const rebuild = await available(value, {
    current: { ...current, commit: value.commit, dirty: true },
  })
  expect(rebuild.release).toEqual({ commit: value.commit })
})

it("clones main into a cached checkout without touching developer checkouts", async () => {
  const value = await repository()
  await writeFile(join(value.workspace, "tracked.txt"), "local commit\n")
  const unpushed = await commitAll(value.workspace, "unpushed work")
  await writeFile(join(value.workspace, "tracked.txt"), "uncommitted edit\n")
  stubPreparation()
  const checked = await available(value)
  expect(checked.release).toEqual({ commit: value.commit })
  // Checking alone queries ls-remote and does not create a checkout.
  await expect(readdir(value.cacheDirectory)).rejects.toMatchObject({
    code: "ENOENT",
  })
  expect(prepareDesktopUpdate).not.toHaveBeenCalled()
  const result = await checked.prepare(
    value.stage,
    new AbortController().signal,
  )
  expect(result.appPath).toBe(join(value.stage, "prepared", "Yakitori.app"))
  const preparation = vi.mocked(prepareDesktopUpdate).mock.calls[0]?.[0]
  expect(preparation?.installedAppPath).toBe(value.installedAppPath)
  expect(preparation?.expectedBuild).toMatchObject({
    commit: value.commit,
    dirty: false,
    version: "2.3.4",
  })
  expect(await git(value.checkout, "rev-parse", "HEAD")).toBe(value.commit)
  expect(await readFile(join(value.checkout, "tracked.txt"), "utf8")).toBe(
    "committed\n",
  )
  const log = await readFile(value.logPath, "utf8")
  expect(log).toContain("fake install completed")
  expect(log).toContain("fake package completed")
  await expect(
    readFile(join(value.stage, "local-update.tar")),
  ).rejects.toMatchObject({ code: "ENOENT" })
  expect(await git(value.workspace, "rev-parse", "HEAD")).toBe(unpushed)
  expect(await readFile(join(value.workspace, "tracked.txt"), "utf8")).toBe(
    "uncommitted edit\n",
  )
})

it("updates the reused checkout to a newer main commit and keeps its dependencies", async () => {
  const value = await repository()
  stubPreparation()
  await (await available(value)).prepare(
    value.stage,
    new AbortController().signal,
  )
  await writeFile(join(value.workspace, "tracked.txt"), "next release\n")
  const next = await commitAll(value.workspace, "next")
  await git(value.workspace, "push", "-q", "origin", "main")
  const checked = await available(value)
  expect(checked.release.commit).toBe(next)
  const stage = join(value.root, "next-stage")
  await mkdir(stage)
  await checked.prepare(stage, new AbortController().signal)
  expect(await git(value.checkout, "rev-parse", "HEAD")).toBe(next)
  expect(await readFile(join(value.checkout, "tracked.txt"), "utf8")).toBe(
    "next release\n",
  )
  expect(
    await readFile(join(value.checkout, "node_modules", "installed"), "utf8"),
  ).toBe("dependencies")
})

it("fails cleanly and leaves no broken cache directory if main moves before the first fetch", async () => {
  const value = await repository()
  const checked = await available(value)
  await writeFile(join(value.workspace, "tracked.txt"), "moved\n")
  await commitAll(value.workspace, "moved")
  await git(value.workspace, "push", "-q", "origin", "main")
  await expect(
    checked.prepare(value.stage, new AbortController().signal),
  ).rejects.toThrow(/origin\/main changed while starting the build/)
  expect(await readdir(value.cacheDirectory)).toEqual([])
  expect(prepareDesktopUpdate).not.toHaveBeenCalled()
})

it("refuses to discard unexpected changes or a wrong remote in the build checkout", async () => {
  const value = await repository()
  stubPreparation()
  await (await available(value)).prepare(
    value.stage,
    new AbortController().signal,
  )
  await writeFile(join(value.checkout, "tracked.txt"), "hand edit\n")
  const stage = join(value.root, "next-stage")
  await mkdir(stage)
  await expect(
    (await available(value)).prepare(stage, new AbortController().signal),
  ).rejects.toThrow(/Unexpected changes in the update build checkout/)
  expect(await readFile(join(value.checkout, "tracked.txt"), "utf8")).toBe(
    "hand edit\n",
  )
  await git(value.checkout, "checkout", "--", "tracked.txt")
  await git(
    value.checkout,
    "remote",
    "set-url",
    "origin",
    "https://example.test/other.git",
  )
  await expect(
    (await available(value)).prepare(stage, new AbortController().signal),
  ).rejects.toThrow(/Unexpected update build checkout/)
  expect(prepareDesktopUpdate).toHaveBeenCalledOnce()
})

it("rejects package metadata that does not match main or a non-Yakitori repository", async () => {
  const value = await repository()
  vi.stubEnv("YAKITORI_TEST_WRONG_COMMIT", "1")
  await expect(
    (await available(value)).prepare(value.stage, new AbortController().signal),
  ).rejects.toThrow(/does not match origin\/main/)
  expect(prepareDesktopUpdate).not.toHaveBeenCalled()
  vi.unstubAllEnvs()
  await writeFile(
    join(value.workspace, "package.json"),
    '{"name":"other","version":"1.0.0"}\n',
  )
  await commitAll(value.workspace, "rename")
  await git(value.workspace, "push", "-q", "origin", "main")
  await expect(
    (await available(value)).prepare(value.stage, new AbortController().signal),
  ).rejects.toThrow(/not the Yakitori repository/)
})

it("reports an unreachable remote as a check failure", async () => {
  const value = await repository()
  await expect(
    checkLocalDesktopUpdate({
      ...value,
      repositoryUrl: join(value.root, "missing.git"),
    }),
  ).rejects.toThrow(/Could not check origin\/main/)
})

it("rejects running the app from inside the update build checkout", async () => {
  const value = await repository()
  const running = join(value.checkout, "release", "mac-arm64", "Running.app")
  await mkdir(running, { recursive: true })
  await expect(
    checkLocalDesktopUpdate({ ...value, installedAppPath: running }),
  ).rejects.toThrow(/outside its update build checkout/)
})

it("passes the build checkout as literal shell data and strips Electron and Node IPC variables", async () => {
  const value = await setup(
    `
const { appendFileSync } = require("node:fs")
appendFileSync(process.env.YAKITORI_TEST_OBSERVATION, JSON.stringify({
  cwd: process.cwd(), argv: process.argv.slice(2),
  env: Object.fromEntries(["ELECTRON_RUN_AS_NODE", "NODE_CHANNEL_FD", "NODE_CHANNEL_SERIALIZATION_MODE", "NODE_UNIQUE_ID"]
    .filter((key) => key in process.env).map((key) => [key, process.env[key]])),
}) + "\\n")
`,
    `source 'quoted' "$(touch INJECTED)"`,
  )
  const observation = join(value.root, "observed.jsonl")
  await runLocalPackage(
    value.workspace,
    value.logPath,
    new AbortController().signal,
    {
      ...value.environment,
      YAKITORI_TEST_OBSERVATION: observation,
      ELECTRON_RUN_AS_NODE: "1",
      NODE_CHANNEL_FD: "999",
      NODE_CHANNEL_SERIALIZATION_MODE: "advanced",
      NODE_UNIQUE_ID: "unexpected-worker",
    },
  )
  expect(
    (await readFile(observation, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line)),
  ).toEqual([
    { cwd: value.workspace, argv: ["install", "--frozen-lockfile"], env: {} },
    { cwd: value.workspace, argv: ["package"], env: {} },
  ])
  await expect(readFile(join(value.root, "INJECTED"))).rejects.toMatchObject({
    code: "ENOENT",
  })
  await expect(
    readFile(join(value.workspace, "INJECTED")),
  ).rejects.toMatchObject({ code: "ENOENT" })
})

async function waitForFile(path: string) {
  for (let attempt = 0; attempt < 500; attempt++) {
    try {
      return await readFile(path, "utf8")
    } catch (error) {
      if (
        !(error instanceof Error && "code" in error && error.code === "ENOENT")
      )
        throw error
    }
    await delay(10)
  }
  throw new Error(`Timed out waiting for ${path}`)
}

it.each([
  false,
  true,
])("kills a TERM-resistant grandchild before cancellation rejects after its leader exits (transient probe EPERM: %s)", async (denyProbe) => {
  const value = await setup(`
const { spawn } = require("node:child_process")
const code = 'process.on("SIGTERM", () => {}); require("node:fs").writeFileSync(process.env.YAKITORI_TEST_CHILD_READY, String(process.pid)); setInterval(() => {}, 1000)'
spawn(process.execPath, ["-e", code], { stdio: "ignore", env: process.env })
process.on("SIGTERM", () => process.exit(0))
setInterval(() => {}, 1000)
`)
  const ready = join(value.root, "grandchild.pid")
  const controller = new AbortController()
  const kill = process.kill.bind(process)
  let killedGroup: number | undefined
  let denied = false
  const probe = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    if (denyProbe && pid === killedGroup && signal === 0 && !denied) {
      denied = true
      throw Object.assign(new Error("kill EPERM"), { code: "EPERM" })
    }
    const result = kill(pid, signal)
    if (pid < 0 && signal === "SIGKILL") killedGroup = pid
    return result
  })
  try {
    const running = runLocalPackage(
      value.workspace,
      value.logPath,
      controller.signal,
      {
        ...value.environment,
        YAKITORI_TEST_CHILD_READY: ready,
      },
    )
    // Attach the rejection handler before requesting cancellation.
    const rejected = expect(running).rejects.toMatchObject({
      name: "AbortError",
    })
    const pid = Number(await waitForFile(ready))
    processes.add(pid)
    controller.abort()
    await rejected
    let alive = true
    for (let attempt = 0; attempt < 100; attempt++) {
      try {
        process.kill(pid, 0)
      } catch (error) {
        if (
          !(error instanceof Error && "code" in error && error.code === "ESRCH")
        )
          throw error
        alive = false
        break
      }
      // A dead orphan may briefly await reaping by launchd.
      await delay(10)
    }
    expect(alive).toBe(false)
    expect(denied).toBe(denyProbe)
    processes.delete(pid)
  } finally {
    probe.mockRestore()
  }
}, 15_000)
