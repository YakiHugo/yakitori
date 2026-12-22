import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { cp, mkdir, readFile, realpath, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { promisify } from "node:util"
import { type ElectronApplication, expect, test } from "@playwright/test"
import {
  inspectBundleSignature,
  isCdhashRequirement,
  requireAvailableSigningIdentity,
  signDesktopApplication,
} from "../../src/desktop/app-signing.ts"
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
    const status = await client.bindObjectTool(internal)({ action: "status" })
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

// A minimal Yakitori-shaped repository with a local bare origin whose
// `pnpm package` either fails or copies a prepared app. Git redirects the
// GitHub remote URL to that local origin via environment config, so the real
// update source, cached clone, preparation, signing and installer run offline.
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
  await writeFile(join(workspace, ".gitignore"), "release/\nnode_modules/\n")
  await writeFile(
    join(workspace, "package.mjs"),
    build === "fail"
      ? 'console.error("fixture package failed")\nprocess.exit(3)\n'
      : `import { cpSync } from "node:fs"\ncpSync(${JSON.stringify(prepared)}, "release/mac-arm64/Yakitori.app", { recursive: true, verbatimSymlinks: true })\n`,
  )
  const git = (...args: string[]) => execute("git", ["-C", workspace, ...args])
  // Updates run `pnpm install --frozen-lockfile` before packaging.
  await execute("pnpm", ["install", "--lockfile-only"], { cwd: workspace })
  await git("init", "-q", "-b", "main")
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
  const origin = join(root, "origin.git")
  await execute("git", ["init", "-q", "--bare", origin])
  await git("remote", "add", "origin", origin)
  await git("push", "-q", "origin", "main")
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
  return {
    environment,
    target,
    root,
    commit,
    installedHash,
    userData,
    // Packaging runs in the user's login shell, which needs the real HOME for
    // its Node/pnpm setup. Credential/config homes and the build checkout
    // cache stay isolated, and Git redirects the GitHub URL to the local bare
    // origin.
    env: {
      ...environment.env,
      HOME: process.env.HOME ?? environment.env.HOME ?? "",
      XDG_CACHE_HOME: join(root, "cache"),
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: `url.${origin}.insteadOf`,
      GIT_CONFIG_VALUE_0: "https://github.com/YakiHugo/yakitori.git",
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
  const sourceSignature = await inspectBundleSignature(sourceHelper)
  const localFingerprint = sourceSignature.certificateFingerprint
  const localRequirement = sourceSignature.designatedRequirement
  const localIdentityAvailable =
    localFingerprint !== undefined &&
    localRequirement !== undefined &&
    (await requireAvailableSigningIdentity(localFingerprint).then(
      () => true,
      () => false,
    ))
  test.skip(
    !localIdentityAvailable,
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
      const sessions = await client.request("workbench/list", {})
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
      `-R=${localRequirement}`,
      join(fixture.target, helperPath),
    ])
    await execute("/usr/bin/codesign", [
      "--verify",
      "--strict",
      `-R=identifier "com.yakitori.app" and certificate leaf = H"${localFingerprint}"`,
      fixture.target,
    ])
    const updatedAppSignature = await inspectBundleSignature(fixture.target)
    expect(updatedAppSignature.certificateFingerprint).toBe(localFingerprint)
    expect(isCdhashRequirement(updatedAppSignature.designatedRequirement)).toBe(
      false,
    )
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
