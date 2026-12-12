import { randomUUID } from "node:crypto"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import bundled from "./codex-client-version.json" with { type: "json" }

const registry = "https://registry.npmjs.org/@openai%2Fcodex/latest"
const checkIntervalMs = 60 * 60_000
const retryIntervalMs = 5 * 60_000

function stableVersion(value: unknown): value is string {
  return typeof value === "string" && /^\d+\.\d+\.\d+$/.test(value)
}

export function newerCodexVersion(current: string, candidate: string): string {
  return candidate.localeCompare(current, "en", { numeric: true }) > 0
    ? candidate
    : current
}

// This request only reads public package metadata. Never pass account headers.
export async function latestCodexVersion(
  fetchFn = fetch,
  signal = AbortSignal.timeout(10_000),
): Promise<string | undefined> {
  try {
    const response = await fetchFn(registry, { redirect: "error", signal })
    if (!response.ok) return undefined
    const release: unknown = await response.json()
    if (
      typeof release === "object" &&
      release !== null &&
      "name" in release &&
      release.name === "@openai/codex" &&
      "version" in release &&
      stableVersion(release.version)
    )
      return release.version
    return undefined
  } catch (cause) {
    if (
      cause instanceof TypeError ||
      cause instanceof SyntaxError ||
      (signal.aborted && cause instanceof DOMException)
    )
      return undefined
    throw cause
  }
}

export type CodexClientVersions = ReturnType<typeof createCodexClientVersions>

// Registry state is shared. Only an account's own successful discovery can
// commit a version to its catalog, together with the models it produced.
export function createCodexClientVersions(input: {
  directory: string
  now?: () => number
  fetchFn?: typeof fetch
}) {
  const path = join(input.directory, "codex-client-version.json")
  const now = input.now ?? Date.now
  let candidate = bundled.clientVersion
  let checkedAt: number | undefined
  let failedAt: number | undefined
  let loading: Promise<void> | undefined
  let checking: Promise<void> | undefined
  const shutdown = new AbortController()

  const load = async () => {
    try {
      const saved: unknown = JSON.parse(await readFile(path, "utf8"))
      if (
        typeof saved !== "object" ||
        saved === null ||
        !("version" in saved) ||
        !stableVersion(saved.version) ||
        !("checkedAt" in saved) ||
        typeof saved.checkedAt !== "number" ||
        !Number.isSafeInteger(saved.checkedAt)
      )
        return
      candidate = newerCodexVersion(candidate, saved.version)
      checkedAt = saved.checkedAt
    } catch (cause) {
      if (
        cause instanceof SyntaxError ||
        (cause instanceof Error && "code" in cause)
      )
        return
      throw cause
    }
  }

  const check = async () => {
    const signal = AbortSignal.any([
      shutdown.signal,
      AbortSignal.timeout(10_000),
    ])
    const version = await latestCodexVersion(input.fetchFn, signal)
    if (shutdown.signal.aborted) return
    if (!version) {
      failedAt = now()
      return
    }
    candidate = newerCodexVersion(candidate, version)
    checkedAt = now()
    failedAt = undefined
    const temporary = `${path}.${randomUUID()}.tmp`
    try {
      await mkdir(input.directory, { recursive: true })
      await writeFile(
        temporary,
        JSON.stringify({ version: candidate, checkedAt }),
      )
      await rename(temporary, path)
    } catch (cause) {
      if (!(cause instanceof Error && "code" in cause)) throw cause
      // A read-only cache still permits in-memory discovery.
      await rm(temporary, { force: true }).catch((error: unknown) => {
        if (!(error instanceof Error && "code" in error)) throw error
      })
    }
  }

  const initialize = () => {
    loading ??= load()
    return loading
  }

  return {
    initialize,
    current(confirmed?: string) {
      return stableVersion(confirmed)
        ? newerCodexVersion(candidate, confirmed)
        : candidate
    },
    async refresh(force = false) {
      await initialize()
      if (shutdown.signal.aborted) return
      if (checking) return checking
      const last = failedAt ?? checkedAt
      const ttl = failedAt === undefined ? checkIntervalMs : retryIntervalMs
      if (!force && last !== undefined && now() >= last && now() - last < ttl)
        return
      checking = check().finally(() => {
        checking = undefined
      })
      await checking
    },
    async close() {
      shutdown.abort()
      await checking
    },
  }
}
