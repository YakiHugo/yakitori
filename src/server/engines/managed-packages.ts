import { flockSync } from "fs-ext"
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readlink,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises"
import { basename, join } from "node:path"
import type {
  AcpEngineSettings,
  InstalledEngine,
} from "../../protocol/engine.ts"
import { EnginePackageError, readRegistry } from "./acp-registry.ts"
import { engineTemplates, type EngineTemplate } from "./discovery.ts"
import { packageCommand, stagePackage } from "./package-install.ts"

export type PackageChange = Readonly<{
  action: "install" | "uninstall"
  templateId: string
  version: string
  installedVersion?: string
}>

async function receipt(directory: string) {
  const target = await readlink(join(directory, "current")).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error
    },
  )
  if (!target) return
  if (
    !/^build-[a-zA-Z0-9]{6}$/.test(target) ||
    !(await lstat(join(directory, target))).isDirectory()
  )
    throw new Error("Invalid managed engine directory.")
  const version = await readFile(
    join(directory, target, ".yakitori-version"),
    "utf8",
  )
  if (!/^\d+\.\d+\.\d+$/.test(version))
    throw new Error("Invalid managed engine version.")
  return { target, version }
}

function usage(command: string, settings: readonly AcpEngineSettings[]) {
  const users = settings.filter((item) => item.command === command)
  if (users.some((item) => item.enabled !== false)) return "enabled"
  if (users.length) return "disabled"
}

export async function installedPackages(
  root: string,
  settings: readonly AcpEngineSettings[],
) {
  const installed = await Promise.all(
    engineTemplates.map(
      async (template): Promise<InstalledEngine | undefined> => {
        const { templateId, label } = template
        const directory = join(root, templateId)
        const previous = await receipt(directory)
        if (!previous) return
        const executable = packageCommand(join(directory, "current"), template)
        const state = usage(executable, settings)
        return {
          templateId,
          label,
          executable,
          version: previous.version,
          ...(state && { usage: state }),
        }
      },
    ),
  )
  return installed.filter((item) => item !== undefined)
}

export async function changePackage(
  root: string,
  change: PackageChange,
  path: string,
  signal: AbortSignal,
  readSettings: () => Promise<readonly AcpEngineSettings[]>,
  verify: (
    template: EngineTemplate,
    command: string,
    home: string,
  ) => Promise<void>,
) {
  const template = engineTemplates.find(
    (item) => item.templateId === change.templateId,
  )
  if (!template) throw new EnginePackageError("Unknown managed engine.")
  const directory = join(root, template.templateId)
  for (const dir of [root, directory]) {
    await mkdir(dir, { mode: 0o700, recursive: true })
    if (!(await lstat(dir)).isDirectory())
      throw new Error("Expected a private engine directory.")
  }
  const current = join(directory, "current")
  const checkUnused = async () => {
    const state = usage(packageCommand(current, template), await readSettings())
    if (state && change.action === "uninstall")
      throw new EnginePackageError(
        "Remove the engine configuration before uninstalling it.",
      )
    if (state === "enabled")
      throw new EnginePackageError("Disable the engine before updating it.")
    signal.throwIfAborted()
  }
  // Different Yakitori processes can share a configuration home. Keep the
  // current symlink stable until the replacement has negotiated ACP v1.
  const lock = await open(join(directory, "install.lock"), "a+", 0o600)
  try {
    flockSync(lock.fd, "exnb")
    const previous = await receipt(directory)
    const expected =
      change.action === "uninstall" ? change.version : change.installedVersion
    if (previous?.version !== expected)
      throw new EnginePackageError(
        "Installed version changed. Rescan and retry.",
      )
    await checkUnused()
    if (change.action === "uninstall") {
      await unlink(current)
    } else {
      const { packages } = await readRegistry(signal)
      const pkg = packages.get(template.templateId)
      if (!pkg || pkg.version !== change.version)
        throw new EnginePackageError(
          "Package unavailable or version changed. Refresh the ACP Registry.",
        )
      if (
        previous &&
        pkg.version.localeCompare(previous.version, "en", { numeric: true }) <=
          0
      )
        throw new EnginePackageError("No newer version is available.")
      const build = await mkdtemp(join(directory, "build-"))
      const link = `${build}.link`
      try {
        const command = await stagePackage(
          pkg.distribution,
          template,
          build,
          path,
          signal,
        )
        const home = join(build, ".verify")
        await mkdir(home)
        await verify(template, command, home)
        await rm(home, { recursive: true, force: true })
        await writeFile(join(build, ".yakitori-version"), pkg.version, {
          flag: "wx",
        })
        await symlink(basename(build), link)
        await checkUnused()
        await rename(link, current)
      } catch (error) {
        await rm(link, { force: true })
        await rm(build, { recursive: true, force: true })
        throw error
      }
    }
    if (previous)
      await rm(join(directory, previous.target), {
        recursive: true,
        force: true,
      })
  } finally {
    await lock.close()
  }
}
