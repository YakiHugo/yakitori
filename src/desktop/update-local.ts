import { execFile, spawn } from "node:child_process"
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  realpath,
  rename,
  rm,
} from "node:fs/promises"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { promisify } from "node:util"
import type {
  DesktopBuildInfo,
  DesktopUpdateRelease,
} from "../protocol/desktop-update.ts"
import { parseDesktopBuildInfo } from "./build-info.ts"
import { prepareDesktopUpdate } from "./update-preparation.ts"

const execute = promisify(execFile)
const mainRef = "refs/remotes/origin/main"
// Generated outputs and dependencies may exist in the owned build checkout.
const buildOutputs = ["node_modules", "build", "dist", "release"]

export type LocalDesktopUpdate = Readonly<{
  release: DesktopUpdateRelease
  prepare(directory: string, signal: AbortSignal): Promise<{ appPath: string }>
}>

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT"
}

async function runGit(
  args: readonly string[],
  options: Readonly<{ cwd?: string; signal?: AbortSignal }>,
): Promise<string> {
  return (
    await execute("git", [...args], {
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      // A GUI process has no terminal for credential prompts; fail instead.
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      maxBuffer: 4 * 1024 * 1024,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })
  ).stdout.trim()
}

/**
 * Resolve `main` from the repository's GitHub remote. The build happens in a
 * dedicated cached shallow clone, so developer checkouts stay untouched.
 * Returns undefined when the installed clean app already matches `main`.
 */
export async function checkLocalDesktopUpdate(
  options: Readonly<{
    current: DesktopBuildInfo
    installedAppPath: string
    cacheDirectory: string
    logPath: string
    repositoryUrl?: string
    signal?: AbortSignal
  }>,
): Promise<LocalDesktopUpdate | undefined> {
  const { signal } = options
  signal?.throwIfAborted()
  const repositoryUrl =
    options.repositoryUrl ??
    `https://github.com/${options.current.repository}.git`
  let listing: string
  try {
    listing = await runGit(
      ["ls-remote", "--heads", repositoryUrl, "refs/heads/main"],
      { ...(signal === undefined ? {} : { signal }) },
    )
  } catch (error) {
    signal?.throwIfAborted()
    throw new Error(
      `Could not check origin/main: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    )
  }
  const lines = listing.split("\n").filter(Boolean)
  const match =
    lines.length === 1
      ? /^([a-f0-9]{40})\trefs\/heads\/main$/.exec(lines[0] ?? "")
      : null
  const commit = match?.[1]
  if (commit === undefined)
    throw new Error("Could not resolve main from the Yakitori repository.")
  if (commit === options.current.commit && !options.current.dirty)
    return undefined
  // Reuse one checkout so dependency, Swift and packaging caches persist.
  const checkout = path.join(options.cacheDirectory, "repo")
  const installedApp = await realpath(options.installedAppPath)
  if (
    installedApp === checkout ||
    installedApp.startsWith(`${checkout}${path.sep}`)
  )
    throw new Error(
      "Run Yakitori from outside its update build checkout. Install a copy in Applications first.",
    )
  return {
    release: { commit },
    async prepare(directory, buildSignal) {
      await checkoutBuild(repositoryUrl, checkout, commit, buildSignal)
      await verifyCheckoutPackage(checkout)
      await runLocalPackage(checkout, options.logPath, buildSignal)
      buildSignal.throwIfAborted()
      const application = path.join(
        checkout,
        "release",
        "mac-arm64",
        "Yakitori.app",
      )
      const built = parseDesktopBuildInfo(
        JSON.parse(
          await readFile(
            path.join(application, "Contents/Resources/build-info.json"),
            "utf8",
          ),
        ),
      )
      if (built.commit !== commit || built.dirty)
        throw new Error("The local build does not match origin/main.")
      const archivePath = path.join(directory, "local-update.tar")
      await execute(
        "/usr/bin/tar",
        ["-cf", archivePath, "-C", path.dirname(application), "Yakitori.app"],
        {
          env: { ...process.env, COPYFILE_DISABLE: "1" },
          signal: buildSignal,
        },
      )
      buildSignal.throwIfAborted()
      const prepared = await prepareDesktopUpdate({
        archivePath,
        stageDirectory: path.join(directory, "prepared"),
        installedAppPath: options.installedAppPath,
        expectedBuild: built,
      })
      await rm(archivePath)
      return prepared
    },
  }
}

async function verifyCheckoutPackage(checkout: string): Promise<void> {
  let pkg: unknown
  try {
    pkg = JSON.parse(
      await readFile(path.join(checkout, "package.json"), "utf8"),
    )
  } catch (error) {
    throw new Error("Update build checkout is not the Yakitori repository.", {
      cause: error,
    })
  }
  if (
    typeof pkg !== "object" ||
    pkg === null ||
    !("name" in pkg) ||
    pkg.name !== "yakitori" ||
    !("version" in pkg) ||
    typeof pkg.version !== "string" ||
    pkg.version.length === 0
  )
    throw new Error("Update build checkout is not the Yakitori repository.")
}

async function fetchAndCheckout(
  cwd: string,
  commit: string,
  signal: AbortSignal,
): Promise<void> {
  try {
    await runGit(
      [
        "fetch",
        "--quiet",
        "--depth=1",
        "origin",
        `+refs/heads/main:${mainRef}`,
      ],
      { cwd, signal },
    )
  } catch (error) {
    signal.throwIfAborted()
    throw new Error(
      `Could not fetch origin/main: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    )
  }
  const fetched = await runGit(
    ["rev-parse", "--verify", `${mainRef}^{commit}`],
    {
      cwd,
      signal,
    },
  )
  if (fetched !== commit)
    throw new Error("origin/main changed while starting the build. Try again.")
  await runGit(["checkout", "--quiet", "--detach", commit], { cwd, signal })
}

async function checkoutBuild(
  repositoryUrl: string,
  checkout: string,
  commit: string,
  signal: AbortSignal,
): Promise<void> {
  const existing = await lstat(checkout).catch((error: unknown) => {
    if (isMissing(error)) return undefined
    throw error
  })
  if (existing === undefined) {
    const parent = path.dirname(checkout)
    await mkdir(parent, { recursive: true })
    // Initialize in a temporary sibling so a canceled or failed first fetch
    // never leaves a broken directory at the cache path.
    const temporary = await mkdtemp(path.join(parent, ".repo-init-"))
    try {
      await runGit(["init", "--quiet"], { cwd: temporary, signal })
      await runGit(["remote", "add", "origin", repositoryUrl], {
        cwd: temporary,
        signal,
      })
      await fetchAndCheckout(temporary, commit, signal)
      await rename(temporary, checkout)
    } catch (error) {
      await rm(temporary, { recursive: true, force: true })
      throw error
    }
    return
  }
  const top = await runGit(["rev-parse", "--show-toplevel"], {
    cwd: checkout,
    signal,
  })
  const remote = await runGit(["config", "--get", "remote.origin.url"], {
    cwd: checkout,
    signal,
  })
  if (
    (await realpath(top)) !== (await realpath(checkout)) ||
    remote !== repositoryUrl
  )
    throw new Error(`Unexpected update build checkout at ${checkout}.`)
  // Never discard edits here; an ignored .env or untracked source file could
  // also change the build.
  const changes = await runGit(["status", "--porcelain", "--ignored=no"], {
    cwd: checkout,
    signal,
  })
  const unexpected = changes
    .split("\n")
    .filter(Boolean)
    .filter(
      (line) =>
        !buildOutputs.some((name) => line.slice(3).startsWith(`${name}/`)),
    )
  if (unexpected.length > 0)
    throw new Error(
      `Unexpected changes in the update build checkout ${checkout}:\n${unexpected.join("\n")}`,
    )
  await fetchAndCheckout(checkout, commit, signal)
}

export async function runLocalPackage(
  workspace: string,
  logPath: string,
  signal: AbortSignal,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  signal.throwIfAborted()
  const log = await open(logPath, "w", 0o600)
  const env = { ...environment }
  for (const name of [
    "ELECTRON_RUN_AS_NODE",
    "NODE_CHANNEL_FD",
    "NODE_CHANNEL_SERIALIZATION_MODE",
    "NODE_UNIQUE_ID",
  ])
    delete env[name]
  try {
    signal.throwIfAborted()
    await new Promise<void>((resolve, reject) => {
      // Interactive login mode loads the same nvm/fnm/pnpm setup as Terminal.
      // The selected path is positional data, never interpolated shell code.
      const child = spawn(
        "/bin/zsh",
        [
          "-lic",
          'cd -- "$1" && pnpm install --frozen-lockfile && exec pnpm package',
          "yakitori-local-update",
          workspace,
        ],
        {
          cwd: workspace,
          detached: true,
          env,
          stdio: ["ignore", log.fd, log.fd],
        },
      )
      let cancellation: Promise<void> | undefined
      let spawned = false
      const kill = (value: NodeJS.Signals) => {
        if (child.pid === undefined) return
        try {
          process.kill(-child.pid, value)
        } catch (error) {
          if (
            !(
              error instanceof Error &&
              "code" in error &&
              error.code === "ESRCH"
            )
          )
            throw error
        }
      }
      const groupAlive = () => {
        if (child.pid === undefined) return false
        try {
          process.kill(-child.pid, 0)
          return true
        } catch (error) {
          if (
            error instanceof Error &&
            "code" in error &&
            error.code === "ESRCH"
          )
            return false
          // Darwin can report EPERM for a killed group awaiting zombie
          // reaping. Keep polling; it does not establish disappearance.
          if (
            error instanceof Error &&
            "code" in error &&
            error.code === "EPERM"
          )
            return true
          throw error
        }
      }
      const abort = () => {
        if (!spawned || cancellation !== undefined) return
        cancellation = (async () => {
          kill("SIGTERM")
          // A package leader can exit before its compilers. Cancellation owns
          // the whole group, including grandchildren that ignore SIGTERM.
          const deadline = Date.now() + 5000
          while (groupAlive()) {
            if (Date.now() >= deadline) {
              kill("SIGKILL")
              const killedDeadline = Date.now() + 1000
              while (groupAlive() && Date.now() < killedDeadline)
                await delay(25)
              if (groupAlive())
                throw new Error(
                  "The canceled build process group did not stop.",
                )
              break
            }
            await delay(50)
          }
        })()
        // Preserve cleanup failure for finish(), including early child exits.
        void cancellation.catch(() => {})
      }
      child.once("spawn", () => {
        spawned = true
        if (signal.aborted) abort()
      })
      signal.addEventListener("abort", abort, { once: true })
      if (signal.aborted) abort()
      const finish = (error?: Error) => {
        signal.removeEventListener("abort", abort)
        if (cancellation)
          void cancellation.then(() => reject(signal.reason), reject)
        else if (error) reject(error)
        else resolve()
      }
      child.once("error", finish)
      child.once("exit", (code, exitSignal) =>
        finish(
          code === 0
            ? undefined
            : new Error(
                `Local build failed (${exitSignal ?? code}). See ${logPath}`,
              ),
        ),
      )
    })
  } finally {
    await log.close()
  }
}
