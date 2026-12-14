import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { cp, mkdir, readFile, realpath, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { promisify } from "node:util"
import { type ElectronApplication, expect, test } from "@playwright/test"
import { signDesktopApplication } from "../../src/desktop/app-signing.ts"
import { createAppRpcClient } from "../../src/gui/lib/rpc-client.ts"
import type { DesktopBuildInfo } from "../../src/protocol/desktop-update.ts"
import { McpClient } from "../../src/runtime/extensions/mcp-client.ts"
import { createSmokeEnvironment, runFauxTurn } from "./fixtures.ts"

const execute = promisify(execFile)
const helperPath = "Contents/Resources/computer/Yakitori Computer.app"
const sha256 = (value: Buffer) =>
  createHash("sha256").update(value).digest("hex")

async function stopOwnedProcesses(root: string): Promise<void> {
  await expect(async () => {
    const { stdout } = await execute("/bin/ps", ["-axo", "pid=,command="])
    const owned = stdout.split("\n").flatMap((line) => {
      const match = /^\s*(\d+)\s+(.*)$/.exec(line)
      return match?.[2]?.includes(root) ? [Number(match[1])] : []
    })
    for (const pid of owned) {
      try {
        process.kill(pid, "SIGTERM")
      } catch (error) {
        if (
          !(error instanceof Error && "code" in error && error.code === "ESRCH")
        )
          throw error
      }
    }
    expect(owned).toEqual([])
  }).toPass({ timeout: 10_000 })
}

async function readPermissions(applicationPath: string) {
  const client = new McpClient(
    "update-permission-probe",
    {
      command: join(
        applicationPath,
        helperPath,
        "Contents/MacOS/yakitori-computer",
      ),
      args: ["--mcp"],
    },
    () => {},
    () => {},
    () => {},
  )
  try {
    const internal = (await client.start()).find(
      (tool) => tool.name === "internal",
    )
    if (!internal)
      throw new Error("Computer helper is missing its internal tool")
    // Status reads existing grants. It never asks for permissions, captures a
    // screen, or performs computer input.
    const status = await client.bindTool(internal)({ action: "status" })
    const value = status.structuredContent
    if (
      status.isError ||
      typeof value?.accessibility !== "boolean" ||
      typeof value.screenRecording !== "boolean"
    )
      throw new Error("Computer helper did not return permission status")
    return {
      accessibility: value.accessibility,
      screenRecording: value.screenRecording,
    }
  } finally {
    await client.close()
  }
}

// A minimal Yakitori-shaped checkout whose `pnpm package` either fails or
// copies a prepared app. The real local update source, preparation, signing
// and installer run against it without a full desktop build.
async function updateFixture(build: "fail" | "succeed") {
  const environment = await createSmokeEnvironment()
  const root = await realpath(environment.root)
  const target = join(root, "Applications", "Yakitori.app")
  await mkdir(join(root, "Applications"))
  await cp(resolve("release/mac-arm64/Yakitori.app"), target, {
    recursive: true,
    verbatimSymlinks: true,
  })
  const installedHash = sha256(
    await readFile(join(target, "Contents", "Resources", "app.asar")),
  )
  const workspace = join(root, "source")
  const prepared = join(root, "prepared", "Yakitori.app")
  await mkdir(workspace)
  await writeFile(
    join(workspace, "package.json"),
    JSON.stringify({
      name: "yakitori",
      version: "0.0.0",
      private: true,
      scripts: { package: "node package.mjs" },
    }),
  )
  await writeFile(join(workspace, ".gitignore"), "release/\n")
  await writeFile(
    join(workspace, "package.mjs"),
    build === "fail"
      ? 'console.error("fixture package failed")\nprocess.exit(3)\n'
      : `import { cpSync } from "node:fs"\ncpSync(${JSON.stringify(prepared)}, "release/mac-arm64/Yakitori.app", { recursive: true, verbatimSymlinks: true })\n`,
  )
  const git = (...args: string[]) => execute("git", ["-C", workspace, ...args])
  await git("init", "-q")
  await git("add", ".")
  await git(
    "-c",
    "user.name=Update test",
    "-c",
    "user.email=update@example.test",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    "fixture",
  )
  const commit = (await git("rev-parse", "HEAD")).stdout.trim()
  if (build === "succeed") {
    await mkdir(join(root, "prepared"))
    await cp(target, prepared, { recursive: true, verbatimSymlinks: true })
    const info: DesktopBuildInfo = {
      repository: "YakiHugo/yakitori",
      version: "0.0.0",
      commit,
      dirty: false,
      builtAt: "2026-11-15T00:00:00.000Z",
      platform: "darwin",
      arch: "arm64",
    }
    await writeFile(
      join(prepared, "Contents/Resources/build-info.json"),
      JSON.stringify(info),
    )
    await mkdir(join(prepared, helperPath, "Contents/Resources"), {
      recursive: true,
    })
    await writeFile(
      join(prepared, helperPath, "Contents/Resources/update-test.txt"),
      "new helper resource",
    )
    // A fresh build can carry another helper identity. The real preparation
    // stage must restore the installed certificate before offering restart.
    await execute("/usr/bin/codesign", [
      "--force",
      "--sign",
      "-",
      "--identifier",
      "com.yakitori.computer",
      join(prepared, helperPath),
    ])
    await signDesktopApplication(prepared)
  }
  const userData = join(root, "user-data")
  await mkdir(userData)
  await writeFile(
    join(userData, "update-source.json"),
    JSON.stringify({ workspace }),
  )
  return {
    environment,
    target,
    root,
    commit,
    installedHash,
    userData,
    // Packaging runs in the user's login shell, which needs the real HOME for
    // its Node/pnpm setup. Credential/config homes stay isolated otherwise.
    env: {
      ...environment.env,
      HOME: process.env.HOME ?? environment.env.HOME ?? "",
    },
    cleanup: () => environment.cleanup(),
  }
}

test("desktop keeps the installed app running when a local build fails", async ({
  playwright,
}) => {
  test.skip(process.platform !== "darwin")
  const fixture = await updateFixture("fail")
  await writeFile(
    join(fixture.userData, "update-result.json"),
    JSON.stringify({
      status: "failed",
      message: "The previous update was restored.",
    }),
  )
  let app: ElectronApplication | undefined
  try {
    app = await playwright._electron.launch({
      executablePath: join(fixture.target, "Contents/MacOS/Yakitori"),
      args: [`--user-data-dir=${fixture.userData}`],
      env: fixture.env,
      cwd: fixture.root,
    })
    const page = await app.firstWindow()
    await page
      .getByRole("button", { name: "Update failed", exact: true })
      .click()
    await expect(page.getByRole("alert")).toContainText(
      "previous update was restored",
    )
    await expect(
      readFile(join(fixture.userData, "update-result.json")),
    ).rejects.toMatchObject({ code: "ENOENT" })
    await page.getByRole("button", { name: "Retry", exact: true }).click()
    await page
      .getByRole("button", { name: "Update available", exact: true })
      .click()
    await expect(page.getByRole("dialog")).toContainText(
      fixture.commit.slice(0, 7),
    )
    await page
      .getByRole("button", { name: "Build update", exact: true })
      .click()
    await expect(page.getByRole("alert")).toContainText("Local build failed", {
      timeout: 30_000,
    })
    expect(
      await readFile(join(fixture.userData, "local-build.log"), "utf8"),
    ).toContain("fixture package failed")
    expect(app.process().exitCode).toBeNull()
    expect(
      sha256(
        await readFile(join(fixture.target, "Contents/Resources/app.asar")),
      ),
    ).toBe(fixture.installedHash)
    await expect(
      page.getByRole("button", { name: "Retry", exact: true }),
    ).toBeEnabled()
  } finally {
    await app?.close()
    await stopOwnedProcesses(fixture.root)
    await fixture.cleanup()
  }
})

test("desktop restores the local signer and installs a local build after graceful exit", async ({
  playwright,
}) => {
  // This flow copies and seals a full app and starts two desktop instances.
  test.setTimeout(120_000)
  test.skip(process.platform !== "darwin")
  const sourceHelper = resolve("release/mac-arm64/Yakitori.app", helperPath)
  const requirement = await execute("/usr/bin/codesign", [
    "-d",
    "-r-",
    sourceHelper,
  ])
  const localRequirement = `${requirement.stdout}\n${requirement.stderr}`.match(
    /designated => (.*certificate leaf = H"[a-fA-F0-9]+".*)/,
  )
  test.skip(
    localRequirement === null,
    "This runner has no local certificate identity; native preparation tests cover its failure path.",
  )
  const fixture = await updateFixture("succeed")
  let app: ElectronApplication | undefined
  let relaunchedPid: number | undefined
  let relaunchedSidecar: number | undefined
  let client: ReturnType<typeof createAppRpcClient> | undefined
  const logs: string[] = []
  try {
    const permissionsBefore = await readPermissions(fixture.target)
    app = await playwright._electron.launch({
      executablePath: join(fixture.target, "Contents/MacOS/Yakitori"),
      args: [`--user-data-dir=${fixture.userData}`],
      // Native signing deliberately uses the current user's existing
      // keychain, without creating or exporting keys.
      env: fixture.env,
      cwd: fixture.root,
    })
    app.on("console", (message) => logs.push(message.text()))
    app.process().stderr?.on("data", (chunk: Buffer) => {
      logs.push(chunk.toString())
    })
    const page = await app.firstWindow()
    await runFauxTurn(page)
    const oldPid = app.process().pid
    const oldUrl = page.url()
    const exit = new Promise<void>((done) =>
      app?.process().once("exit", () => done()),
    )
    await page
      .getByRole("button", { name: "Update available", exact: true })
      .click()
    await page
      .getByRole("button", { name: "Build update", exact: true })
      .click()
    await expect(
      page.getByRole("button", { name: "Restart and update", exact: true }),
    ).toBeVisible({ timeout: 45_000 })
    expect(app.process().exitCode).toBeNull()
    await app.evaluate(({ dialog }) => {
      dialog.showMessageBoxSync = () => {
        Reflect.set(globalThis, "updateUnloadPrompted", true)
        return 0
      }
    })
    // Electron's will-prevent-unload handler owns this native decision. Keep
    // Playwright from racing it with automatic CDP dialog dismissal.
    page.on("dialog", () => {})
    await page.evaluate(() => {
      const handler = (event: BeforeUnloadEvent) => {
        event.preventDefault()
        event.returnValue = ""
      }
      Reflect.set(window, "updateBeforeUnload", handler)
      window.addEventListener("beforeunload", handler)
    })
    await page
      .getByRole("button", { name: "Restart and update", exact: true })
      .click()
    await expect
      .poll(() =>
        app?.evaluate(() => Reflect.get(globalThis, "updateUnloadPrompted")),
      )
      .toBe(true)
    await expect(
      page.getByRole("button", { name: "Restart and update", exact: true }),
    ).toBeVisible({ timeout: 20_000 })
    expect(app.process().exitCode).toBeNull()
    await page.evaluate(() => {
      const handler = Reflect.get(window, "updateBeforeUnload") as (
        event: BeforeUnloadEvent,
      ) => void
      window.removeEventListener("beforeunload", handler)
    })
    await page.screenshot({
      path: test.info().outputPath("desktop-update-ready.png"),
    })
    await page
      .getByRole("button", { name: "Restart and update", exact: true })
      .click()
    await exit
    expect(app.process().exitCode).toBe(0)
    app = undefined
    await expect(async () => {
      const { stdout } = await execute("/bin/ps", [
        "-axo",
        "pid=,ppid=,command=",
      ])
      const processes = stdout.split("\n").flatMap((line) => {
        const parsed = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line)
        return parsed
          ? [
              {
                pid: Number(parsed[1]),
                parent: Number(parsed[2]),
                command: parsed[3] ?? "",
              },
            ]
          : []
      })
      relaunchedPid = processes.find(
        (process) =>
          process.pid !== oldPid &&
          process.command.startsWith(
            `${join(fixture.target, "Contents/MacOS/Yakitori")} --user-data-dir=`,
          ),
      )?.pid
      expect(relaunchedPid).toBeDefined()
      relaunchedSidecar = processes.find(
        (process) =>
          process.parent === relaunchedPid &&
          process.command.includes("app.asar.unpacked/dist/desktop/server.js"),
      )?.pid
      expect(relaunchedSidecar).toBeDefined()
      const ports = await execute("/usr/sbin/lsof", [
        "-nP",
        "-a",
        "-p",
        String(relaunchedSidecar),
        "-iTCP",
        "-sTCP:LISTEN",
        "-Fn",
      ])
      const port = /n127\.0\.0\.1:(\d+)/.exec(ports.stdout)?.[1]
      expect(port).toBeDefined()
      client?.close()
      client = createAppRpcClient({ apiBase: `http://127.0.0.1:${port}` })
      const sessions = await client.request("session/list", {})
      expect(sessions.sessions).toHaveLength(1)
    }).toPass({ timeout: 20_000 })
    await expect(fetch(oldUrl)).rejects.toThrow()
    const installed = JSON.parse(
      await readFile(
        join(fixture.target, "Contents/Resources/build-info.json"),
        "utf8",
      ),
    ) as DesktopBuildInfo
    expect(installed.commit).toBe(fixture.commit)
    await execute("/usr/bin/codesign", [
      "--verify",
      "--strict",
      `-R=${localRequirement?.[1]}`,
      join(fixture.target, helperPath),
    ])
    await execute("/usr/bin/codesign", [
      "--verify",
      "--deep",
      "--strict",
      fixture.target,
    ])
    expect(
      await readFile(
        join(fixture.target, helperPath, "Contents/Resources/update-test.txt"),
        "utf8",
      ),
    ).toBe("new helper resource")
    const permissionsAfter = await readPermissions(fixture.target)
    expect(permissionsAfter).toEqual(permissionsBefore)
    console.log("Native permissions preserved across update:", permissionsAfter)
  } finally {
    client?.close()
    const processSnapshot = await execute("/bin/ps", [
      "-axo",
      "pid=,ppid=,command=",
    ])
    logs.push(
      processSnapshot.stdout
        .split("\n")
        .filter((line) => line.includes(fixture.root))
        .join("\n"),
    )
    try {
      logs.push(await readFile(join(fixture.userData, "update.log"), "utf8"))
    } catch (error) {
      if (
        !(error instanceof Error && "code" in error && error.code === "ENOENT")
      )
        logs.push(`Could not read installer diagnostics: ${String(error)}`)
    }
    await test.info().attach("desktop-update-diagnostics", {
      body: logs.join("\n"),
      contentType: "text/plain",
    })
    try {
      if (
        app !== undefined &&
        app.process().exitCode === null &&
        app.process().signalCode === null
      ) {
        await app.evaluate(({ dialog }) => {
          dialog.showMessageBoxSync = () => 1
        })
        await app.close()
      }
    } finally {
      await stopOwnedProcesses(fixture.root)
      await fixture.cleanup()
    }
  }
})

test("desktop builds a selected local workspace with cached outputs before offering restart", async ({
  playwright,
}) => {
  test.setTimeout(120_000)
  test.skip(process.platform !== "darwin")
  const signer = await execute("/usr/bin/codesign", [
    "-d",
    "-r-",
    resolve("release/mac-arm64/Yakitori.app", helperPath),
  ])
  test.skip(
    !`${signer.stdout}\n${signer.stderr}`.includes("certificate leaf"),
    "Local preparation requires an existing local signing identity.",
  )
  const fixture = await updateFixture("fail")
  const workspace = await realpath(process.cwd())
  const head = (
    await execute("git", ["-C", workspace, "rev-parse", "HEAD"])
  ).stdout.trim()
  let app: ElectronApplication | undefined
  try {
    app = await playwright._electron.launch({
      executablePath: join(fixture.target, "Contents/MacOS/Yakitori"),
      args: [`--user-data-dir=${fixture.userData}`],
      env: fixture.env,
      cwd: fixture.root,
    })
    const page = await app.firstWindow()
    await runFauxTurn(page)
    await app.evaluate(({ dialog, Menu }, selectedWorkspace) => {
      dialog.showOpenDialog = async () => ({
        canceled: false,
        filePaths: [selectedWorkspace],
      })
      const item = Menu.getApplicationMenu()?.getMenuItemById(
        "update-source-local",
      )
      if (!item) throw new Error("Missing local update source action")
      Reflect.apply(item.click, item, [])
    }, workspace)
    await expect
      .poll(async () => {
        const state = await page.evaluate(() =>
          window.yakitoriDesktop?.updates.getState(),
        )
        return state?.phase === "available" && state.release.commit === head
      })
      .toBe(true)
    await page
      .getByRole("button", { name: "Update available", exact: true })
      .click()
    await expect(
      page.getByRole("button", { name: "Build update" }),
    ).toBeVisible()
    expect(
      JSON.parse(
        await readFile(join(fixture.userData, "update-source.json"), "utf8"),
      ),
    ).toEqual({ workspace })
    await page.getByRole("button", { name: "Build update" }).click()
    await expect(
      page.getByRole("button", { name: "Restart and update" }),
    ).toBeVisible({ timeout: 90_000 })
    expect(app.process().exitCode).toBeNull()
    expect(
      sha256(
        await readFile(join(fixture.target, "Contents/Resources/app.asar")),
      ),
    ).toBe(fixture.installedHash)
    // A Finder-launched shell can select a different Node/pnpm toolchain than
    // this test runner. Warm once in that actual environment, then require
    // reuse on the next explicit local build from the same app.
    await app.evaluate(({ Menu }) => {
      const item = Menu.getApplicationMenu()?.getMenuItemById(
        "update-source-local",
      )
      if (!item) throw new Error("Missing local update source action")
      Reflect.apply(item.click, item, [])
    })
    await expect
      .poll(async () => {
        const state = await page.evaluate(() =>
          window.yakitoriDesktop?.updates.getState(),
        )
        return state?.phase === "available" && state.release.commit === head
      })
      .toBe(true)
    await page
      .getByRole("button", { name: "Update available", exact: true })
      .click()
    await page.getByRole("button", { name: "Build update" }).click()
    await expect(
      page.getByRole("button", { name: "Restart and update" }),
    ).toBeVisible({ timeout: 90_000 })
    const log = await readFile(
      join(fixture.userData, "local-build.log"),
      "utf8",
    )
    for (const stage of [
      "gui",
      "computer",
      "speech",
      "desktop",
      "electron-addons",
    ])
      expect(log).toContain(`[build-cache] ${stage}: hit`)
    await page.screenshot({
      path: test.info().outputPath("desktop-local-update-ready.png"),
    })
  } finally {
    try {
      if (app && app.process().exitCode === null) await app.close()
    } finally {
      await stopOwnedProcesses(fixture.root)
      await fixture.cleanup()
    }
  }
})
