const TARGET_SAMPLE_RATE = 16_000

let transcribeModulePromise
let cachedModelPath
let cachedModel
let cachedSession

async function loadTranscribeModule() {
  transcribeModulePromise ??= import("transcribe-cpp")
  return transcribeModulePromise
}

function disposeLoadedModel() {
  if (cachedSession !== undefined) {
    try {
      cachedSession.dispose()
    } catch {
      // Ignore cleanup errors on shutdown or model swap.
    }
    cachedSession = undefined
  }
  if (cachedModel !== undefined) {
    try {
      cachedModel.dispose()
    } catch {
      // Ignore cleanup errors on shutdown or model swap.
    }
    cachedModel = undefined
  }
  cachedModelPath = undefined
}

function decodeWavPcm16Mono(wav) {
  if (!Buffer.isBuffer(wav) || wav.byteLength < 44) {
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

function resampleTo16kHz(pcm, sampleRate) {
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

async function ensureSession(modelPath) {
  if (
    cachedModelPath === modelPath &&
    cachedModel !== undefined &&
    cachedSession !== undefined
  ) {
    return { model: cachedModel, session: cachedSession }
  }
  disposeLoadedModel()
  const mod = await loadTranscribeModule()
  let model
  try {
    model = await mod.TranscribeModel.load(modelPath, { backend: "auto" })
  } catch {
    model = await mod.TranscribeModel.load(modelPath, { backend: "cpu" })
  }
  const session = model.createSession()
  cachedModelPath = modelPath
  cachedModel = model
  cachedSession = session
  return { model, session }
}

function sendResponse(payload) {
  if (typeof process.send === "function") {
    process.send(payload)
  }
}

process.on("message", async (message) => {
  if (typeof message !== "object" || message === null) return
  const { id, kind } = message
  try {
    if (kind === "backends") {
      const mod = await loadTranscribeModule()
      const list = await mod.getAvailableBackendsAsync()
      const backends = Array.isArray(list)
        ? list.map((item) =>
            typeof item?.name === "string" && item.name.trim() !== ""
              ? item.name
              : String(item?.kind ?? "cpu"),
          )
        : []
      sendResponse({ id, ok: true, result: { backends } })
      return
    }

    if (kind === "unload") {
      disposeLoadedModel()
      sendResponse({ id, ok: true, result: { unloaded: true } })
      return
    }

    if (kind === "transcribe") {
      const wav = Buffer.from(message.wavBase64, "base64")
      const decoded = decodeWavPcm16Mono(wav)
      const pcm = resampleTo16kHz(decoded.pcm, decoded.sampleRate)
      const { model, session } = await ensureSession(message.modelPath)

      const opts = { pnc: "on", itn: "on" }
      if (
        typeof message.language === "string" &&
        message.language !== "" &&
        message.language !== "auto"
      ) {
        opts.language = message.language
      }
      if (
        Array.isArray(message.vocabulary) &&
        message.vocabulary.length > 0 &&
        model.supports("vocabulary")
      ) {
        opts.vocabulary = message.vocabulary
      }
      if (typeof message.prompt === "string" && message.prompt.trim() !== "") {
        if (model.supports("context_prompt")) {
          opts.prompt = message.prompt
        } else if (model.supports("initial_prompt")) {
          if (model.accepts("whisper")) {
            opts.family = { kind: "whisper", initialPrompt: message.prompt }
          } else {
            opts.prompt = message.prompt
          }
        }
      }

      const result = await session.run(pcm, opts)
      sendResponse({
        id,
        ok: true,
        result: {
          text: typeof result?.text === "string" ? result.text.trim() : "",
          rawText: typeof result?.rawText === "string" ? result.rawText : "",
          language: typeof result?.language === "string" ? result.language : "",
          durationMs: decoded.durationMs,
        },
      })
      return
    }

    sendResponse({
      id,
      ok: false,
      error: `Unknown worker command: ${String(kind)}`,
    })
  } catch (error) {
    sendResponse({
      id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    })
  }
})

process.on("disconnect", () => {
  disposeLoadedModel()
  process.exit(0)
})
