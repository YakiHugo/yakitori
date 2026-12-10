import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import {
  access,
  lstat,
  mkdir,
  mkdtemp,
  realpath,
  rename,
  rm,
} from "node:fs/promises"
import { homedir } from "node:os"
import { basename, dirname, join } from "node:path"
import { isMissing, withBuildCacheLock } from "./lib/build-cache.ts"
import { capture } from "./lib/build-process.ts"
import {
  CodexVersionLookupError,
  syncCodexVersion,
} from "./sync-codex-version.ts"

const installTarget =
  process.env.YAKITORI_INSTALL_TARGET ?? "/Applications/Yakitori.app"
const [source, ...options] = process.argv.slice(2)
if ((source !== "workspace" && source !== "main") || options.length !== 0) {
  throw new Error("Usage: pnpm app:install | pnpm app:update")
}

try {
  if (source === "workspace") {
    try {
      await syncCodexVersion(process.cwd())
    } catch (error) {
      if (!(error instanceof CodexVersionLookupError)) throw error
      console.warn(
        `${error.message} Building with the workspace's Codex catalog client version.`,
      )
    }
    console.log(
      `Building current workspace at ${process.cwd()} (including local changes)…`,
    )
    await run("pnpm", ["package"])
    await install(join(process.cwd(), "release", "mac-arm64", "Yakitori.app"))
  } else await buildAndInstallFromMain()
  console.log(`Installed ${installTarget}. Restart Yakitori to run it.`)
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}

async function buildAndInstallFromMain(): Promise<void> {
  const commonDirArgs = [
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  ]
  const repository = await realpath(
    (await capture("git", commonDirArgs)).stdout.trim(),
  )
  const cache = join(
    process.env.XDG_CACHE_HOME ?? join(homedir(), "Library", "Caches"),
    "Yakitori",
    "main-build",
    createHash("sha256").update(repository).digest("hex"),
  )
  const worktree = join(cache, "worktree")
  // This lock also covers checkout and installation, outside package's own stage lock.
  await withBuildCacheLock(cache, async () => {
    await run("git", [
      "fetch",
      "origin",
      "+refs/heads/main:refs/remotes/origin/main",
    ])
    const commit = (
      await capture("git", ["rev-parse", "origin/main"])
    ).stdout.trim()
    const exists = await lstat(worktree).catch((error: unknown) => {
      if (isMissing(error)) return undefined
      throw error
    })
    if (!exists) {
      // The OS may evict this directory before Git prunes its registration.
      await run("git", [
        "worktree",
        "add",
        "--force",
        "--detach",
        worktree,
        commit,
      ])
    } else {
      const git = (args: string[]) => capture("git", args, { cwd: worktree })
      const top = (await git(["rev-parse", "--show-toplevel"])).stdout.trim()
      const common = (await git(commonDirArgs)).stdout.trim()
      if (
        top !== (await realpath(worktree)) ||
        (await realpath(common)) !== repository
      )
        throw new Error(`Unexpected build checkout at ${worktree}.`)
      // An ignored .env or an untracked source file can also affect the build.
      await git(["diff", "--quiet", "HEAD", "--"])
      const extra = await git([
        "ls-files",
        "--others",
        "--directory",
        "--no-empty-directory",
        ...["node_modules", "build", "dist", "release"].map(
          (name) => `--exclude=/${name}/`,
        ),
      ])
      if (extra.stdout)
        throw new Error(`Unexpected files in ${worktree}:\n${extra.stdout}`)
      await run("git", ["checkout", "--detach", commit], worktree)
    }
    console.log(`Building origin/main@${commit.slice(0, 7)} in ${worktree}…`)
    await run("pnpm", ["install", "--frozen-lockfile"], worktree)
    await run("pnpm", ["package"], worktree)
    await install(join(worktree, "release", "mac-arm64", "Yakitori.app"))
  })
}

async function install(app: string): Promise<void> {
  await access(join(app, "Contents", "MacOS", "Yakitori"))
  // Copy beside the destination before touching the usable installation. The
  // final renames stay on one filesystem, including custom install targets.
  await mkdir(dirname(installTarget), { recursive: true })
  const replacement = await mkdtemp(
    join(dirname(installTarget), `.${basename(installTarget)}-install-`),
  )
  const prepared = join(replacement, "prepared.app")
  const backup = join(replacement, "previous.app")
  let keepBackup = false
  try {
    await run("ditto", [app, prepared])
    await access(join(prepared, "Contents", "MacOS", "Yakitori"))
    let hadPrevious = false
    try {
      await rename(installTarget, backup)
      hadPrevious = true
    } catch (error) {
      if (
        !(error instanceof Error && "code" in error && error.code === "ENOENT")
      )
        throw error
    }
    try {
      await rename(prepared, installTarget)
    } catch (error) {
      if (hadPrevious) {
        try {
          await rename(backup, installTarget)
        } catch (restoreError) {
          keepBackup = true
          throw new AggregateError(
            [error, restoreError],
            `Installation failed and the previous app could not be restored. It remains at ${backup}.`,
          )
        }
      }
      throw error
    }
  } finally {
    if (!keepBackup) await rm(replacement, { recursive: true, force: true })
  }
  // Clear a quarantine attribute copied from an older browser-downloaded
  // install so Gatekeeper does not re-prompt.
  await run("xattr", ["-dr", "com.apple.quarantine", installTarget]).catch(
    () => {},
  )
}

function run(
  command: string,
  args: readonly string[],
  cwd?: string,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: "inherit",
      ...(cwd === undefined ? {} : { cwd }),
    })
    child.once("error", reject)
    child.once("exit", (code, signal) => {
      if (code === 0) resolve()
      else reject(new Error(`${command} failed (${signal ?? code ?? "?"}).`))
    })
  })
}
