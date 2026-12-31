import { randomUUID } from "node:crypto"
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import type {
  ApiConfiguredProvider,
  ConfiguredModel,
  ProviderConfigurationResponse,
} from "../../protocol/providers.ts"
import type {
  SpeechCleanupModel,
  SpeechExternalApp,
  SpeechProviderTarget,
} from "../../protocol/rpc-speech.ts"
import type { VoiceDictationLocale } from "../../protocol/voice-dictation.ts"
import {
  type CodexAccessToken,
  createCodexAuthProvider,
} from "../../runtime/providers/codex-credentials.ts"
import type { ProviderService } from "../provider-service.ts"

const DEFAULT_CODEX_TRANSCRIBE_URL =
  "https://chatgpt.com/backend-api/transcribe"
const HTTP_TIMEOUT_MS = 60_000
const MAX_PROMPT_CHARS = 800
const ASR_MODEL_PATTERN = /transcrib|whisper|asr|speech|sensevoice/i
const NON_CLEANUP_MODEL_PATTERN =
  /transcrib|whisper|asr|speech|tts|embedding|image|video|dall-e/i

export type ProviderDiscoverySource = Pick<
  ProviderService,
  "read" | "resolveCredential"
>

export type ExternalAppDiscoveryOptions = Readonly<{
  hexAppSupportDir?: string
}>

type HexLocalApiConfig = Readonly<{
  port: number
  token: string
  endpoint: string
}>

export type MultipartField =
  | Readonly<{
      name: string
      value: string
    }>
  | Readonly<{
      name: string
      filename: string
      contentType: string
      data: Buffer
    }>

export function buildMultipartFormData(
  fields: readonly MultipartField[],
): Readonly<{ body: Buffer; contentType: string }> {
  const boundary = `----YakitoriSpeechBoundary${randomUUID().replace(/-/g, "")}`
  const chunks: Buffer[] = []

  for (const field of fields) {
    if ("data" in field) {
      const header =
        `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="${escapeHeaderValue(field.name)}"; filename="${escapeHeaderValue(field.filename)}"\r\n` +
        `Content-Type: ${field.contentType}\r\n\r\n`
      chunks.push(
        Buffer.from(header, "utf8"),
        field.data,
        Buffer.from("\r\n", "utf8"),
      )
    } else {
      const part =
        `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="${escapeHeaderValue(field.name)}"\r\n\r\n` +
        `${field.value}\r\n`
      chunks.push(Buffer.from(part, "utf8"))
    }
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`, "utf8"))

  return {
    body: Buffer.concat(chunks),
    contentType: `multipart/form-data; boundary=${boundary}`,
  }
}

function escapeHeaderValue(value: string): string {
  return value.replace(/["\r\n]/g, "")
}

function collectProviderModels(
  provider: ApiConfiguredProvider,
): readonly ConfiguredModel[] {
  const seen = new Set<string>()
  const models: ConfiguredModel[] = []
  for (const model of [
    ...provider.configuration.models,
    ...(provider.catalog?.models ?? []),
  ]) {
    const key = model.id.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    models.push(model)
  }
  return models
}

function pickGeminiAudioModel(
  models: readonly ConfiguredModel[],
): ConfiguredModel | undefined {
  const geminiModels = models.filter(
    (model) =>
      /^gemini-/i.test(model.id) && !NON_CLEANUP_MODEL_PATTERN.test(model.id),
  )
  return (
    geminiModels.find((m) => m.id.toLowerCase() === "gemini-2.5-flash") ??
    geminiModels.find((m) =>
      m.id.toLowerCase().startsWith("gemini-2.5-flash"),
    ) ??
    geminiModels.find((m) => m.id.toLowerCase() === "gemini-2.5-flash-lite") ??
    geminiModels.find((m) => /flash/i.test(m.id)) ??
    geminiModels[0]
  )
}

function parseHostname(baseURL: string): string {
  try {
    return new URL(baseURL).hostname.toLowerCase()
  } catch {
    return ""
  }
}

function presetFlavorFor(
  config: ProviderConfigurationResponse,
  presetId: string | undefined,
): string | undefined {
  if (presetId === undefined) return undefined
  return config.presets.find((preset) => preset.id === presetId)?.flavor
}

export function extractProviderTargets(
  config: ProviderConfigurationResponse,
): readonly SpeechProviderTarget[] {
  const targets: SpeechProviderTarget[] = []
  const seenTargetIds = new Set<string>()

  const pushTarget = (target: SpeechProviderTarget) => {
    if (seenTargetIds.has(target.id)) return
    seenTargetIds.add(target.id)
    targets.push(target)
  }

  const codexSubscriptionAvailable = config.subscriptions.some(
    (subscription) => subscription.id === "codex" && subscription.available,
  )
  const codexProviderAvailable = config.providers.some(
    (provider) =>
      provider.configuration.enabled !== false &&
      provider.configuration.authentication === "codex_cli" &&
      provider.credential !== "missing",
  )
  if (codexSubscriptionAvailable || codexProviderAvailable) {
    pushTarget({
      id: "codex/codex-transcribe",
      label: "ChatGPT / Codex Dictation",
      providerId: "codex",
      providerName: "Codex",
      modelId: "codex-transcribe",
      kind: "codex",
    })
  }

  for (const provider of config.providers) {
    if (provider.configuration.enabled === false) continue
    if (provider.credential === "missing") continue

    const { wireApi, baseURL, name, preset } = provider.configuration
    const flavor = presetFlavorFor(config, preset)
    const models = collectProviderModels(provider)

    if (
      wireApi === "gemini_generate_content" ||
      wireApi === "gemini_interactions" ||
      flavor === "gemini"
    ) {
      const best = pickGeminiAudioModel(models)
      if (best !== undefined) {
        pushTarget({
          id: `${provider.id}/${best.id}`,
          label: `${name} · ${best.displayName ?? best.id}`,
          providerId: provider.id,
          providerName: name,
          modelId: best.id,
          kind: "gemini_audio",
        })
      }
      continue
    }

    if (
      wireApi === "openai_responses" ||
      wireApi === "openai_chat_completions"
    ) {
      const hostname = parseHostname(baseURL)
      if (hostname === "api.openai.com") {
        pushTarget({
          id: `${provider.id}/gpt-4o-mini-transcribe`,
          label: `${name} · gpt-4o-mini-transcribe`,
          providerId: provider.id,
          providerName: name,
          modelId: "gpt-4o-mini-transcribe",
          kind: "openai_compatible",
        })
        pushTarget({
          id: `${provider.id}/gpt-4o-transcribe`,
          label: `${name} · gpt-4o-transcribe`,
          providerId: provider.id,
          providerName: name,
          modelId: "gpt-4o-transcribe",
          kind: "openai_compatible",
        })
      }

      if (
        hostname === "dashscope.aliyuncs.com" ||
        hostname === "dashscope-intl.aliyuncs.com" ||
        preset?.includes("qwen") ||
        flavor === "qwen"
      ) {
        pushTarget({
          id: `${provider.id}/qwen3-asr-flash`,
          label: `${name} · qwen3-asr-flash`,
          providerId: provider.id,
          providerName: name,
          modelId: "qwen3-asr-flash",
          kind: "openai_compatible",
        })
      }

      for (const model of models) {
        if (!ASR_MODEL_PATTERN.test(model.id)) continue
        pushTarget({
          id: `${provider.id}/${model.id}`,
          label: `${name} · ${model.displayName ?? model.id}`,
          providerId: provider.id,
          providerName: name,
          modelId: model.id,
          kind: "openai_compatible",
        })
      }
    }
  }

  return targets
}

export async function listProviderTargets(
  providerService: ProviderDiscoverySource | undefined,
): Promise<readonly SpeechProviderTarget[]> {
  if (providerService === undefined) return []
  const config = await providerService.read()
  return extractProviderTargets(config)
}

export function extractCleanupModels(
  config: ProviderConfigurationResponse,
): readonly SpeechCleanupModel[] {
  const models: SpeechCleanupModel[] = []
  const seen = new Set<string>()
  for (const provider of config.providers) {
    if (provider.configuration.enabled === false) continue
    if (provider.credential === "missing") continue
    const candidates = collectProviderModels(provider)
    for (const model of candidates) {
      if (model.kind !== undefined && model.kind !== "chat") continue
      if (NON_CLEANUP_MODEL_PATTERN.test(model.id)) continue
      const id = `${provider.id}/${model.id}`
      if (seen.has(id)) continue
      seen.add(id)
      models.push({
        id,
        label: `${provider.configuration.name} · ${model.displayName ?? model.id}`,
        providerId: provider.id,
        modelId: model.id,
      })
    }
  }
  return models
}

export async function listCleanupModels(
  providerService: ProviderDiscoverySource | undefined,
): Promise<readonly SpeechCleanupModel[]> {
  if (providerService === undefined) return []
  const config = await providerService.read()
  return extractCleanupModels(config)
}

function resolveHexAppSupportDir(
  options?: ExternalAppDiscoveryOptions,
): string | undefined {
  if (options?.hexAppSupportDir !== undefined) {
    return options.hexAppSupportDir
  }
  if (process.env.HEX_APPLICATION_SUPPORT_DIR?.trim()) {
    return process.env.HEX_APPLICATION_SUPPORT_DIR.trim()
  }
  if (process.platform === "darwin") {
    return join(
      homedir(),
      "Library",
      "Application Support",
      "com.kitlangton.Hex",
    )
  }
  return undefined
}

async function readHexLocalApi(
  options?: ExternalAppDiscoveryOptions,
): Promise<HexLocalApiConfig | undefined> {
  const dir = resolveHexAppSupportDir(options)
  if (dir === undefined) return undefined
  let raw: string
  try {
    raw = await readFile(join(dir, "local-api.json"), "utf8")
  } catch {
    return undefined
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return undefined
  }
  const record = parsed as Record<string, unknown>
  const port = record.port
  const token = record.token
  if (
    typeof port !== "number" ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    typeof token !== "string" ||
    token.trim() === ""
  ) {
    return undefined
  }
  return {
    port,
    token: token.trim(),
    endpoint: `http://127.0.0.1:${port}/transcribe`,
  }
}

export async function detectExternalApps(
  options?: ExternalAppDiscoveryOptions,
): Promise<readonly SpeechExternalApp[]> {
  const hex = await readHexLocalApi(options)
  if (hex === undefined) return []
  return [
    {
      id: "hex",
      name: "Hex",
      endpoint: hex.endpoint,
      running: true,
    },
  ]
}

function localeToIsoLanguage(locale: VoiceDictationLocale): string | undefined {
  if (locale === "zh-CN") return "zh"
  if (locale === "en-US") return "en"
  return undefined
}

function formatKeytermsPrompt(
  keyterms: readonly string[] | undefined,
): string | undefined {
  if (keyterms === undefined || keyterms.length === 0) return undefined
  const parts: string[] = []
  let length = 0
  for (const term of keyterms) {
    const trimmed = term.trim()
    if (trimmed === "") continue
    const addition = parts.length === 0 ? trimmed.length : trimmed.length + 2
    if (length + addition > MAX_PROMPT_CHARS) break
    parts.push(trimmed)
    length += addition
  }
  return parts.length === 0 ? undefined : parts.join(", ")
}

async function extractTranscriptFromHttpResponse(
  response: Response,
  label: string,
): Promise<string> {
  if (!response.ok) {
    throw new Error(`${label} transcription failed (HTTP ${response.status}).`)
  }
  const contentType = response.headers.get("content-type")?.toLowerCase() ?? ""
  const bodyText = await response.text()
  if (contentType.includes("text/plain") && !bodyText.trim().startsWith("{")) {
    return bodyText.trim()
  }
  try {
    const parsed: unknown = JSON.parse(bodyText)
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "text" in parsed &&
      typeof (parsed as { text: unknown }).text === "string"
    ) {
      return (parsed as { text: string }).text.trim()
    }
  } catch {
    if (contentType.includes("text/plain")) return bodyText.trim()
  }
  throw new Error(`${label} returned an unexpected transcription response.`)
}

export type CodexTranscribeInput = Readonly<{
  wavBuffer: Buffer
  mimeType?: string
  fetchFn?: typeof fetch
  endpoint?: string
  resolveAuth?: () => Promise<CodexAccessToken>
}>

export async function transcribeWithCodex(
  input: CodexTranscribeInput,
): Promise<string> {
  const fetchFn = input.fetchFn ?? fetch
  const endpoint = input.endpoint ?? DEFAULT_CODEX_TRANSCRIBE_URL
  const auth = input.resolveAuth
    ? await input.resolveAuth()
    : await createCodexAuthProvider({ fetchFn }).resolve()

  const multipart = buildMultipartFormData([
    {
      name: "file",
      filename: "audio.wav",
      contentType: input.mimeType ?? "audio/wav",
      data: input.wavBuffer,
    },
  ])

  const headers: Record<string, string> = {
    Authorization: `Bearer ${auth.accessToken}`,
    "Content-Type": multipart.contentType,
  }
  if (auth.accountId !== undefined && auth.accountId !== "") {
    headers["chatgpt-account-id"] = auth.accountId
  }

  const response = await fetchFn(endpoint, {
    method: "POST",
    headers,
    body: new Uint8Array(multipart.body),
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  })
  return extractTranscriptFromHttpResponse(response, "Codex")
}

function normalizeOpenAiTranscriptionUrl(
  rawUrl: string,
  mode: "provider_base" | "custom_endpoint",
): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, "")
  if (trimmed === "") {
    throw new Error("Transcription endpoint URL is required.")
  }
  if (trimmed.endsWith("/audio/transcriptions")) {
    return trimmed
  }
  if (mode === "provider_base") {
    return `${trimmed}/audio/transcriptions`
  }
  try {
    const parsed = new URL(trimmed)
    const pathname = parsed.pathname.replace(/\/+$/, "")
    if (pathname === "" || pathname === "/v1") {
      parsed.pathname = `${pathname}/audio/transcriptions`
      return parsed.toString()
    }
    return trimmed
  } catch {
    throw new Error("Invalid custom transcription endpoint URL.")
  }
}

export type OpenAiCompatibleTranscribeInput = Readonly<{
  url: string
  urlMode: "provider_base" | "custom_endpoint"
  wavBuffer: Buffer
  mimeType?: string
  model?: string
  apiKey?: string
  locale: VoiceDictationLocale
  keyterms?: readonly string[]
  fetchFn?: typeof fetch
  hexAppSupportDir?: string
}>

export async function transcribeWithOpenAiCompatible(
  input: OpenAiCompatibleTranscribeInput,
): Promise<string> {
  const fetchFn = input.fetchFn ?? fetch
  const endpoint = normalizeOpenAiTranscriptionUrl(input.url, input.urlMode)
  const fields: MultipartField[] = [
    {
      name: "file",
      filename: "audio.wav",
      contentType: input.mimeType ?? "audio/wav",
      data: input.wavBuffer,
    },
  ]

  if (input.model !== undefined && input.model.trim() !== "") {
    fields.push({ name: "model", value: input.model.trim() })
  }
  const language = localeToIsoLanguage(input.locale)
  if (language !== undefined) {
    fields.push({ name: "language", value: language })
  }
  const prompt = formatKeytermsPrompt(input.keyterms)
  if (prompt !== undefined) {
    fields.push({ name: "prompt", value: prompt })
  }

  const multipart = buildMultipartFormData(fields)
  const headers: Record<string, string> = {
    "Content-Type": multipart.contentType,
  }

  let bearerToken =
    input.apiKey !== undefined && input.apiKey !== "local-no-key"
      ? input.apiKey
      : undefined
  if (bearerToken === undefined && input.urlMode === "custom_endpoint") {
    const hex = await readHexLocalApi(
      input.hexAppSupportDir === undefined
        ? undefined
        : { hexAppSupportDir: input.hexAppSupportDir },
    )
    if (
      hex !== undefined &&
      hex.endpoint.replace(/\/+$/, "") === endpoint.replace(/\/+$/, "")
    ) {
      bearerToken = hex.token
    }
  }
  if (bearerToken !== undefined) {
    headers.Authorization = `Bearer ${bearerToken}`
  }

  const response = await fetchFn(endpoint, {
    method: "POST",
    headers,
    body: new Uint8Array(multipart.body),
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  })
  return extractTranscriptFromHttpResponse(response, "OpenAI-compatible")
}

export type GeminiAudioTranscribeInput = Readonly<{
  baseURL: string
  modelId: string
  apiKey?: string
  wavBase64: string
  mimeType?: string
  locale: VoiceDictationLocale
  keyterms?: readonly string[]
  fetchFn?: typeof fetch
}>

function buildGeminiTranscriptionUrl(baseURL: string, modelId: string): string {
  const trimmed = baseURL.trim().replace(/\/+$/, "")
  const encodedModel = encodeURIComponent(modelId)
  if (trimmed.endsWith("/models")) {
    return `${trimmed}/${encodedModel}:generateContent`
  }
  return `${trimmed}/models/${encodedModel}:generateContent`
}

function buildGeminiPrompt(
  locale: VoiceDictationLocale,
  keyterms: readonly string[] | undefined,
): string {
  const parts: string[] = [
    "Transcribe the audio faithfully.",
    "Preserve Chinese, English, and mixed code-switching accurately.",
    "Output only the transcript text without commentary, quotes, or markdown.",
  ]
  if (locale === "zh-CN") {
    parts.push("Primary spoken language hint: Simplified Chinese (zh-CN).")
  } else if (locale === "en-US") {
    parts.push("Primary spoken language hint: English (en-US).")
  }
  const keytermHint = formatKeytermsPrompt(keyterms)
  if (keytermHint !== undefined) {
    parts.push(`Preferred technical spellings and terms: ${keytermHint}`)
  }
  return parts.join("\n")
}

export async function transcribeWithGeminiAudio(
  input: GeminiAudioTranscribeInput,
): Promise<string> {
  const fetchFn = input.fetchFn ?? fetch
  const url = buildGeminiTranscriptionUrl(input.baseURL, input.modelId)
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  }
  if (input.apiKey !== undefined && input.apiKey !== "local-no-key") {
    headers["x-goog-api-key"] = input.apiKey
  }

  const response = await fetchFn(url, {
    method: "POST",
    headers,
    body: JSON.stringify({
      contents: [
        {
          role: "user",
          parts: [
            {
              inlineData: {
                mimeType: input.mimeType ?? "audio/wav",
                data: input.wavBase64,
              },
            },
            {
              text: buildGeminiPrompt(input.locale, input.keyterms),
            },
          ],
        },
      ],
      generationConfig: {
        temperature: 0,
      },
    }),
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  })

  if (!response.ok) {
    throw new Error(`Gemini transcription failed (HTTP ${response.status}).`)
  }
  const body: unknown = await response.json()
  if (typeof body !== "object" || body === null) {
    throw new Error("Gemini returned an invalid transcription response.")
  }
  const candidates = (body as { candidates?: unknown }).candidates
  if (!Array.isArray(candidates) || candidates.length === 0) {
    return ""
  }
  const first = candidates[0] as {
    content?: { parts?: readonly { text?: unknown; thought?: unknown }[] }
  }
  const parts = first?.content?.parts ?? []
  return parts
    .filter((part) => part.thought !== true && typeof part.text === "string")
    .map((part) => part.text as string)
    .join("")
    .trim()
}
