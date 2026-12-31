import { join } from "node:path"
import type {
  SpeechCancelDownloadParams,
  SpeechCleanupParams,
  SpeechCleanupResponse,
  SpeechDeleteModelParams,
  SpeechDownloadModelParams,
  SpeechKeytermsParams,
  SpeechKeytermsResponse,
  SpeechStatusResponse,
  SpeechTranscribeParams,
  SpeechTranscribeResponse,
} from "../../protocol/rpc-speech.ts"
import type { VoiceDictationLocale } from "../../protocol/voice-dictation.ts"
import type { ModelTarget, StreamFn } from "../../runtime/models/model.ts"
import type { CodexAccessToken } from "../../runtime/providers/codex-credentials.ts"
import { cleanupTranscript } from "./cleanup.ts"
import { collectProjectKeyterms } from "./keyterms.ts"
import {
  DEFAULT_LOCAL_SPEECH_MODEL_ID,
  findLocalSpeechModel,
} from "./local-catalog.ts"
import { createLocalModelStore, type LocalModelStore } from "./local-store.ts"
import {
  createLocalSpeechWorker,
  decodeWavPcm16Mono,
  type LocalSpeechWorker,
} from "./local-worker.ts"
import {
  detectExternalApps,
  extractCleanupModels,
  extractProviderTargets,
  type ProviderDiscoverySource,
  transcribeWithCodex,
  transcribeWithGeminiAudio,
  transcribeWithOpenAiCompatible,
} from "./provider-transcribe.ts"

export type SpeechServiceErrorCode = "invalid_params" | "unavailable" | "failed"

export class SpeechServiceError extends Error {
  readonly code: SpeechServiceErrorCode

  constructor(message: string, code: SpeechServiceErrorCode = "failed") {
    super(message)
    this.name = "SpeechServiceError"
    this.code = code
  }
}

export type SpeechService = Readonly<{
  status(): Promise<SpeechStatusResponse>
  downloadModel(
    params: SpeechDownloadModelParams,
  ): Promise<SpeechStatusResponse>
  cancelDownload(
    params: SpeechCancelDownloadParams,
  ): Promise<SpeechStatusResponse>
  deleteModel(params: SpeechDeleteModelParams): Promise<SpeechStatusResponse>
  unloadModel(): Promise<SpeechStatusResponse>
  transcribe(params: SpeechTranscribeParams): Promise<SpeechTranscribeResponse>
  cleanup(params: SpeechCleanupParams): Promise<SpeechCleanupResponse>
  keyterms(params: SpeechKeytermsParams): Promise<SpeechKeytermsResponse>
  close(): Promise<void>
}>

export type SpeechServiceOptions = Readonly<{
  yakitoriHome: string
  modelsDir?: string
  providerService?: ProviderDiscoverySource
  stream?: StreamFn
  resolveCleanupTarget?: (
    cleanupModel?: string,
  ) => Promise<ModelTarget | undefined> | ModelTarget | undefined
  fetchFn?: typeof fetch
  localStore?: LocalModelStore
  localWorker?: LocalSpeechWorker
  hexAppSupportDir?: string
  codexTranscribeUrl?: string
  resolveCodexAuth?: () => Promise<CodexAccessToken>
  cleanupTimeoutMs?: number
}>

function mapLocaleToLocalLanguage(locale: VoiceDictationLocale): string {
  if (locale === "zh-CN") return "zh"
  if (locale === "en-US") return "en"
  return "auto"
}

function estimateWavDurationMs(wavBuffer: Buffer): number {
  try {
    return decodeWavPcm16Mono(wavBuffer).durationMs
  } catch {
    return 0
  }
}

export function createSpeechService(
  options: SpeechServiceOptions,
): SpeechService {
  const modelsDir =
    options.modelsDir ?? join(options.yakitoriHome, "models", "speech")
  const localStore =
    options.localStore ??
    createLocalModelStore({
      modelsDir,
      ...(options.fetchFn === undefined ? {} : { fetchFn: options.fetchFn }),
    })
  const localWorker = options.localWorker ?? createLocalSpeechWorker()

  const defaultResolveCleanupTarget = async (
    cleanupModel?: string,
  ): Promise<ModelTarget | undefined> => {
    if (options.resolveCleanupTarget !== undefined) {
      return options.resolveCleanupTarget(cleanupModel)
    }
    if (options.providerService === undefined) return undefined
    const config = await options.providerService.read()
    const models = extractCleanupModels(config)
    const selected =
      cleanupModel !== undefined && cleanupModel.trim() !== ""
        ? models.find((model) => model.id === cleanupModel.trim())
        : models[0]
    if (selected === undefined) return undefined
    return {
      provider: selected.providerId,
      model: selected.modelId,
      instructionProfileId: selected.modelId,
    }
  }

  const status = async (): Promise<SpeechStatusResponse> => {
    const loadedModelId = localWorker.loadedModelId()
    const [runtime, localModels, providerConfig, externalApps] =
      await Promise.all([
        localWorker.probeRuntime(),
        localStore.list(loadedModelId),
        options.providerService?.read(),
        detectExternalApps(
          options.hexAppSupportDir === undefined
            ? undefined
            : { hexAppSupportDir: options.hexAppSupportDir },
        ),
      ])

    const providerTargets =
      providerConfig === undefined ? [] : extractProviderTargets(providerConfig)
    const cleanupModels =
      providerConfig === undefined ? [] : extractCleanupModels(providerConfig)

    return {
      localRuntimeAvailable: runtime.available,
      localBackends: runtime.backends,
      ...(loadedModelId === undefined ? {} : { loadedModelId }),
      localModels,
      providerTargets,
      cleanupModels,
      externalApps,
    }
  }

  return {
    status,

    async downloadModel(
      params: SpeechDownloadModelParams,
    ): Promise<SpeechStatusResponse> {
      const modelId = params.modelId.trim()
      if (modelId === "" || findLocalSpeechModel(modelId) === undefined) {
        throw new SpeechServiceError(
          `Unknown local speech model: ${params.modelId}`,
          "invalid_params",
        )
      }
      void localStore.download(modelId, params.mirror).catch(() => {})
      return status()
    },

    async cancelDownload(
      params: SpeechCancelDownloadParams,
    ): Promise<SpeechStatusResponse> {
      try {
        await localStore.cancel(params.modelId.trim())
      } catch (error) {
        throw new SpeechServiceError(
          error instanceof Error ? error.message : "Failed to cancel download.",
          "invalid_params",
        )
      }
      return status()
    },

    async deleteModel(
      params: SpeechDeleteModelParams,
    ): Promise<SpeechStatusResponse> {
      const modelId = params.modelId.trim()
      if (localWorker.loadedModelId() === modelId) {
        await localWorker.unload()
      }
      try {
        await localStore.delete(modelId)
      } catch (error) {
        throw new SpeechServiceError(
          error instanceof Error ? error.message : "Failed to delete model.",
          "invalid_params",
        )
      }
      return status()
    },

    async unloadModel(): Promise<SpeechStatusResponse> {
      await localWorker.unload()
      return status()
    },

    async transcribe(
      params: SpeechTranscribeParams,
    ): Promise<SpeechTranscribeResponse> {
      if (params.audioBase64.trim() === "") {
        throw new SpeechServiceError(
          "audioBase64 must be a non-empty base64 string.",
          "invalid_params",
        )
      }
      const wavBuffer = Buffer.from(params.audioBase64, "base64")
      if (wavBuffer.byteLength === 0) {
        throw new SpeechServiceError(
          "Audio payload decoded to zero bytes.",
          "invalid_params",
        )
      }

      const keyterms = await collectProjectKeyterms(
        params.cwd,
        params.dictionary,
        params.contextualStrings,
      )

      let rawText = ""
      let durationMs = estimateWavDurationMs(wavBuffer)
      let engine = ""

      if (params.backend === "local") {
        const modelId = params.modelId?.trim() || DEFAULT_LOCAL_SPEECH_MODEL_ID
        const modelPath = await localStore.resolveInstalledPath(modelId)
        if (modelPath === undefined) {
          throw new SpeechServiceError(
            `Local speech model "${modelId}" is not installed.`,
            "unavailable",
          )
        }
        const localResult = await localWorker.transcribe({
          modelId,
          modelPath,
          wavBase64: params.audioBase64,
          language: mapLocaleToLocalLanguage(params.locale),
          vocabulary: keyterms,
          prompt: keyterms.join(", "),
        })
        rawText = localResult.text
        durationMs = localResult.durationMs || durationMs
        engine = `local:${modelId}`
      } else if (params.backend === "provider") {
        if (options.providerService === undefined) {
          throw new SpeechServiceError(
            "Provider configuration is unavailable.",
            "unavailable",
          )
        }
        const config = await options.providerService.read()
        const targets = extractProviderTargets(config)
        const target =
          params.providerTarget !== undefined &&
          params.providerTarget.trim() !== ""
            ? targets.find((item) => item.id === params.providerTarget?.trim())
            : targets[0]
        if (target === undefined) {
          throw new SpeechServiceError(
            "No configured speech provider target is available.",
            "unavailable",
          )
        }

        if (target.kind === "codex") {
          rawText = await transcribeWithCodex({
            wavBuffer,
            ...(params.mimeType === undefined
              ? {}
              : { mimeType: params.mimeType }),
            ...(options.fetchFn === undefined
              ? {}
              : { fetchFn: options.fetchFn }),
            ...(options.codexTranscribeUrl === undefined
              ? {}
              : { endpoint: options.codexTranscribeUrl }),
            ...(options.resolveCodexAuth === undefined
              ? {}
              : { resolveAuth: options.resolveCodexAuth }),
          })
        } else {
          const provider = config.providers.find(
            (entry) => entry.id === target.providerId,
          )
          if (provider === undefined) {
            throw new SpeechServiceError(
              `Speech provider "${target.providerId}" is not configured.`,
              "unavailable",
            )
          }
          const apiKey = await options.providerService.resolveCredential(
            target.providerId,
          )
          if (target.kind === "gemini_audio") {
            rawText = await transcribeWithGeminiAudio({
              baseURL: provider.configuration.baseURL,
              modelId: target.modelId,
              ...(apiKey === undefined ? {} : { apiKey }),
              wavBase64: params.audioBase64,
              ...(params.mimeType === undefined
                ? {}
                : { mimeType: params.mimeType }),
              locale: params.locale,
              keyterms,
              ...(options.fetchFn === undefined
                ? {}
                : { fetchFn: options.fetchFn }),
            })
          } else {
            rawText = await transcribeWithOpenAiCompatible({
              url: provider.configuration.baseURL,
              urlMode: "provider_base",
              wavBuffer,
              ...(params.mimeType === undefined
                ? {}
                : { mimeType: params.mimeType }),
              model: target.modelId,
              ...(apiKey === undefined ? {} : { apiKey }),
              locale: params.locale,
              keyterms,
              ...(options.fetchFn === undefined
                ? {}
                : { fetchFn: options.fetchFn }),
            })
          }
        }
        engine = `provider:${target.id}`
      } else if (params.backend === "custom") {
        const endpoint = params.customEndpoint?.trim() ?? ""
        if (endpoint === "") {
          throw new SpeechServiceError(
            "customEndpoint is required for the custom speech backend.",
            "invalid_params",
          )
        }
        rawText = await transcribeWithOpenAiCompatible({
          url: endpoint,
          urlMode: "custom_endpoint",
          wavBuffer,
          ...(params.mimeType === undefined
            ? {}
            : { mimeType: params.mimeType }),
          ...(params.customModel === undefined
            ? {}
            : { model: params.customModel }),
          locale: params.locale,
          keyterms,
          ...(options.fetchFn === undefined
            ? {}
            : { fetchFn: options.fetchFn }),
          ...(options.hexAppSupportDir === undefined
            ? {}
            : { hexAppSupportDir: options.hexAppSupportDir }),
        })
        engine = "custom"
      } else {
        throw new SpeechServiceError(
          `Unsupported speech backend: ${String(params.backend)}`,
          "invalid_params",
        )
      }

      const cleaned = await cleanupTranscript({
        text: rawText,
        ...(params.cwd === undefined ? {} : { cwd: params.cwd }),
        ...(params.contextualStrings === undefined
          ? {}
          : { contextualStrings: params.contextualStrings }),
        ...(params.dictionary === undefined
          ? {}
          : { dictionary: params.dictionary }),
        ...(params.cleanup === undefined ? {} : { cleanup: params.cleanup }),
        ...(params.cleanupModel === undefined
          ? {}
          : { cleanupModel: params.cleanupModel }),
        ...(params.surroundingText === undefined
          ? {}
          : { surroundingText: params.surroundingText }),
        ...(options.stream === undefined ? {} : { stream: options.stream }),
        resolveTarget: defaultResolveCleanupTarget,
        ...(options.cleanupTimeoutMs === undefined
          ? {}
          : { timeoutMs: options.cleanupTimeoutMs }),
      })

      return {
        text: cleaned.text,
        rawText,
        cleaned: cleaned.cleaned,
        durationMs,
        engine,
      }
    },

    async cleanup(params: SpeechCleanupParams): Promise<SpeechCleanupResponse> {
      return cleanupTranscript({
        text: params.text,
        ...(params.cwd === undefined ? {} : { cwd: params.cwd }),
        ...(params.contextualStrings === undefined
          ? {}
          : { contextualStrings: params.contextualStrings }),
        ...(params.dictionary === undefined
          ? {}
          : { dictionary: params.dictionary }),
        ...(params.cleanup === undefined ? {} : { cleanup: params.cleanup }),
        ...(params.cleanupModel === undefined
          ? {}
          : { cleanupModel: params.cleanupModel }),
        ...(params.surroundingText === undefined
          ? {}
          : { surroundingText: params.surroundingText }),
        ...(options.stream === undefined ? {} : { stream: options.stream }),
        resolveTarget: defaultResolveCleanupTarget,
        ...(options.cleanupTimeoutMs === undefined
          ? {}
          : { timeoutMs: options.cleanupTimeoutMs }),
      })
    },

    async keyterms(
      params: SpeechKeytermsParams,
    ): Promise<SpeechKeytermsResponse> {
      const terms = await collectProjectKeyterms(params.cwd, params.dictionary)
      return { terms }
    },

    async close(): Promise<void> {
      await Promise.all([localStore.close(), localWorker.close()])
    },
  }
}
