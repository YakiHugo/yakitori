import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { createWriteStream } from "node:fs"
import {
  access,
  chmod,
  constants,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
} from "node:fs/promises"
import { delimiter, isAbsolute, join, sep } from "node:path"
import { pipeline } from "node:stream/promises"
import { promisify } from "node:util"
import {
  type Distribution,
  EnginePackageError,
  registryText,
} from "./acp-registry.ts"
import { type EngineTemplate, findExecutable } from "./discovery.ts"

// T3 ACP Registry's archive budget. Stream downloads to disk; cap expanded
// content at twice that size so staging cannot consume unbounded disk space.
const archiveLimit = 1024 ** 3

export function packageCommand(root: string, template: EngineTemplate) {
  if (template.npm) return join(root, "node_modules", ".bin", template.command)
  if (template.templateId === "cursor")
    return join(root, "dist-package", template.command)
  return join(root, template.command)
}

async function installNpm(
  spec: string,
  root: string,
  path: string,
  signal: AbortSignal,
) {
  const npm = await findExecutable(
    path.split(delimiter).filter(isAbsolute),
    "npm",
  )
  if (!npm)
    throw new EnginePackageError(
      "Install Node.js with npm and restart Yakitori.",
    )
  // No user npmrc, inherited credentials, workspace config or lifecycle scripts.
  const home = join(root, ".npm-home")
  await mkdir(home)
  try {
    await promisify(execFile)(
      npm,
      [
        "install",
        "--prefix",
        root,
        "--no-global",
        "--no-save",
        "--no-package-lock",
        "--no-audit",
        "--no-fund",
        "--ignore-scripts",
        "--engine-strict",
        "--registry=https://registry.npmjs.org/",
        spec,
      ],
      {
        cwd: root,
        env: { HOME: home, PATH: path },
        signal,
        killSignal: "SIGKILL",
      },
    )
  } catch (cause) {
    signal.throwIfAborted()
    const reason =
      cause instanceof Error && "stderr" in cause
        ? String(cause.stderr).slice(-1000)
        : String(cause)
    throw new EnginePackageError(`npm could not install ${spec}: ${reason}`)
  }
  await rm(home, { recursive: true, force: true })
  const name = spec.slice(0, spec.lastIndexOf("@"))
  const manifest = JSON.parse(
    await readFile(join(root, "node_modules", name, "package.json"), "utf8"),
  )
  if (`${manifest.name}@${manifest.version}` !== spec)
    throw new EnginePackageError(
      "Installed npm package does not match the requested version.",
    )
}

async function download(
  url: string,
  file: string,
  hash: string,
  signal: AbortSignal,
) {
  let response = await fetch(url, { redirect: "manual", signal })
  // GitHub releases redirect to a signed asset. Never follow arbitrary URLs
  // from an index or forward credentials to the asset host.
  const location = response.headers.get("location")
  if (
    url.startsWith("https://github.com/") &&
    location?.startsWith("https://release-assets.githubusercontent.com/")
  ) {
    await response.body?.cancel()
    response = await fetch(location, { redirect: "error", signal })
  }
  if (!response.ok || !response.body)
    throw new EnginePackageError(`Engine download failed (${response.status}).`)
  const digest = createHash("sha256")
  let bytes = 0
  await pipeline(
    response.body,
    async function* (chunks) {
      for await (const chunk of chunks) {
        bytes += chunk.length
        if (bytes > archiveLimit)
          throw new EnginePackageError("Engine archive exceeds 1 GiB.")
        digest.update(chunk)
        yield chunk
      }
    },
    createWriteStream(file, { flags: "wx", mode: 0o600 }),
    { signal },
  )
  if (digest.digest("hex") !== hash)
    throw new EnginePackageError("Engine download failed SHA-256 verification.")
}

async function unpack(
  file: string,
  root: string,
  template: EngineTemplate,
  zip: boolean,
) {
  if (zip) {
    // The OpenCode zip contains one standalone binary. Never extract a
    // registry-provided filename, symlink or other entry into the filesystem.
    const { openPromise } = await import("yauzl")
    const archive = await openPromise(file, {
      lazyEntries: true,
      autoClose: false,
    })
    try {
      for await (const entry of archive.eachEntry()) {
        if (
          entry.fileName !== "opencode" ||
          entry.uncompressedSize > 2 * archiveLimit
        )
          continue
        await pipeline(
          await archive.openReadStreamPromise(entry),
          createWriteStream(join(root, "opencode"), {
            flags: "wx",
            mode: 0o700,
          }),
        )
      }
    } finally {
      archive.close()
    }
    return
  }
  const { extract } = await import("tar")
  let remaining = 2 * archiveLimit
  await extract({
    file,
    cwd: root,
    strict: true,
    preserveOwner: false,
    noChmod: true,
    filter(path, entry) {
      if (
        !("type" in entry) ||
        entry.type !== "File" ||
        path.startsWith("/") ||
        path.includes("\\") ||
        path.split("/").includes("..")
      )
        return false
      const name = path.replace(/^\.\//, "")
      if (
        template.templateId === "cursor"
          ? !name.startsWith("dist-package/")
          : name !==
            (template.templateId === "antigravity" ? "antigravity" : "opencode")
      )
        return false
      remaining -= entry.size
      return remaining >= 0
    },
  })
  if (remaining < 0)
    throw new EnginePackageError("Engine archive expands beyond 2 GiB.")
  if (template.templateId === "antigravity")
    await rename(join(root, "antigravity"), join(root, "agy"))
}

export async function stagePackage(
  distribution: Distribution,
  template: EngineTemplate,
  root: string,
  path: string,
  signal: AbortSignal,
) {
  const command = packageCommand(root, template)
  if (distribution.kind === "npm") {
    await installNpm(distribution.spec, root, path, signal)
  } else {
    const { url, sha256 } = distribution
    const hash =
      sha256 ??
      (await registryText(`${url}.sha256`, signal)).trim().split(/\s+/)[0]
    if (!hash || !/^[a-f0-9]{64}$/.test(hash))
      throw new EnginePackageError("Missing engine checksum.")
    const file = join(root, "download")
    try {
      await download(url, file, hash, signal)
    } catch (cause) {
      // fetch reports connection failures (including a truncated body) as
      // TypeError. Don't lose the download context at the RPC boundary.
      if (!(cause instanceof TypeError)) throw cause
      throw new EnginePackageError(
        `Could not download from ${new URL(url).hostname}. Check your connection and retry.`,
        { cause },
      )
    }
    await unpack(file, root, template, url.endsWith(".zip"))
    await rm(file)
    await chmod(command, 0o700)
  }
  const target = await realpath(command)
  if (
    !target.startsWith((await realpath(root)) + sep) ||
    !(await stat(target)).isFile()
  )
    throw new EnginePackageError("Invalid managed engine executable.")
  await access(command, constants.X_OK)
  return command
}
