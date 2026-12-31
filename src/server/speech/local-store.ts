import { createHash } from "node:crypto"
import { mkdir, open, rename, rm, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import type {
  SpeechDownloadMirror,
  SpeechLocalModelInfo,
  SpeechModelDownloadState,
} from "../../protocol/rpc-speech.ts"
import {
  buildModelDownloadUrl,
  findLocalSpeechModel,
  LOCAL_SPEECH_MODELS,
  type LocalSpeechModelEntry,
  type ResolvedDownloadMirror,
} from "./local-catalog.ts"

const DEFAULT_PROBE_TIMEOUT_MS = 3_000

export type LocalModelStoreOptions = Readonly<{
  modelsDir: string
  catalog?: readonly LocalSpeechModelEntry[]
  fetchFn?: typeof fetch
  probeTimeoutMs?: number
  externalCacheDirs?: readonly string[]
  urlBuilder?: (
    model: LocalSpeechModelEntry,
    mirror: ResolvedDownloadMirror,
  ) => string
}>

export type LocalModelStore = Readonly<{
  list(loadedModelId?: string): Promise<readonly SpeechLocalModelInfo[]>
  resolveInstalledPath(modelId: string): Promise<string | undefined>
  download(modelId: string, mirror?: SpeechDownloadMirror): Promise<void>
  cancel(modelId: string): Promise<void>
  delete(modelId: string): Promise<void>
  close(): Promise<void>
}>

type ActiveDownload = {
  controller: AbortController
  promise: Promise<void>
  state: SpeechModelDownloadState
}

function defaultExternalCachePaths(
  model: LocalSpeechModelEntry,
  externalCacheDirs: readonly string[] | undefined,
): readonly string[] {
  if (externalCacheDirs !== undefined) {
    return externalCacheDirs.map((dir) => join(dir, model.filename))
  }
  const home = homedir()
  const paths: string[] = []
  if (process.platform === "darwin") {
    paths.push(
      join(
        home,
        "Library",
        "Application Support",
        "com.pais.handy",
        "models",
        model.filename,
      ),
    )
  }
  const hfRepoDir = `models--${model.repo.replace("/", "--")}`
  paths.push(
    join(
      home,
      ".cache",
      "huggingface",
      "hub",
      hfRepoDir,
      "snapshots",
      model.revision,
      model.filename,
    ),
  )
  return paths
}

async function fileMatchesSize(
  filePath: string,
  expectedSize: number,
): Promise<boolean> {
  try {
    const info = await stat(filePath)
    return info.isFile() && info.size === expectedSize
  } catch {
    return false
  }
}

function sanitizeDownloadError(error: unknown): string {
  if (error instanceof Error) {
    const message = error.message.split("\n")[0]?.trim() ?? ""
    if (message !== "") return message.slice(0, 240)
  }
  return "Model download failed."
}

async function pickMirrorOrder(
  model: LocalSpeechModelEntry,
  mirror: SpeechDownloadMirror,
  fetchFn: typeof fetch,
  urlBuilder: (
    model: LocalSpeechModelEntry,
    resolved: ResolvedDownloadMirror,
  ) => string,
  probeTimeoutMs: number,
  signal: AbortSignal,
): Promise<readonly ResolvedDownloadMirror[]> {
  if (mirror === "huggingface") return ["huggingface"]
  if (mirror === "hf-mirror") return ["hf-mirror"]

  const candidates: readonly ResolvedDownloadMirror[] = [
    "huggingface",
    "hf-mirror",
  ]

  const probe = async (
    candidate: ResolvedDownloadMirror,
  ): Promise<ResolvedDownloadMirror> => {
    const response = await fetchFn(urlBuilder(model, candidate), {
      method: "HEAD",
      redirect: "follow",
      signal: AbortSignal.any([signal, AbortSignal.timeout(probeTimeoutMs)]),
    })
    if (!response.ok) {
      throw new Error(`Probe failed with HTTP ${response.status}`)
    }
    return candidate
  }

  try {
    const winner = await Promise.any(candidates.map((c) => probe(c)))
    const fallback = candidates.find((c) => c !== winner)
    return fallback ? [winner, fallback] : [winner]
  } catch {
    return candidates
  }
}

export function createLocalModelStore(
  options: LocalModelStoreOptions,
): LocalModelStore {
  const catalog = options.catalog ?? LOCAL_SPEECH_MODELS
  const fetchFn = options.fetchFn ?? fetch
  const probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS
  const urlBuilder = options.urlBuilder ?? buildModelDownloadUrl

  const activeDownloads = new Map<string, ActiveDownload>()
  const terminalStates = new Map<string, SpeechModelDownloadState>()

  const resolveInstalledPathForModel = async (
    model: LocalSpeechModelEntry,
  ): Promise<string | undefined> => {
    const primary = join(options.modelsDir, model.filename)
    if (await fileMatchesSize(primary, model.sizeBytes)) return primary
    for (const candidate of defaultExternalCachePaths(
      model,
      options.externalCacheDirs,
    )) {
      if (await fileMatchesSize(candidate, model.sizeBytes)) return candidate
    }
    return undefined
  }

  const downloadFromMirror = async (
    model: LocalSpeechModelEntry,
    mirror: ResolvedDownloadMirror,
    entry: ActiveDownload,
  ): Promise<void> => {
    const partPath = join(options.modelsDir, `${model.filename}.part`)
    const finalPath = join(options.modelsDir, model.filename)
    await mkdir(options.modelsDir, { recursive: true })
    await rm(partPath, { force: true })

    entry.state = {
      status: "downloading",
      downloadedBytes: 0,
      totalBytes: model.sizeBytes,
      mirror,
    }

    const response = await fetchFn(urlBuilder(model, mirror), {
      method: "GET",
      redirect: "follow",
      signal: entry.controller.signal,
    })
    if (!response.ok) {
      throw new Error(
        `Download failed from ${mirror} (HTTP ${response.status}).`,
      )
    }
    if (response.body === null) {
      throw new Error(`Download response from ${mirror} had no body.`)
    }

    const headerLength = Number(response.headers.get("content-length") ?? "0")
    const totalBytes =
      Number.isFinite(headerLength) && headerLength > 0
        ? headerLength
        : model.sizeBytes

    const hash = createHash("sha256")
    const file = await open(partPath, "w", 0o644)
    let downloadedBytes = 0
    const reader = response.body.getReader()
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (value === undefined || value.byteLength === 0) continue
        hash.update(value)
        await file.write(value)
        downloadedBytes += value.byteLength
        entry.state = {
          status: "downloading",
          downloadedBytes,
          totalBytes,
          mirror,
        }
      }
      await file.sync()
    } catch (error) {
      await reader.cancel().catch(() => {})
      throw error
    } finally {
      await file.close()
    }

    entry.state = {
      status: "verifying",
      downloadedBytes,
      totalBytes,
      mirror,
    }

    const digest = hash.digest("hex")
    if (downloadedBytes !== model.sizeBytes || digest !== model.sha256) {
      await rm(partPath, { force: true })
      throw new Error("Downloaded model failed SHA-256 integrity verification.")
    }

    await rename(partPath, finalPath)
    entry.state = {
      status: "installed",
      downloadedBytes: model.sizeBytes,
      totalBytes: model.sizeBytes,
      mirror,
    }
  }

  return {
    async list(
      loadedModelId?: string,
    ): Promise<readonly SpeechLocalModelInfo[]> {
      return Promise.all(
        catalog.map(async (model): Promise<SpeechLocalModelInfo> => {
          const installedPath = await resolveInstalledPathForModel(model)
          const installed = installedPath !== undefined
          const active = activeDownloads.get(model.id)
          const terminal = terminalStates.get(model.id)
          const download: SpeechModelDownloadState = active
            ? active.state
            : installed
              ? {
                  status: "installed",
                  downloadedBytes: model.sizeBytes,
                  totalBytes: model.sizeBytes,
                  ...(terminal?.mirror ? { mirror: terminal.mirror } : {}),
                }
              : (terminal ?? {
                  status: "idle",
                  downloadedBytes: 0,
                  totalBytes: model.sizeBytes,
                })
          return {
            id: model.id,
            name: model.name,
            description: model.description,
            sizeBytes: model.sizeBytes,
            license: model.license,
            ...(model.recommended === undefined
              ? {}
              : { recommended: model.recommended }),
            ...(model.zhErrorPercent === undefined
              ? {}
              : { zhErrorPercent: model.zhErrorPercent }),
            ...(model.enErrorPercent === undefined
              ? {}
              : { enErrorPercent: model.enErrorPercent }),
            ...(model.acceleratedSecondsPer30s === undefined
              ? {}
              : { acceleratedSecondsPer30s: model.acceleratedSecondsPer30s }),
            ...(model.cpuSecondsPer30s === undefined
              ? {}
              : { cpuSecondsPer30s: model.cpuSecondsPer30s }),
            installed,
            loaded: loadedModelId === model.id,
            download,
          }
        }),
      )
    },

    async resolveInstalledPath(modelId: string): Promise<string | undefined> {
      const model = findLocalSpeechModel(modelId, catalog)
      if (model === undefined) return undefined
      return resolveInstalledPathForModel(model)
    },

    download(
      modelId: string,
      mirror: SpeechDownloadMirror = "auto",
    ): Promise<void> {
      const model = findLocalSpeechModel(modelId, catalog)
      if (model === undefined) {
        return Promise.reject(
          new Error(`Unknown local speech model: ${modelId}`),
        )
      }

      const existing = activeDownloads.get(model.id)
      if (existing !== undefined) return existing.promise

      const controller = new AbortController()
      const entry: ActiveDownload = {
        controller,
        state: {
          status: "downloading",
          downloadedBytes: 0,
          totalBytes: model.sizeBytes,
        },
        promise: Promise.resolve(),
      }
      terminalStates.delete(model.id)
      activeDownloads.set(model.id, entry)

      const run = async () => {
        try {
          if ((await resolveInstalledPathForModel(model)) !== undefined) {
            terminalStates.set(model.id, {
              status: "installed",
              downloadedBytes: model.sizeBytes,
              totalBytes: model.sizeBytes,
            })
            return
          }

          const mirrors = await pickMirrorOrder(
            model,
            mirror,
            fetchFn,
            urlBuilder,
            probeTimeoutMs,
            controller.signal,
          )

          let lastError: unknown
          for (const candidate of mirrors) {
            if (controller.signal.aborted) return
            try {
              await downloadFromMirror(model, candidate, entry)
              terminalStates.set(model.id, entry.state)
              return
            } catch (error) {
              if (controller.signal.aborted) {
                await rm(join(options.modelsDir, `${model.filename}.part`), {
                  force: true,
                })
                return
              }
              lastError = error
              // Do not retry another mirror on integrity mismatch when the
              // caller explicitly pinned a single mirror; auto mode may try
              // the fallback mirror.
            }
          }

          const message = sanitizeDownloadError(lastError)
          terminalStates.set(model.id, {
            status: "error",
            downloadedBytes: 0,
            totalBytes: model.sizeBytes,
            error: message,
          })
          throw new Error(message)
        } finally {
          if (activeDownloads.get(model.id) === entry) {
            activeDownloads.delete(model.id)
          }
          if (controller.signal.aborted) {
            await rm(join(options.modelsDir, `${model.filename}.part`), {
              force: true,
            })
            terminalStates.delete(model.id)
          }
        }
      }

      entry.promise = run()
      return entry.promise
    },

    async cancel(modelId: string): Promise<void> {
      const model = findLocalSpeechModel(modelId, catalog)
      if (model === undefined) {
        throw new Error(`Unknown local speech model: ${modelId}`)
      }
      const active = activeDownloads.get(model.id)
      if (active !== undefined) {
        active.controller.abort()
        await active.promise.catch(() => {})
      }
      await rm(join(options.modelsDir, `${model.filename}.part`), {
        force: true,
      })
      terminalStates.delete(model.id)
    },

    async delete(modelId: string): Promise<void> {
      const model = findLocalSpeechModel(modelId, catalog)
      if (model === undefined) {
        throw new Error(`Unknown local speech model: ${modelId}`)
      }
      const active = activeDownloads.get(model.id)
      if (active !== undefined) {
        active.controller.abort()
        await active.promise.catch(() => {})
      }
      await rm(join(options.modelsDir, `${model.filename}.part`), {
        force: true,
      })
      await rm(join(options.modelsDir, model.filename), { force: true })
      terminalStates.delete(model.id)
    },

    async close(): Promise<void> {
      const entries = [...activeDownloads.values()]
      for (const entry of entries) entry.controller.abort()
      await Promise.all(entries.map((entry) => entry.promise.catch(() => {})))
    },
  }
}
