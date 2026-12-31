import { type ChildProcess, spawn } from "node:child_process"
import { fileURLToPath } from "node:url"

const TARGET_SAMPLE_RATE = 16_000
const IDLE_UNLOAD_MS = 5 * 60 * 1_000
const MAX_STDERR_TAIL_CHARS = 512

export type DecodedWavAudio = Readonly<{
  pcm: Float32Array
  sampleRate: number
  durationMs: number
}>

export function decodeWavPcm16Mono(wav: Buffer): DecodedWavAudio {
  if (wav.byteLength < 44) {
    throw new Error("Invalid WAV audio: file is too short.")
  }
  if (
    wav.toString("ascii", 0, 4) !== "RIFF" ||
    wav.toString("ascii", 8, 12) !== "WAVE"
  ) {
    throw new Error("Invalid WAV audio: missing RIFF/WAVE header.")
  }

  let sampleRate = 0
  let audioFormat = 0
  let numChannels = 0
  let bitsPerSample = 0
  let foundFmt = false
  let dataStart = -1
  let dataLength = 0

  let offset = 12
  while (offset + 8 <= wav.byteLength) {
    const chunkId = wav.toString("ascii", offset, offset + 4)
    const chunkSize = wav.readUInt32LE(offset + 4)
    const chunkDataStart = offset + 8
    const available = Math.max(0, wav.byteLength - chunkDataStart)
    const boundedSize = Math.min(chunkSize, available)

    if (chunkId === "fmt ") {
      if (boundedSize < 16) {
        throw new Error("Invalid WAV audio: truncated fmt chunk.")
      }
      audioFormat = wav.readUInt16LE(chunkDataStart)
      numChannels = wav.readUInt16LE(chunkDataStart + 2)
      sampleRate = wav.readUInt32LE(chunkDataStart + 4)
      bitsPerSample = wav.readUInt16LE(chunkDataStart + 14)
      foundFmt = true
    } else if (chunkId === "data") {
      dataStart = chunkDataStart
      dataLength = boundedSize
      break
    }

    offset = chunkDataStart + chunkSize + (chunkSize % 2)
  }

  if (!foundFmt || dataStart < 0) {
    throw new Error("Invalid WAV audio: missing fmt or data chunk.")
  }
  if (audioFormat !== 1) {
    throw new Error(`Unsupported WAV format ${audioFormat}: expected PCM16.`)
  }
  if (numChannels !== 1) {
    throw new Error(
      `Unsupported WAV channel count ${numChannels}: expected mono.`,
    )
  }
  if (bitsPerSample !== 16) {
    throw new Error(
      `Unsupported WAV bit depth ${bitsPerSample}: expected 16-bit PCM.`,
    )
  }
  if (sampleRate <= 0) {
    throw new Error("Invalid WAV audio: sample rate must be positive.")
  }

  const sampleCount = Math.floor(dataLength / 2)
  const pcm = new Float32Array(sampleCount)
  for (let i = 0; i < sampleCount; i += 1) {
    pcm[i] = wav.readInt16LE(dataStart + i * 2) / 32768
  }
  const durationMs = Math.round((sampleCount / sampleRate) * 1000)
  return { pcm, sampleRate, durationMs }
}

export function resamplePcmTo16kHz(
  pcm: Float32Array,
  sampleRate: number,
): Float32Array {
  if (sampleRate === TARGET_SAMPLE_RATE || pcm.length === 0) return pcm
  if (
    sampleRate > TARGET_SAMPLE_RATE &&
    sampleRate % TARGET_SAMPLE_RATE === 0
  ) {
    const factor = sampleRate / TARGET_SAMPLE_RATE
    const outLength = Math.floor(pcm.length / factor)
    const out = new Float32Array(outLength)
    for (let i = 0; i < outLength; i += 1) {
      let sum = 0
      const base = i * factor
      for (let j = 0; j < factor; j += 1) {
        sum += pcm[base + j] ?? 0
      }
      out[i] = sum / factor
    }
    return out
  }
  const ratio = sampleRate / TARGET_SAMPLE_RATE
  const outLength = Math.max(1, Math.round(pcm.length / ratio))
  const out = new Float32Array(outLength)
  for (let i = 0; i < outLength; i += 1) {
    const srcPos = i * ratio
    const left = Math.floor(srcPos)
    const right = Math.min(pcm.length - 1, left + 1)
    const frac = srcPos - left
    out[i] = (pcm[left] ?? 0) * (1 - frac) + (pcm[right] ?? 0) * frac
  }
  return out
}

export type LocalWorkerProbeResult = Readonly<{
  available: boolean
  backends: readonly string[]
}>

export type LocalWorkerTranscribeInput = Readonly<{
  modelId: string
  modelPath: string
  wavBase64: string
  language?: string
  vocabulary?: readonly string[]
  prompt?: string
}>

export type LocalWorkerTranscribeResult = Readonly<{
  text: string
  rawText: string
  language: string
  durationMs: number
}>

export type LocalSpeechWorkerOptions = Readonly<{
  runnerPath?: string
  idleUnloadMs?: number
}>

export type LocalSpeechWorker = Readonly<{
  probeRuntime(): Promise<LocalWorkerProbeResult>
  transcribe(
    input: LocalWorkerTranscribeInput,
  ): Promise<LocalWorkerTranscribeResult>
  loadedModelId(): string | undefined
  unload(): Promise<void>
  close(): Promise<void>
}>

type WorkerResponseMessage = Readonly<{
  id: number
  ok: boolean
  result?: unknown
  error?: string
}>

type PendingRequest = Readonly<{
  resolve: (value: unknown) => void
  reject: (error: Error) => void
}>

function isWorkerResponse(value: unknown): value is WorkerResponseMessage {
  return (
    typeof value === "object" &&
    value !== null &&
    "id" in value &&
    typeof (value as { id: unknown }).id === "number" &&
    "ok" in value &&
    typeof (value as { ok: unknown }).ok === "boolean"
  )
}

export function createLocalSpeechWorker(
  options: LocalSpeechWorkerOptions = {},
): LocalSpeechWorker {
  const runnerPath =
    options.runnerPath ??
    fileURLToPath(
      new URL(
        import.meta.url.endsWith(".ts")
          ? "./local-runner.mjs"
          : "./speech-worker.js",
        import.meta.url,
      ),
    )
  const idleUnloadMs = options.idleUnloadMs ?? IDLE_UNLOAD_MS

  let child: ChildProcess | undefined
  let stderrTail = ""
  let nextId = 1
  let currentModelId: string | undefined
  let idleTimer: ReturnType<typeof setTimeout> | undefined
  let cachedProbe: Promise<LocalWorkerProbeResult> | undefined
  let queue: Promise<unknown> = Promise.resolve()
  let closed = false

  const pending = new Map<number, PendingRequest>()

  const clearIdleTimer = () => {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer)
      idleTimer = undefined
    }
  }

  const scheduleIdleUnload = () => {
    clearIdleTimer()
    if (idleUnloadMs <= 0 || currentModelId === undefined) return
    idleTimer = setTimeout(() => {
      idleTimer = undefined
      void unloadInternal().catch(() => {})
    }, idleUnloadMs)
    idleTimer.unref()
  }

  const rejectAllPending = (message: string) => {
    const entries = [...pending.values()]
    pending.clear()
    for (const entry of entries) {
      entry.reject(new Error(message))
    }
  }

  const ensureChild = (): ChildProcess => {
    if (closed) {
      throw new Error("Local speech worker has been closed.")
    }
    if (child?.connected && !child.killed) {
      return child
    }

    stderrTail = ""
    const proc = spawn(process.execPath, [runnerPath], {
      stdio: ["ignore", "ignore", "pipe", "ipc"],
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    })

    proc.stderr?.on("data", (chunk: Buffer) => {
      stderrTail = `${stderrTail}${chunk.toString("utf8")}`.slice(
        -MAX_STDERR_TAIL_CHARS,
      )
    })

    proc.on("message", (raw) => {
      if (!isWorkerResponse(raw)) return
      const request = pending.get(raw.id)
      if (request === undefined) return
      pending.delete(raw.id)
      if (raw.ok) {
        request.resolve(raw.result)
      } else {
        request.reject(
          new Error(raw.error ?? "Local speech worker command failed."),
        )
      }
    })

    proc.on("error", (error) => {
      if (child === proc) {
        child = undefined
        currentModelId = undefined
        clearIdleTimer()
      }
      rejectAllPending(`Local speech worker error: ${error.message}`)
    })

    proc.on("exit", (code, signal) => {
      if (child === proc) {
        child = undefined
        currentModelId = undefined
        clearIdleTimer()
      }
      const detail = stderrTail.trim()
      const reason =
        signal !== null
          ? `terminated by signal ${signal}`
          : `exited with code ${code ?? "unknown"}`
      rejectAllPending(
        detail === ""
          ? `Local speech worker ${reason}.`
          : `Local speech worker ${reason}: ${detail}`,
      )
    })

    child = proc
    return proc
  }

  const sendRequest = <T>(payload: Record<string, unknown>): Promise<T> => {
    const proc = ensureChild()
    const id = nextId
    nextId += 1
    return new Promise<T>((resolve, reject) => {
      pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
      })
      proc.send({ ...payload, id }, (error) => {
        if (error !== null && error !== undefined) {
          pending.delete(id)
          reject(error)
        }
      })
    })
  }

  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const next = queue.then(task, task)
    queue = next.catch(() => {})
    return next
  }

  const unloadInternal = (): Promise<void> =>
    enqueue(async () => {
      clearIdleTimer()
      currentModelId = undefined
      if (child === undefined || !child.connected) return
      await sendRequest({ kind: "unload" })
    })

  return {
    probeRuntime(): Promise<LocalWorkerProbeResult> {
      cachedProbe ??= enqueue(async () => {
        try {
          const result = await sendRequest<{ backends?: readonly string[] }>({
            kind: "backends",
          })
          return {
            available: true,
            backends: Array.isArray(result?.backends) ? result.backends : [],
          }
        } catch {
          return { available: false, backends: [] }
        }
      })
      return cachedProbe
    },

    transcribe(
      input: LocalWorkerTranscribeInput,
    ): Promise<LocalWorkerTranscribeResult> {
      return enqueue(async () => {
        clearIdleTimer()
        const result = await sendRequest<LocalWorkerTranscribeResult>({
          kind: "transcribe",
          modelPath: input.modelPath,
          wavBase64: input.wavBase64,
          ...(input.language === undefined ? {} : { language: input.language }),
          ...(input.vocabulary === undefined
            ? {}
            : { vocabulary: input.vocabulary }),
          ...(input.prompt === undefined ? {} : { prompt: input.prompt }),
        })
        currentModelId = input.modelId
        scheduleIdleUnload()
        return result
      })
    },

    loadedModelId(): string | undefined {
      return currentModelId
    },

    unload: unloadInternal,

    async close(): Promise<void> {
      closed = true
      clearIdleTimer()
      currentModelId = undefined
      const proc = child
      child = undefined
      rejectAllPending("Local speech worker closed.")
      if (proc !== undefined && !proc.killed) {
        if (proc.connected) proc.disconnect()
        proc.kill("SIGTERM")
      }
    },
  }
}
