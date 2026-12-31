import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { createServer, type IncomingMessage, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import type { ProviderConfigurationResponse } from "../../src/protocol/providers.ts"
import {
  ModelStopReason,
  type ModelStreamEvent,
  type ModelTarget,
  type StreamFn,
} from "../../src/runtime/models/model.ts"
import { cleanupTranscript } from "../../src/server/speech/cleanup.ts"
import {
  applyDictionaryAliases,
  collectProjectKeyterms,
  parsePersonalDictionary,
} from "../../src/server/speech/keyterms.ts"
import type { LocalSpeechModelEntry } from "../../src/server/speech/local-catalog.ts"
import { createLocalModelStore } from "../../src/server/speech/local-store.ts"
import {
  decodeWavPcm16Mono,
  resamplePcmTo16kHz,
} from "../../src/server/speech/local-worker.ts"
import {
  detectExternalApps,
  extractProviderTargets,
  transcribeWithCodex,
  transcribeWithGeminiAudio,
  transcribeWithOpenAiCompatible,
} from "../../src/server/speech/provider-transcribe.ts"
import { createSpeechService } from "../../src/server/speech/service.ts"

const tempDirs: string[] = []
const servers: Server[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function startLoopbackServer(
  handler: (
    req: IncomingMessage,
    body: Buffer,
  ) => Readonly<{
    status?: number
    headers?: Readonly<Record<string, string>>
    body: string | Buffer
  }>,
): Promise<Readonly<{ port: number; baseUrl: string }>> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on("data", (chunk: Buffer) => chunks.push(chunk))
    req.on("end", () => {
      const result = handler(req, Buffer.concat(chunks))
      res.writeHead(result.status ?? 200, {
        "Content-Type": "application/json",
        ...result.headers,
      })
      res.end(result.body)
    })
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address() as AddressInfo
  return { port: address.port, baseUrl: `http://127.0.0.1:${address.port}` }
}

function buildPcm16MonoWav(
  samples: readonly number[],
  sampleRate = 16_000,
): Buffer {
  const dataBytes = samples.length * 2
  const buf = Buffer.alloc(44 + dataBytes)
  buf.write("RIFF", 0, "ascii")
  buf.writeUInt32LE(36 + dataBytes, 4)
  buf.write("WAVE", 8, "ascii")
  buf.write("fmt ", 12, "ascii")
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(sampleRate, 24)
  buf.writeUInt32LE(sampleRate * 2, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write("data", 36, "ascii")
  buf.writeUInt32LE(dataBytes, 40)
  for (let i = 0; i < samples.length; i += 1) {
    buf.writeInt16LE(samples[i] ?? 0, 44 + i * 2)
  }
  return buf
}

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop()
    if (server !== undefined) {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

describe("keyterms and personal dictionary", () => {
  it("collects personal dictionary, extra context, repo basename, git HEAD branch words, and built-in terms deduplicated", async () => {
    const root = await makeTempDir("yakitori-speech-repo-")
    const repoDir = join(root, "super-yakitori-app")
    await mkdir(join(repoDir, ".git"), { recursive: true })
    await writeFile(
      join(repoDir, ".git", "HEAD"),
      "ref: refs/heads/feat/voice-dictation-pipeline\n",
      "utf8",
    )

    const dictionary = [
      "# comment line",
      "Yagitory => Yakitori",
      "transcribe-cpp, ProseMirror",
      "以安装软件 -> 已安装软件",
    ].join("\n")

    const parsed = parsePersonalDictionary(dictionary)
    expect(parsed.aliases).toEqual([
      { from: "Yagitory", to: "Yakitori" },
      { from: "以安装软件", to: "已安装软件" },
    ])

    const terms = await collectProjectKeyterms(repoDir, dictionary, [
      "speech-methods.ts",
      "yakitori",
    ])
    expect(terms[0]).toBe("Yakitori")
    expect(terms).toContain("transcribe-cpp")
    expect(terms).toContain("已安装软件")
    expect(terms).toContain("speech-methods.ts")
    expect(terms).toContain("super-yakitori-app")
    expect(terms).toContain("voice")
    expect(terms).toContain("dictation")
    expect(terms).toContain("pipeline")
    expect(terms).toContain("WebSocket")
    // Case-insensitive deduplication preserves the highest-priority spelling.
    expect(terms.filter((t) => t.toLowerCase() === "yakitori")).toHaveLength(1)
    expect(terms.length).toBeLessThanOrEqual(80)
  })

  it("applies dictionary aliases with ASCII word boundaries and cleans CJK punctuation spacing", () => {
    const dictionary = [
      "Yagitory => Yakitori",
      "以安装软件 => 已安装软件",
      "react native => React Native",
    ].join("\n")

    const output = applyDictionaryAliases(
      "请帮我检查 Yagitory 里的 以安装软件 列表 ，不要改 myYagitoryApp 。顺便看看 react native ！",
      dictionary,
    )
    expect(output).toBe(
      "请帮我检查 Yakitori 里的 已安装软件 列表，不要改 myYagitoryApp。顺便看看 React Native！",
    )
  })
})

describe("WAV PCM16 decoding and resampling", () => {
  it("decodes valid 16kHz PCM16 mono WAV to normalized Float32Array and exact durationMs", () => {
    // 1600 samples at 16kHz = exactly 100ms
    const samples = Array.from({ length: 1600 }, (_, i) =>
      i === 0 ? 0 : i === 1 ? 16384 : i === 2 ? -32768 : 0,
    )
    const wav = buildPcm16MonoWav(samples, 16_000)
    const decoded = decodeWavPcm16Mono(wav)

    expect(decoded.sampleRate).toBe(16_000)
    expect(decoded.durationMs).toBe(100)
    expect(decoded.pcm.length).toBe(1600)
    expect(decoded.pcm[0]).toBeCloseTo(0, 5)
    expect(decoded.pcm[1]).toBeCloseTo(0.5, 5)
    expect(decoded.pcm[2]).toBeCloseTo(-1, 5)
  })

  it("resamples 48kHz PCM to 16kHz cleanly", () => {
    const pcm48 = new Float32Array([0.3, 0.3, 0.3, -0.6, -0.6, -0.6])
    const pcm16 = resamplePcmTo16kHz(pcm48, 48_000)
    expect(pcm16.length).toBe(2)
    expect(pcm16[0]).toBeCloseTo(0.3, 5)
    expect(pcm16[1]).toBeCloseTo(-0.6, 5)
  })

  it("rejects malformed or non-PCM16 WAV payloads", () => {
    expect(() => decodeWavPcm16Mono(Buffer.from("not-a-wav"))).toThrow(
      /Invalid WAV/,
    )
    const stereo = buildPcm16MonoWav([0, 0, 0, 0], 16_000)
    stereo.writeUInt16LE(2, 22)
    expect(() => decodeWavPcm16Mono(stereo)).toThrow(/mono/)
  })
})

describe("local model store", () => {
  it("probes mirrors, tracks progress, verifies SHA-256, rejects corrupt downloads, supports cancel and delete", async () => {
    const modelsDir = await makeTempDir("yakitori-speech-models-")
    const payload = Buffer.from("fake-gguf-model-weights-0123456789abcdef")
    const sha256 = createHash("sha256").update(payload).digest("hex")

    const testModel: LocalSpeechModelEntry = {
      id: "test-model",
      name: "Test Model",
      description: "Test GGUF",
      repo: "example/test-gguf",
      revision: "abc123",
      filename: "test-model.gguf",
      sizeBytes: payload.byteLength,
      sha256,
      license: "mit",
    }

    const headCalls: string[] = []
    let serveCorrupt = false
    let holdCancelGate: (() => void) | undefined
    let onGetStarted: (() => void) | undefined

    const fetchFn: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString()
      const method = init?.method ?? "GET"
      if (method === "HEAD") {
        headCalls.push(url)
        if (url.includes("huggingface.co")) {
          return new Response(null, { status: 503 })
        }
        return new Response(null, { status: 200 })
      }

      if (holdCancelGate !== undefined) {
        const signal = init?.signal
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            onGetStarted?.()
            controller.enqueue(new Uint8Array(payload.subarray(0, 8)))
            signal?.addEventListener("abort", () => {
              controller.error(new DOMException("Aborted", "AbortError"))
            })
          },
        })
        return new Response(stream, {
          status: 200,
          headers: { "content-length": String(payload.byteLength) },
        })
      }

      const bodyBytes = serveCorrupt
        ? Buffer.from("corrupt-bytes-of-exact-same-length-12345")
        : payload
      const mid = Math.floor(bodyBytes.byteLength / 2)
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(bodyBytes.subarray(0, mid)))
          controller.enqueue(new Uint8Array(bodyBytes.subarray(mid)))
          controller.close()
        },
      })
      return new Response(stream, {
        status: 200,
        headers: { "content-length": String(bodyBytes.byteLength) },
      })
    }

    const store = createLocalModelStore({
      modelsDir,
      catalog: [testModel],
      fetchFn,
      externalCacheDirs: [],
    })

    // 1. Corrupt hash is rejected and .part is cleaned up.
    serveCorrupt = true
    await expect(store.download("test-model", "hf-mirror")).rejects.toThrow(
      /SHA-256/,
    )
    expect(await store.resolveInstalledPath("test-model")).toBeUndefined()
    const failedList = await store.list()
    expect(failedList[0]?.download.status).toBe("error")

    // 2. Auto mirror probe picks hf-mirror (since huggingface returned 503), downloads & verifies.
    serveCorrupt = false
    await store.download("test-model", "auto")
    expect(headCalls.length).toBeGreaterThanOrEqual(2)
    const installedPath = await store.resolveInstalledPath("test-model")
    expect(installedPath).toBe(join(modelsDir, "test-model.gguf"))
    expect(await readFile(installedPath as string)).toEqual(payload)

    const installedList = await store.list("test-model")
    expect(installedList[0]?.installed).toBe(true)
    expect(installedList[0]?.loaded).toBe(true)
    expect(installedList[0]?.download.status).toBe("installed")
    expect(installedList[0]?.download.mirror).toBe("hf-mirror")

    // 3. Delete removes the file and resets state.
    await store.delete("test-model")
    expect(await store.resolveInstalledPath("test-model")).toBeUndefined()

    // 4. Cancel aborts an in-flight download and removes the .part file.
    const started = new Promise<void>((resolve) => {
      onGetStarted = resolve
    })
    holdCancelGate = () => {}
    const pendingDownload = store.download("test-model", "hf-mirror")
    await started
    const inFlightList = await store.list()
    expect(inFlightList[0]?.download.status).toBe("downloading")
    await store.cancel("test-model")
    await pendingDownload
    await expect(
      stat(join(modelsDir, "test-model.gguf.part")),
    ).rejects.toThrow()
    const afterCancel = await store.list()
    expect(afterCancel[0]?.download.status).toBe("idle")
  })
})

describe("provider transcription and external app discovery", () => {
  it("transcribes via Codex, OpenAI-compatible, Gemini audio, and Hex local API over real loopback HTTP", async () => {
    const wav = buildPcm16MonoWav([0, 1000, -1000, 0], 16_000)
    const wavBase64 = wav.toString("base64")

    const recorded: {
      path: string
      headers: IncomingMessage["headers"]
      body: string
    }[] = []

    const server = await startLoopbackServer((req, body) => {
      const url = req.url ?? "/"
      recorded.push({
        path: url,
        headers: req.headers,
        body: body.toString("utf8"),
      })
      if (url === "/backend-api/transcribe") {
        return { body: JSON.stringify({ text: "hello from codex" }) }
      }
      if (url === "/v1/audio/transcriptions") {
        return { body: JSON.stringify({ text: "hello from openai" }) }
      }
      if (url === "/v1beta/models/gemini-2.5-flash:generateContent") {
        return {
          body: JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [{ text: "hello from gemini" }],
                },
              },
            ],
          }),
        }
      }
      if (url === "/transcribe") {
        if (req.headers.authorization !== "Bearer hex-secret-token") {
          return {
            status: 401,
            body: JSON.stringify({ error: "unauthorized" }),
          }
        }
        return { body: JSON.stringify({ text: "hello from hex" }) }
      }
      return { status: 404, body: JSON.stringify({ error: "not found" }) }
    })

    // 1. Codex
    const codexText = await transcribeWithCodex({
      wavBuffer: wav,
      endpoint: `${server.baseUrl}/backend-api/transcribe`,
      resolveAuth: async () => ({
        accessToken: "codex-token-123",
        accountId: "acct-456",
      }),
    })
    expect(codexText).toBe("hello from codex")
    expect(recorded[0]?.headers.authorization).toBe("Bearer codex-token-123")
    expect(recorded[0]?.headers["chatgpt-account-id"]).toBe("acct-456")
    expect(recorded[0]?.body).toContain('name="file"; filename="audio.wav"')

    // 2. OpenAI-compatible with keyterms prompt
    const openaiText = await transcribeWithOpenAiCompatible({
      url: `${server.baseUrl}/v1`,
      urlMode: "provider_base",
      wavBuffer: wav,
      model: "gpt-4o-mini-transcribe",
      apiKey: "sk-test-key",
      locale: "zh-CN",
      keyterms: ["Yakitori", "ProseMirror"],
    })
    expect(openaiText).toBe("hello from openai")
    expect(recorded[1]?.path).toBe("/v1/audio/transcriptions")
    expect(recorded[1]?.headers.authorization).toBe("Bearer sk-test-key")
    expect(recorded[1]?.body).toContain("gpt-4o-mini-transcribe")
    expect(recorded[1]?.body).toContain('name="language"\r\n\r\nzh')
    expect(recorded[1]?.body).toContain("Yakitori, ProseMirror")

    // 3. Gemini native inline audio
    const geminiText = await transcribeWithGeminiAudio({
      baseURL: `${server.baseUrl}/v1beta`,
      modelId: "gemini-2.5-flash",
      apiKey: "gemini-key-789",
      wavBase64,
      locale: "system",
      keyterms: ["Yakitori"],
    })
    expect(geminiText).toBe("hello from gemini")
    expect(recorded[2]?.headers["x-goog-api-key"]).toBe("gemini-key-789")
    const geminiPayload = JSON.parse(recorded[2]?.body ?? "{}") as {
      contents?: {
        parts?: { inlineData?: { data?: string }; text?: string }[]
      }[]
    }
    expect(geminiPayload.contents?.[0]?.parts?.[0]?.inlineData?.data).toBe(
      wavBase64,
    )
    expect(geminiPayload.contents?.[0]?.parts?.[1]?.text).toContain("Yakitori")

    // 4. Hex discovery & Bearer auth without exposing token in discovery response
    const hexDir = await makeTempDir("yakitori-hex-")
    await writeFile(
      join(hexDir, "local-api.json"),
      JSON.stringify({ port: server.port, token: "hex-secret-token" }),
      "utf8",
    )
    const apps = await detectExternalApps({ hexAppSupportDir: hexDir })
    expect(apps).toEqual([
      {
        id: "hex",
        name: "Hex",
        endpoint: `http://127.0.0.1:${server.port}/transcribe`,
        running: true,
      },
    ])
    expect(JSON.stringify(apps)).not.toContain("hex-secret-token")

    const hexText = await transcribeWithOpenAiCompatible({
      url: `http://127.0.0.1:${server.port}/transcribe`,
      urlMode: "custom_endpoint",
      wavBuffer: wav,
      locale: "system",
      hexAppSupportDir: hexDir,
    })
    expect(hexText).toBe("hello from hex")
    expect(recorded[3]?.headers.authorization).toBe("Bearer hex-secret-token")
  })

  it("discovers Codex, OpenAI, DashScope/Qwen, and Gemini speech targets from provider config", () => {
    const config: ProviderConfigurationResponse = {
      presets: [
        {
          id: "qwen",
          name: "Qwen",
          baseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1",
          wireApi: "openai_chat_completions",
          flavor: "qwen",
          models: [],
          documentationURL: "https://example.com",
        },
      ],
      subscriptions: [{ id: "codex", name: "Codex", available: true }],
      providers: [
        {
          id: "openai-main",
          credential: "stored",
          configuration: {
            name: "OpenAI",
            wireApi: "openai_responses",
            baseURL: "https://api.openai.com/v1",
            models: [{ id: "gpt-4o" }],
          },
        },
        {
          id: "qwen-main",
          credential: "stored",
          configuration: {
            name: "DashScope",
            wireApi: "openai_chat_completions",
            baseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1",
            preset: "qwen",
            models: [],
          },
        },
        {
          id: "gemini-main",
          credential: "stored",
          configuration: {
            name: "Gemini",
            wireApi: "gemini_generate_content",
            baseURL: "https://generativelanguage.googleapis.com/v1beta",
            models: [{ id: "gemini-2.5-pro" }, { id: "gemini-2.5-flash" }],
          },
        },
      ],
    }

    const targets = extractProviderTargets(config)
    expect(targets.map((t) => `${t.id}:${t.kind}`)).toEqual([
      "codex/codex-transcribe:codex",
      "openai-main/gpt-4o-mini-transcribe:openai_compatible",
      "openai-main/gpt-4o-transcribe:openai_compatible",
      "qwen-main/qwen3-asr-flash:openai_compatible",
      "gemini-main/gemini-2.5-flash:gemini_audio",
    ])
  })
})

describe("transcript cleanup", () => {
  const target: ModelTarget = {
    provider: "openai",
    model: "gpt-4o-mini",
    instructionProfileId: "gpt-4o-mini",
  }

  it("applies deterministic aliases without LLM when cleanup is disabled", async () => {
    const result = await cleanupTranscript({
      text: "请帮我打开 Yagitory ，看看日志",
      dictionary: "Yagitory => Yakitori",
      cleanup: false,
    })
    expect(result).toEqual({
      text: "请帮我打开 Yakitori，看看日志",
      cleaned: true,
    })

    const unchanged = await cleanupTranscript({
      text: "打开 Yakitori",
      cleanup: false,
    })
    expect(unchanged).toEqual({ text: "打开 Yakitori", cleaned: false })
  })

  it("cleans transcript via LLM JSON response when enabled", async () => {
    const stream: StreamFn =
      async function* (): AsyncIterable<ModelStreamEvent> {
        yield {
          type: "response",
          response: {
            stopReason: ModelStopReason.EndTurn,
            content: [{ type: "text", text: '{"text":"用 Vue 写这个组件"}' }],
          },
        }
      }

    const result = await cleanupTranscript({
      text: "呃，那个，用 React，不对，用 Vue 写这个组件",
      cleanup: true,
      stream,
      resolveTarget: () => target,
    })
    expect(result).toEqual({
      text: "用 Vue 写这个组件",
      cleaned: true,
    })
  })

  it("fails open to deterministic text on malformed JSON or timeout", async () => {
    const malformedStream: StreamFn =
      async function* (): AsyncIterable<ModelStreamEvent> {
        yield {
          type: "response",
          response: {
            stopReason: ModelStopReason.EndTurn,
            content: [{ type: "text", text: "not json at all" }],
          },
        }
      }

    const malformed = await cleanupTranscript({
      text: "打开 Yagitory",
      dictionary: "Yagitory => Yakitori",
      cleanup: true,
      stream: malformedStream,
      resolveTarget: () => target,
    })
    expect(malformed).toEqual({
      text: "打开 Yakitori",
      cleaned: true,
    })

    const hangingStream: StreamFn = async function* (
      request,
    ): AsyncIterable<ModelStreamEvent> {
      await new Promise<void>((_, reject) => {
        request.signal?.addEventListener("abort", () => {
          reject(new Error("aborted"))
        })
      })
      yield { type: "cancelled" }
    }

    const timedOut = await cleanupTranscript({
      text: "保留原文",
      cleanup: true,
      stream: hangingStream,
      resolveTarget: () => target,
      timeoutMs: 30,
    })
    expect(timedOut).toEqual({
      text: "保留原文",
      cleaned: false,
    })
  })

  it("wires speech service end-to-end for custom endpoint + alias cleanup", async () => {
    const home = await makeTempDir("yakitori-speech-home-")
    const wav = buildPcm16MonoWav(new Array<number>(1600).fill(0), 16_000)
    const server = await startLoopbackServer(() => ({
      body: JSON.stringify({ text: "用 Yagitory 检查 以安装软件" }),
    }))

    const service = createSpeechService({
      yakitoriHome: home,
      localWorker: {
        probeRuntime: async () => ({ available: false, backends: [] }),
        transcribe: async () => ({
          text: "",
          rawText: "",
          language: "",
          durationMs: 0,
        }),
        loadedModelId: () => undefined,
        unload: async () => {},
        close: async () => {},
      },
    })

    try {
      const response = await service.transcribe({
        audioBase64: wav.toString("base64"),
        backend: "custom",
        customEndpoint: `${server.baseUrl}/transcribe`,
        locale: "zh-CN",
        dictionary: "Yagitory => Yakitori\n以安装软件 => 已安装软件",
        cleanup: false,
      })
      expect(response).toEqual({
        text: "用 Yakitori 检查 已安装软件",
        rawText: "用 Yagitory 检查 以安装软件",
        cleaned: true,
        durationMs: 100,
        engine: "custom",
      })
    } finally {
      await service.close()
    }
  })
})
