import type { AcpRegistryEntry } from "../../protocol/engine.ts"
import { isJsonObject } from "../../protocol/json.ts"
import { type EngineTemplate, engineTemplates } from "./discovery.ts"

const registryUrl =
  "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json"

export class EnginePackageError extends Error {}

export type Distribution =
  | Readonly<{ kind: "npm"; spec: string }>
  | Readonly<{ kind: "archive"; url: string; sha256?: string }>

// Only metadata and small checksums use this reader. The current index is
// 79 KB; use T3's 1 MiB registry ceiling and 30 s request budget.
export async function registryText(url: string, signal: AbortSignal) {
  const response = await fetch(url, {
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
  }).catch((cause: unknown) => {
    throw new EnginePackageError(
      `Could not reach ${new URL(url).hostname}: ${String(cause)}`,
    )
  })
  if (!response.ok || !response.body)
    throw new EnginePackageError(
      `Could not read ${new URL(url).hostname} (${response.status}).`,
    )
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.length
    if (size > 1024 * 1024)
      throw new EnginePackageError("ACP Registry response is too large.")
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString("utf8")
}

// A listing is not permission to run arbitrary registry commands, arguments,
// environment variables or package specs. Resolve only built-in launchers.
function distributionFor(
  template: EngineTemplate,
  version: string,
  distribution: unknown,
): Distribution | undefined {
  if (!isJsonObject(distribution) || !/^\d+\.\d+\.\d+$/.test(version)) return
  if (template.npm) {
    const spec = `${template.npm}@${version}`
    if (isJsonObject(distribution.npx) && distribution.npx.package === spec)
      return { kind: "npm", spec }
    return
  }
  const { platform, arch } = process
  if (
    !["darwin", "linux"].includes(platform) ||
    !["arm64", "x64"].includes(arch) ||
    !isJsonObject(distribution.binary)
  )
    return
  const target = `${platform}-${arch === "arm64" ? "aarch64" : "x86_64"}`
  const binary = distribution.binary[target]
  if (!isJsonObject(binary) || typeof binary.archive !== "string") return
  const url = binary.archive
  if (template.templateId === "cursor") {
    // Cursor publishes the SHA-256 next to the release, not in the index.
    if (
      url.startsWith(`https://downloads.cursor.com/lab/${version}-`) &&
      /^https:\/\/downloads\.cursor\.com\/lab\/[\d.]+-[a-f0-9]+\/(darwin|linux)\/(arm64|x64)\/agent-cli-package\.tar\.gz$/.test(
        url,
      ) &&
      url.endsWith(`/${platform}/${arch}/agent-cli-package.tar.gz`)
    )
      return { kind: "archive", url }
    return
  }
  if (
    typeof binary.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(binary.sha256)
  )
    return
  if (template.templateId === "opencode") {
    const extension = platform === "darwin" ? "zip" : "tar.gz"
    if (
      url !==
      `https://github.com/anomalyco/opencode/releases/download/v${version}/opencode-${platform}-${arch}.${extension}`
    )
      return
  } else if (template.templateId === "antigravity") {
    const prefix = `https://storage.googleapis.com/antigravity-public/antigravity-cli/${version}-`
    const suffix = `/${platform}-${arch === "arm64" ? "arm" : arch}/cli_${platform === "darwin" ? "mac" : "linux"}_${arch}.tar.gz`
    if (
      !url.startsWith(prefix) ||
      !url.endsWith(suffix) ||
      !/^\d+$/.test(url.slice(prefix.length, -suffix.length))
    )
      return
  } else return
  return { kind: "archive", url, sha256: binary.sha256 }
}

export async function readRegistry(signal: AbortSignal) {
  let index: unknown
  try {
    index = JSON.parse(await registryText(registryUrl, signal))
  } catch (error) {
    if (error instanceof SyntaxError)
      throw new EnginePackageError("Invalid ACP Registry JSON.")
    throw error
  }
  if (!isJsonObject(index) || !Array.isArray(index.agents))
    throw new EnginePackageError("Invalid ACP Registry response.")
  const entries: AcpRegistryEntry[] = []
  const packages = new Map<
    string,
    { version: string; distribution: Distribution }
  >()
  const seen = new Set<string>()
  for (const agent of index.agents) {
    if (!isJsonObject(agent)) continue
    const { id, name, version, description } = agent
    if (
      typeof id !== "string" ||
      !/^[a-z0-9][a-z0-9._-]{0,127}$/.test(id) ||
      typeof name !== "string" ||
      !name.trim() ||
      typeof version !== "string" ||
      version.length > 128 ||
      seen.has(id)
    )
      continue
    seen.add(id)
    const template = engineTemplates.find((item) => item.registryId === id)
    const distribution =
      template && distributionFor(template, version, agent.distribution)
    if (template && distribution)
      packages.set(template.templateId, { version, distribution })
    const link = agent.repository ?? agent.website
    const website = typeof link === "string" ? URL.parse(link) : null
    entries.push({
      id,
      version,
      name: template?.label ?? name.slice(0, 160),
      description:
        typeof description === "string" ? description.slice(0, 1024) : "",
      ...(template && { templateId: template.templateId }),
      ...(distribution && {
        source:
          distribution.kind === "npm"
            ? `npm: ${distribution.spec}`
            : new URL(distribution.url).hostname,
      }),
      ...(website?.protocol === "https:" &&
        !website.username &&
        !website.password && { website: website.href }),
    })
  }
  if (!entries.length)
    throw new EnginePackageError("No valid entries in ACP Registry.")
  entries.sort(
    (a, b) =>
      Number(!!b.source) - Number(!!a.source) || a.name.localeCompare(b.name),
  )
  return { entries, packages }
}
