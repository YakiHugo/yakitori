import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import {
  AppUpdater,
  type DesktopUpdateSource,
} from "../../src/desktop/app-updater.ts"
import type { LocalDesktopUpdate } from "../../src/desktop/update-local.ts"
import type {
  DesktopBuildInfo,
  DesktopUpdateState,
} from "../../src/protocol/desktop-update.ts"

// Source inspection, packaging and signing have separate boundary tests. These
// tests use real staging files to protect service state and cleanup.
const current: DesktopBuildInfo = {
  repository: "YakiHugo/yakitori",
  version: "0.0.0",
  commit: "a".repeat(40),
  dirty: false,
  builtAt: "2026-11-14T00:00:00Z",
  platform: "darwin",
  arch: "arm64",
}
const release: LocalDesktopUpdate["release"] = {
  commit: "c".repeat(40),
}
const fixtures: { root: string; updater: AppUpdater }[] = []

async function prepareApp(directory: string) {
  const appPath = join(directory, "Yakitori.app")
  await mkdir(appPath)
  await writeFile(join(appPath, "prepared"), "prepared application")
  return { appPath }
}

async function fixture(
  source: DesktopUpdateSource = async () => ({
    release,
    prepare: prepareApp,
  }),
) {
  const root = await mkdtemp(join(tmpdir(), "yakitori-app-updater-"))
  const updatesDirectory = join(root, "updates")
  const states: DesktopUpdateState[] = []
  const install = vi.fn(
    async (_prepared: { directory: string; appPath: string }) => {},
  )
  const updater = new AppUpdater({
    current,
    updatesDirectory,
    source,
    onState: (state) => states.push(state),
    install,
  })
  fixtures.push({ root, updater })
  return { updater, updatesDirectory, states, install }
}

function pendingUntilAborted<T>(signal: AbortSignal): Promise<T> {
  return new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), {
      once: true,
    })
  })
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {})
})

afterEach(async () => {
  await Promise.all(
    fixtures.splice(0).map(async ({ root, updater }) => {
      await updater.dispose()
      await rm(root, { recursive: true, force: true })
    }),
  )
  vi.restoreAllMocks()
})

it("coalesces concurrent checks and publishes the source revision", async () => {
  const discovery = Promise.withResolvers<LocalDesktopUpdate>()
  const source = vi.fn(() => discovery.promise)
  const { updater, states } = await fixture(source)
  expect(updater.getState()).toEqual({ phase: "idle", current })
  const first = updater.check()
  expect(updater.check()).toBe(first)
  expect(updater.getState()).toEqual({ phase: "checking", current })
  discovery.resolve({ release, prepare: prepareApp })
  await first
  expect(states).toEqual([
    { phase: "checking", current },
    { phase: "available", current, release },
  ])
  expect(source).toHaveBeenCalledOnce()
})

it("returns to idle when the source matches the installed build", async () => {
  const { updater, states } = await fixture(async () => undefined)
  await updater.check()
  expect(states.map((state) => state.phase)).toEqual(["checking", "idle"])
  const finalState = updater.getState()
  expect(finalState.phase).toBe("idle")
  if (finalState.phase === "idle") {
    expect(finalState.checkedAt).toBeDefined()
    expect(Number.isFinite(Date.parse(finalState.checkedAt ?? ""))).toBe(true)
  }
  await expect(updater.build()).rejects.toThrow("Check for an update")
})

it("refreshes the source on each explicit build", async () => {
  const oldPrepare = vi.fn<LocalDesktopUpdate["prepare"]>()
  const nextRelease = { ...release, commit: "d".repeat(40) }
  let selected: LocalDesktopUpdate = { release, prepare: oldPrepare }
  const source = vi.fn(async () => selected)
  const { updater, states, install } = await fixture(source)
  await updater.check()
  const nextPrepare = vi.fn<LocalDesktopUpdate["prepare"]>(prepareApp)
  selected = { release: nextRelease, prepare: nextPrepare }
  await updater.build()
  expect(source).toHaveBeenCalledTimes(2)
  expect(oldPrepare).not.toHaveBeenCalled()
  expect(nextPrepare).toHaveBeenCalledOnce()
  expect(states).toContainEqual({
    phase: "building",
    current,
    release: nextRelease,
  })
  expect(updater.getState()).toEqual({
    phase: "ready",
    current,
    release: nextRelease,
  })
  expect(install).not.toHaveBeenCalled()
})

it("returns to idle without building when the source became current", async () => {
  const prepare = vi.fn<LocalDesktopUpdate["prepare"]>(prepareApp)
  let selected: LocalDesktopUpdate | undefined = { release, prepare }
  const { updater, states, updatesDirectory } = await fixture(
    async () => selected,
  )
  await updater.check()
  selected = undefined
  await updater.build()
  expect(states.map((state) => state.phase)).toEqual([
    "checking",
    "available",
    "idle",
  ])
  expect(prepare).not.toHaveBeenCalled()
  await expect(readdir(updatesDirectory)).rejects.toMatchObject({
    code: "ENOENT",
  })
})

it("becomes ready only after the build resolves and installs only on an explicit action", async () => {
  const entered = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  const prepare = vi.fn<LocalDesktopUpdate["prepare"]>(
    async (directory, signal) => {
      expect(signal.aborted).toBe(false)
      const prepared = await prepareApp(directory)
      entered.resolve()
      await finish.promise
      return prepared
    },
  )
  const { updater, states, install } = await fixture(async () => ({
    release,
    prepare,
  }))
  await updater.check()
  expect(prepare).not.toHaveBeenCalled()
  await expect(updater.install()).rejects.toThrow(/not ready/)
  const building = updater.build()
  expect(updater.build()).toBe(building)
  await entered.promise
  expect(updater.getState()).toEqual({ phase: "building", current, release })
  finish.resolve()
  await building
  expect(states.map((state) => state.phase)).toEqual([
    "checking",
    "available",
    "building",
    "ready",
  ])
  expect(install).not.toHaveBeenCalled()
  await updater.install()
  expect(install).toHaveBeenCalledOnce()
  expect(updater.getState()).toMatchObject({ phase: "installing", release })
})

it("cleans a failed build and can build again", async () => {
  const prepare = vi
    .fn<LocalDesktopUpdate["prepare"]>()
    .mockImplementationOnce(async (directory) => {
      await writeFile(join(directory, "partial-build"), "unfinished")
      throw new Error("Local package failed. See build.log")
    })
    .mockImplementationOnce(prepareApp)
  const { updater, updatesDirectory, install } = await fixture(async () => ({
    release,
    prepare,
  }))
  await updater.check()
  await updater.build()
  expect(updater.getState()).toMatchObject({
    phase: "error",
    retry: "build",
    release,
    message: "Local package failed. See build.log",
  })
  expect(await readdir(updatesDirectory)).toEqual([])
  await updater.build()
  expect(updater.getState()).toMatchObject({ phase: "ready", release })
  expect(prepare).toHaveBeenCalledTimes(2)
  expect(install).not.toHaveBeenCalled()
})

it("requires a prepared update and allows retrying a failed installer handoff", async () => {
  const { updater, install } = await fixture()
  await expect(updater.install()).rejects.toThrow("not ready")
  await updater.check()
  await expect(updater.install()).rejects.toThrow("not ready")
  expect(install).not.toHaveBeenCalled()
  await updater.build()
  install.mockRejectedValueOnce(new Error("Could not start the installer"))
  await updater.install()
  expect(updater.getState()).toMatchObject({
    phase: "error",
    retry: "install",
    message: "Could not start the installer",
  })
  await updater.install()
  expect(updater.getState()).toMatchObject({ phase: "installing" })
  expect(install).toHaveBeenCalledTimes(2)
})

it("coalesces installer handoffs and retains the worker-owned stage across disposal", async () => {
  const handoff = Promise.withResolvers<void>()
  const { updater, install } = await fixture()
  await updater.check()
  await updater.build()
  install.mockReturnValueOnce(handoff.promise)
  const installing = updater.install()
  expect(updater.install()).toBe(installing)
  const prepared = install.mock.calls[0]?.[0]
  expect(prepared).toBeDefined()
  handoff.resolve()
  await installing
  await updater.install()
  expect(install).toHaveBeenCalledOnce()
  await updater.dispose()
  expect(
    await readFile(join(prepared?.appPath ?? "", "prepared"), "utf8"),
  ).toBe("prepared application")
})

it("holds quit preparation until an in-flight installer handoff has completed", async () => {
  const handoff = Promise.withResolvers<void>()
  const { updater, install } = await fixture()
  await updater.check()
  await updater.build()
  let installerReady = false
  install.mockImplementationOnce(async () => {
    await handoff.promise
    installerReady = true
  })
  const installing = updater.install()
  let quitPrepared = false
  const preparingQuit = updater.waitForInstaller().then(() => {
    expect(installerReady).toBe(true)
    quitPrepared = true
  })
  await Promise.resolve()
  expect(quitPrepared).toBe(false)
  handoff.resolve()
  await Promise.all([installing, preparingQuit])
  expect(quitPrepared).toBe(true)
})

it("returns a canceled restart to ready and reclaims staging for disposal", async () => {
  const { updater, updatesDirectory } = await fixture()
  await updater.check()
  await updater.build()
  await updater.install()
  updater.cancelInstallation()
  expect(updater.getState()).toMatchObject({ phase: "ready" })
  await updater.dispose()
  expect(await readdir(updatesDirectory)).toEqual([])
})

it("removes an unused ready stage when disposed", async () => {
  const { updater, updatesDirectory } = await fixture()
  await updater.check()
  await updater.build()
  expect((await readdir(updatesDirectory)).length).toBe(1)
  await updater.dispose()
  expect(await readdir(updatesDirectory)).toEqual([])
})

it("cleans a build that finishes after disposal without publishing ready", async () => {
  const preparing = Promise.withResolvers<string>()
  const finish = Promise.withResolvers<void>()
  const { updater, states, updatesDirectory } = await fixture(async () => ({
    release,
    async prepare(directory) {
      const prepared = await prepareApp(directory)
      preparing.resolve(prepared.appPath)
      await finish.promise
      return prepared
    },
  }))
  await updater.check()
  const building = updater.build()
  await preparing.promise
  const disposing = updater.dispose()
  finish.resolve()
  await Promise.all([building, disposing])
  expect(await readdir(updatesDirectory)).toEqual([])
  expect(states.at(-1)?.phase).toBe("building")
  expect(states.some((state) => state.phase === "ready")).toBe(false)
})

it("aborts a build and cleans its stage on disposal without publishing an error or ready state", async () => {
  const entered = Promise.withResolvers<AbortSignal>()
  const { updater, updatesDirectory, states, install } = await fixture(
    async () => ({
      release,
      async prepare(directory, signal) {
        await writeFile(join(directory, "partial-build"), "unfinished")
        entered.resolve(signal)
        return pendingUntilAborted(signal)
      },
    }),
  )
  await updater.check()
  const building = updater.build()
  const signal = await entered.promise
  await updater.dispose()
  await building
  expect(signal.aborted).toBe(true)
  expect(await readdir(updatesDirectory)).toEqual([])
  expect(states.map((state) => state.phase)).toEqual([
    "checking",
    "available",
    "building",
  ])
  expect(install).not.toHaveBeenCalled()
})

it("reports source inspection failures as retryable checks", async () => {
  const { updater, states } = await fixture(async () => {
    throw new Error("Choose the root of the local Yakitori repository.")
  })
  await updater.check()
  expect(states.map((state) => state.phase)).toEqual(["checking", "error"])
  expect(updater.getState()).toMatchObject({
    phase: "error",
    retry: "check",
    message: "Choose the root of the local Yakitori repository.",
  })
})

it("cancels source inspection before disposal completes", async () => {
  const entered = Promise.withResolvers<AbortSignal>()
  const { updater, states } = await fixture(async (signal) => {
    entered.resolve(signal)
    return pendingUntilAborted(signal)
  })
  const checking = updater.check()
  const signal = await entered.promise
  await updater.dispose()
  await checking
  expect(signal.aborted).toBe(true)
  expect(states.map((state) => state.phase)).toEqual(["checking"])
})
