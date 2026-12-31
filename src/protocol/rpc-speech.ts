import type { VoiceDictationLocale } from "./voice-dictation.ts"

export type SpeechDownloadMirror = "auto" | "huggingface" | "hf-mirror"

export type SpeechModelDownloadState = Readonly<{
  status: "idle" | "downloading" | "verifying" | "installed" | "error"
  downloadedBytes: number
  totalBytes: number
  mirror?: string
  error?: string
}>

export type SpeechLocalModelInfo = Readonly<{
  id: string
  name: string
  description: string
  sizeBytes: number
  license: string
  recommended?: boolean
  zhErrorPercent?: number
  enErrorPercent?: number
  acceleratedSecondsPer30s?: number
  cpuSecondsPer30s?: number
  installed: boolean
  loaded: boolean
  download: SpeechModelDownloadState
}>

export type SpeechProviderTargetKind =
  | "codex"
  | "openai_compatible"
  | "gemini_audio"

export type SpeechProviderTarget = Readonly<{
  id: string
  label: string
  providerId: string
  providerName: string
  modelId: string
  kind: SpeechProviderTargetKind
}>

export type SpeechCleanupModel = Readonly<{
  id: string
  label: string
  providerId: string
  modelId: string
}>

export type SpeechExternalApp = Readonly<{
  id: "hex"
  name: string
  endpoint: string
  running: boolean
}>

export type SpeechStatusResponse = Readonly<{
  localRuntimeAvailable: boolean
  localBackends: readonly string[]
  loadedModelId?: string
  localModels: readonly SpeechLocalModelInfo[]
  providerTargets: readonly SpeechProviderTarget[]
  cleanupModels: readonly SpeechCleanupModel[]
  externalApps: readonly SpeechExternalApp[]
}>

export type SpeechDownloadModelParams = Readonly<{
  modelId: string
  mirror?: SpeechDownloadMirror
}>

export type SpeechCancelDownloadParams = Readonly<{
  modelId: string
}>

export type SpeechDeleteModelParams = Readonly<{
  modelId: string
}>

export type SpeechTranscribeBackend = "local" | "provider" | "custom"

export type SpeechTranscribeParams = Readonly<{
  audioBase64: string
  mimeType?: string
  backend: SpeechTranscribeBackend
  modelId?: string
  providerTarget?: string
  customEndpoint?: string
  customModel?: string
  locale: VoiceDictationLocale
  cwd?: string
  contextualStrings?: readonly string[]
  dictionary?: string
  cleanup?: boolean
  cleanupModel?: string
  surroundingText?: string
}>

export type SpeechTranscribeResponse = Readonly<{
  text: string
  rawText: string
  cleaned: boolean
  durationMs: number
  engine: string
}>

export type SpeechCleanupParams = Readonly<{
  text: string
  cwd?: string
  contextualStrings?: readonly string[]
  dictionary?: string
  cleanup?: boolean
  cleanupModel?: string
  surroundingText?: string
}>

export type SpeechCleanupResponse = Readonly<{
  text: string
  cleaned: boolean
}>

export type SpeechKeytermsParams = Readonly<{
  cwd?: string
  dictionary?: string
}>

export type SpeechKeytermsResponse = Readonly<{
  terms: readonly string[]
}>

export type SpeechRpcParams = Readonly<{
  "speech/status": Readonly<Record<string, never>>
  "speech/downloadModel": SpeechDownloadModelParams
  "speech/cancelDownload": SpeechCancelDownloadParams
  "speech/deleteModel": SpeechDeleteModelParams
  "speech/unloadModel": Readonly<Record<string, never>>
  "speech/transcribe": SpeechTranscribeParams
  "speech/cleanup": SpeechCleanupParams
  "speech/keyterms": SpeechKeytermsParams
}>

export type SpeechRpcResponses = Readonly<{
  "speech/status": SpeechStatusResponse
  "speech/downloadModel": SpeechStatusResponse
  "speech/cancelDownload": SpeechStatusResponse
  "speech/deleteModel": SpeechStatusResponse
  "speech/unloadModel": SpeechStatusResponse
  "speech/transcribe": SpeechTranscribeResponse
  "speech/cleanup": SpeechCleanupResponse
  "speech/keyterms": SpeechKeytermsResponse
}>
