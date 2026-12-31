const targetSampleRate = 16_000
const maxDurationSeconds = 5 * 60
const meterIntervalMs = 1000 / 30
const meterMinDb = -60
const base64ChunkSize = 0x8000

export type BrowserAudioCaptureResult = Readonly<{
  wavBase64: string
  durationMs: number
}>

export type BrowserAudioCapture = Readonly<{
  stop(): Promise<BrowserAudioCaptureResult>
  cancel(): void
}>

type AudioContextConstructor = typeof AudioContext

function getAudioContextConstructor(): AudioContextConstructor | undefined {
  if (typeof AudioContext !== "undefined") return AudioContext
  const webkit = (
    globalThis as { webkitAudioContext?: AudioContextConstructor }
  ).webkitAudioContext
  return typeof webkit === "function" ? webkit : undefined
}

export function isBrowserAudioCaptureSupported(): boolean {
  return (
    typeof navigator !== "undefined" &&
    typeof navigator.mediaDevices?.getUserMedia === "function" &&
    getAudioContextConstructor() !== undefined
  )
}

function mergeFloat32Chunks(
  chunks: readonly Float32Array[],
  totalSamples: number,
): Float32Array {
  const merged = new Float32Array(totalSamples)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.length
  }
  return merged
}

function floatToInt16(sample: number): number {
  const clamped = Math.max(-1, Math.min(1, sample))
  return clamped < 0
    ? Math.round(clamped * 0x8000)
    : Math.round(clamped * 0x7fff)
}

function downsampleToInt16(
  samples: Float32Array,
  inputRate: number,
  outputRate: number,
): Int16Array {
  if (samples.length === 0) return new Int16Array(0)
  if (inputRate === outputRate) {
    const output = new Int16Array(samples.length)
    for (let i = 0; i < samples.length; i++) {
      output[i] = floatToInt16(samples[i] ?? 0)
    }
    return output
  }
  const ratio = inputRate / outputRate
  const outputLength = Math.max(1, Math.round(samples.length / ratio))
  const output = new Int16Array(outputLength)
  if (ratio > 1) {
    for (let i = 0; i < outputLength; i++) {
      const start = Math.floor(i * ratio)
      const end = Math.min(
        samples.length,
        Math.max(start + 1, Math.floor((i + 1) * ratio)),
      )
      let sum = 0
      for (let j = start; j < end; j++) {
        sum += samples[j] ?? 0
      }
      output[i] = floatToInt16(sum / (end - start))
    }
  } else {
    for (let i = 0; i < outputLength; i++) {
      const position = i * ratio
      const index = Math.floor(position)
      const fraction = position - index
      const a = samples[index] ?? 0
      const b = samples[Math.min(samples.length - 1, index + 1)] ?? a
      output[i] = floatToInt16(a + (b - a) * fraction)
    }
  }
  return output
}

function encodeWavPcm16(samples: Int16Array, sampleRate: number): Uint8Array {
  const dataSize = samples.length * 2
  const buffer = new ArrayBuffer(44 + dataSize)
  const view = new DataView(buffer)
  const writeAscii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) {
      view.setUint8(offset + i, text.charCodeAt(i))
    }
  }

  writeAscii(0, "RIFF")
  view.setUint32(4, 36 + dataSize, true)
  writeAscii(8, "WAVE")
  writeAscii(12, "fmt ")
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  writeAscii(36, "data")
  view.setUint32(40, dataSize, true)

  for (let i = 0; i < samples.length; i++) {
    view.setInt16(44 + i * 2, samples[i] ?? 0, true)
  }

  return new Uint8Array(buffer)
}

function bytesToBase64(bytes: Uint8Array): string {
  const parts: string[] = []
  for (let offset = 0; offset < bytes.length; offset += base64ChunkSize) {
    const slice = bytes.subarray(offset, offset + base64ChunkSize)
    parts.push(String.fromCharCode(...slice))
  }
  return btoa(parts.join(""))
}

function rmsLevel(samples: Float32Array): number {
  if (samples.length === 0) return 0
  let sumSquares = 0
  for (let i = 0; i < samples.length; i++) {
    const sample = samples[i] ?? 0
    sumSquares += sample * sample
  }
  const rms = Math.sqrt(sumSquares / samples.length)
  if (rms <= 0) return 0
  const db = 20 * Math.log10(rms)
  if (!Number.isFinite(db)) return 0
  return Math.max(0, Math.min(1, (db - meterMinDb) / -meterMinDb))
}

export async function startBrowserAudioCapture(
  onLevel: (level: number) => void,
): Promise<BrowserAudioCapture> {
  const AudioCtx = getAudioContextConstructor()
  if (
    !AudioCtx ||
    typeof navigator === "undefined" ||
    !navigator.mediaDevices?.getUserMedia
  ) {
    throw new Error(
      "Browser audio capture is not supported in this environment.",
    )
  }

  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true,
    },
  })

  let context: AudioContext | undefined
  let source: MediaStreamAudioSourceNode | undefined
  let processor: ScriptProcessorNode | undefined
  let sink: GainNode | undefined

  const release = () => {
    if (processor) {
      processor.onaudioprocess = null
      processor.disconnect()
      processor = undefined
    }
    if (source) {
      source.disconnect()
      source = undefined
    }
    if (sink) {
      sink.disconnect()
      sink = undefined
    }
    for (const track of stream.getTracks()) {
      track.stop()
    }
    if (context && context.state !== "closed") {
      const closing = context
      context = undefined
      void closing.close().catch(() => {})
    }
  }

  try {
    context = new AudioCtx()
    if (context.state === "suspended") {
      await context.resume()
    }
    const sampleRate = context.sampleRate
    const maxSamples = Math.floor(sampleRate * maxDurationSeconds)
    const chunks: Float32Array[] = []
    let totalSamples = 0
    let ended = false
    let lastLevelAt = 0

    source = context.createMediaStreamSource(stream)
    // ScriptProcessorNode keeps capture synchronous across Chromium/Electron/Vite
    // without requiring a separately bundled AudioWorklet module.
    processor = context.createScriptProcessor(4096, 1, 1)
    sink = context.createGain()
    sink.gain.value = 0

    processor.onaudioprocess = (event) => {
      if (ended) return
      const input = event.inputBuffer.getChannelData(0)
      const remaining = maxSamples - totalSamples
      if (remaining > 0) {
        const take = Math.min(input.length, remaining)
        chunks.push(new Float32Array(input.subarray(0, take)))
        totalSamples += take
      }
      const now = performance.now()
      if (now - lastLevelAt >= meterIntervalMs) {
        lastLevelAt = now
        onLevel(rmsLevel(input))
      }
    }

    source.connect(processor)
    processor.connect(sink)
    sink.connect(context.destination)

    return {
      async stop() {
        if (ended) {
          return {
            wavBase64: bytesToBase64(
              encodeWavPcm16(new Int16Array(0), targetSampleRate),
            ),
            durationMs: 0,
          }
        }
        ended = true
        release()
        const merged = mergeFloat32Chunks(chunks, totalSamples)
        chunks.length = 0
        const durationMs = Math.round((merged.length / sampleRate) * 1000)
        const pcm16 = downsampleToInt16(merged, sampleRate, targetSampleRate)
        const wavBytes = encodeWavPcm16(pcm16, targetSampleRate)
        return {
          wavBase64: bytesToBase64(wavBytes),
          durationMs,
        }
      },
      cancel() {
        if (ended) return
        ended = true
        chunks.length = 0
        totalSamples = 0
        release()
      },
    }
  } catch (error) {
    release()
    throw error
  }
}
