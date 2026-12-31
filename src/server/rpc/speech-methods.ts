export type {
  SpeechRpcParams,
  SpeechRpcResponses,
} from "../../protocol/rpc-speech.ts"

import type {
  SpeechDownloadMirror,
  SpeechTranscribeBackend,
} from "../../protocol/rpc-speech.ts"
import type { VoiceDictationLocale } from "../../protocol/voice-dictation.ts"
import { type SpeechService, SpeechServiceError } from "../speech/service.ts"
import { INTERNAL_ERROR, INVALID_PARAMS } from "./messages.ts"
import {
  invalidParams,
  type RpcMethodContext,
  type RpcMethodDefinition,
  RpcMethodError,
  requireParamsRecord,
} from "./method-types.ts"

function readSpeechService(context: RpcMethodContext): SpeechService {
  const speech = (
    context as RpcMethodContext & Readonly<{ speech?: SpeechService }>
  ).speech
  if (speech === undefined) {
    throw new RpcMethodError(INTERNAL_ERROR, "Speech service is unavailable.")
  }
  return speech
}

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw invalidParams(`${field} must be a non-empty string.`)
  }
  return value
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "string") {
    throw invalidParams(`${field} must be a string.`)
  }
  return value
}

function optionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "boolean") {
    throw invalidParams(`${field} must be a boolean.`)
  }
  return value
}

function optionalStringArray(
  value: unknown,
  field: string,
): readonly string[] | undefined {
  if (value === undefined) return undefined
  if (
    !Array.isArray(value) ||
    !value.every((entry) => typeof entry === "string")
  ) {
    throw invalidParams(`${field} must be an array of strings.`)
  }
  return value
}

function optionalMirror(value: unknown): SpeechDownloadMirror | undefined {
  if (value === undefined) return undefined
  if (value === "auto" || value === "huggingface" || value === "hf-mirror") {
    return value
  }
  throw invalidParams(
    'mirror must be one of "auto", "huggingface", or "hf-mirror".',
  )
}

function requireBackend(value: unknown): SpeechTranscribeBackend {
  if (value === "local" || value === "provider" || value === "custom") {
    return value
  }
  throw invalidParams(
    'backend must be one of "local", "provider", or "custom".',
  )
}

function requireLocale(value: unknown): VoiceDictationLocale {
  if (value === "system" || value === "zh-CN" || value === "en-US") {
    return value
  }
  throw invalidParams('locale must be one of "system", "zh-CN", or "en-US".')
}

async function runSpeechCall<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call()
  } catch (error) {
    if (error instanceof SpeechServiceError) {
      throw new RpcMethodError(
        error.code === "invalid_params" ? INVALID_PARAMS : INTERNAL_ERROR,
        error.message,
      )
    }
    throw error
  }
}

export const speechRpcMethods: readonly RpcMethodDefinition[] = [
  {
    method: "speech/status",
    scope: () => undefined,
    async invoke(_params, context) {
      const speech = readSpeechService(context)
      return { result: await runSpeechCall(() => speech.status()) }
    },
  },
  {
    method: "speech/downloadModel",
    scope: () => undefined,
    async invoke(params, context) {
      const record = requireParamsRecord(params, "speech/downloadModel")
      const modelId = requireNonEmptyString(record.modelId, "modelId")
      const mirror = optionalMirror(record.mirror)
      const speech = readSpeechService(context)
      return {
        result: await runSpeechCall(() =>
          speech.downloadModel({
            modelId,
            ...(mirror === undefined ? {} : { mirror }),
          }),
        ),
      }
    },
  },
  {
    method: "speech/cancelDownload",
    scope: () => undefined,
    async invoke(params, context) {
      const record = requireParamsRecord(params, "speech/cancelDownload")
      const modelId = requireNonEmptyString(record.modelId, "modelId")
      const speech = readSpeechService(context)
      return {
        result: await runSpeechCall(() => speech.cancelDownload({ modelId })),
      }
    },
  },
  {
    method: "speech/deleteModel",
    scope: () => undefined,
    async invoke(params, context) {
      const record = requireParamsRecord(params, "speech/deleteModel")
      const modelId = requireNonEmptyString(record.modelId, "modelId")
      const speech = readSpeechService(context)
      return {
        result: await runSpeechCall(() => speech.deleteModel({ modelId })),
      }
    },
  },
  {
    method: "speech/unloadModel",
    scope: () => undefined,
    async invoke(_params, context) {
      const speech = readSpeechService(context)
      return { result: await runSpeechCall(() => speech.unloadModel()) }
    },
  },
  {
    method: "speech/transcribe",
    scope: () => undefined,
    async invoke(params, context) {
      const record = requireParamsRecord(params, "speech/transcribe")
      const audioBase64 = requireNonEmptyString(
        record.audioBase64,
        "audioBase64",
      )
      const mimeType = optionalString(record.mimeType, "mimeType")
      const backend = requireBackend(record.backend)
      const modelId = optionalString(record.modelId, "modelId")
      const providerTarget = optionalString(
        record.providerTarget,
        "providerTarget",
      )
      const customEndpoint = optionalString(
        record.customEndpoint,
        "customEndpoint",
      )
      const customModel = optionalString(record.customModel, "customModel")
      const locale = requireLocale(record.locale)
      const cwd = optionalString(record.cwd, "cwd")
      const contextualStrings = optionalStringArray(
        record.contextualStrings,
        "contextualStrings",
      )
      const dictionary = optionalString(record.dictionary, "dictionary")
      const cleanup = optionalBoolean(record.cleanup, "cleanup")
      const cleanupModel = optionalString(record.cleanupModel, "cleanupModel")
      const surroundingText = optionalString(
        record.surroundingText,
        "surroundingText",
      )

      const speech = readSpeechService(context)
      return {
        result: await runSpeechCall(() =>
          speech.transcribe({
            audioBase64,
            ...(mimeType === undefined ? {} : { mimeType }),
            backend,
            ...(modelId === undefined ? {} : { modelId }),
            ...(providerTarget === undefined ? {} : { providerTarget }),
            ...(customEndpoint === undefined ? {} : { customEndpoint }),
            ...(customModel === undefined ? {} : { customModel }),
            locale,
            ...(cwd === undefined ? {} : { cwd }),
            ...(contextualStrings === undefined ? {} : { contextualStrings }),
            ...(dictionary === undefined ? {} : { dictionary }),
            ...(cleanup === undefined ? {} : { cleanup }),
            ...(cleanupModel === undefined ? {} : { cleanupModel }),
            ...(surroundingText === undefined ? {} : { surroundingText }),
          }),
        ),
      }
    },
  },
  {
    method: "speech/cleanup",
    scope: () => undefined,
    async invoke(params, context) {
      const record = requireParamsRecord(params, "speech/cleanup")
      if (typeof record.text !== "string") {
        throw invalidParams("text must be a string.")
      }
      const text = record.text
      const cwd = optionalString(record.cwd, "cwd")
      const contextualStrings = optionalStringArray(
        record.contextualStrings,
        "contextualStrings",
      )
      const dictionary = optionalString(record.dictionary, "dictionary")
      const cleanup = optionalBoolean(record.cleanup, "cleanup")
      const cleanupModel = optionalString(record.cleanupModel, "cleanupModel")
      const surroundingText = optionalString(
        record.surroundingText,
        "surroundingText",
      )

      const speech = readSpeechService(context)
      return {
        result: await runSpeechCall(() =>
          speech.cleanup({
            text,
            ...(cwd === undefined ? {} : { cwd }),
            ...(contextualStrings === undefined ? {} : { contextualStrings }),
            ...(dictionary === undefined ? {} : { dictionary }),
            ...(cleanup === undefined ? {} : { cleanup }),
            ...(cleanupModel === undefined ? {} : { cleanupModel }),
            ...(surroundingText === undefined ? {} : { surroundingText }),
          }),
        ),
      }
    },
  },
  {
    method: "speech/keyterms",
    scope: () => undefined,
    async invoke(params, context) {
      const record = requireParamsRecord(params, "speech/keyterms")
      const cwd = optionalString(record.cwd, "cwd")
      const dictionary = optionalString(record.dictionary, "dictionary")
      const speech = readSpeechService(context)
      return {
        result: await runSpeechCall(() =>
          speech.keyterms({
            ...(cwd === undefined ? {} : { cwd }),
            ...(dictionary === undefined ? {} : { dictionary }),
          }),
        ),
      }
    },
  },
]
