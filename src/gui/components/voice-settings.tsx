import { useCallback, useEffect, useRef, useState } from "react"
import type {
  SpeechDownloadMirror,
  SpeechLocalModelInfo,
  SpeechStatusResponse,
} from "../../protocol/rpc-speech.ts"
import type { VoiceDictationBackend } from "../../protocol/voice-dictation.ts"
import type { Message } from "../i18n/messages.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { getAppRpcClient } from "../lib/rpc-client.ts"
import { useSessionStore } from "../store/renderer-stores.ts"
import {
  SettingRow,
  SwitchRow,
  usePreferenceSettings,
} from "./settings-panel.tsx"
import { Badge } from "./ui/badge.tsx"
import { Button } from "./ui/button.tsx"
import { Input } from "./ui/field.tsx"
import { Select } from "./ui/select.tsx"

const pollIntervalMs = 1000
const inputSaveDebounceMs = 600

function formatError(cause: unknown, fallback: string): string {
  return cause instanceof Error && cause.message ? cause.message : fallback
}

function formatModelSize(sizeBytes: number): string {
  if (sizeBytes >= 1_000_000_000) {
    return `~${(sizeBytes / 1_000_000_000).toFixed(1)} GB`
  }
  return `~${Math.max(1, Math.round(sizeBytes / 1_000_000))} MB`
}

function formatModelMetrics(
  model: SpeechLocalModelInfo,
  hasAccelerator: boolean,
): string {
  const parts = [formatModelSize(model.sizeBytes)]
  if (model.zhErrorPercent !== undefined) {
    parts.push(`ZH ${model.zhErrorPercent}%`)
  }
  if (model.enErrorPercent !== undefined) {
    parts.push(`EN ${model.enErrorPercent}%`)
  }
  const secondsPer30s = hasAccelerator
    ? (model.acceleratedSecondsPer30s ?? model.cpuSecondsPer30s)
    : (model.cpuSecondsPer30s ?? model.acceleratedSecondsPer30s)
  if (secondsPer30s !== undefined) {
    parts.push(`${secondsPer30s}s/30s`)
  }
  return parts.join(" · ")
}

function hasAcceleratedBackend(backends: readonly string[]): boolean {
  return backends.some((backend) =>
    /metal|mtl|cuda|vulkan|mps|gpu|rocm/i.test(backend),
  )
}

const localModelDescriptions: Readonly<Record<string, Message>> = {
  "qwen3-asr-0.6b":
    "Best balance for Chinese, English, and mixed code-switching",
  "fun-asr-mlt-nano": "Strong Mandarin and Asian multilingual recognition",
  "sensevoice-small": "Lightweight and fastest local Chinese/English model",
  "qwen3-asr-1.7b": "Highest accuracy for Chinese and English",
  "whisper-large-v3-turbo": "Broad multilingual Whisper turbo model",
}

export function VoiceSettingsSection() {
  const { t } = useTranslation()
  const apiBase = useSessionStore((state) => state.apiBase)
  const { preferences, saveFailed, update } = usePreferenceSettings()

  const [status, setStatus] = useState<SpeechStatusResponse>()
  const [statusError, setStatusError] = useState<string>()
  const [actionError, setActionError] = useState<string>()
  const [busyModelId, setBusyModelId] = useState<string>()
  const [unloading, setUnloading] = useState(false)
  const [mirror, setMirror] = useState<SpeechDownloadMirror>("auto")
  const [refreshTick, setRefreshTick] = useState(0)

  const [customEndpointDraft, setCustomEndpointDraft] = useState(
    preferences.dictationCustomEndpoint,
  )
  const [customModelDraft, setCustomModelDraft] = useState(
    preferences.dictationCustomModel,
  )
  const [dictionaryDraft, setDictionaryDraft] = useState(
    preferences.dictationDictionary,
  )

  const endpointTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  )
  const modelTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  )
  const dictionaryTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  )

  useEffect(() => {
    setCustomEndpointDraft(preferences.dictationCustomEndpoint)
  }, [preferences.dictationCustomEndpoint])

  useEffect(() => {
    setCustomModelDraft(preferences.dictationCustomModel)
  }, [preferences.dictationCustomModel])

  useEffect(() => {
    setDictionaryDraft(preferences.dictationDictionary)
  }, [preferences.dictationDictionary])

  useEffect(
    () => () => {
      if (endpointTimer.current !== undefined)
        clearTimeout(endpointTimer.current)
      if (modelTimer.current !== undefined) clearTimeout(modelTimer.current)
      if (dictionaryTimer.current !== undefined)
        clearTimeout(dictionaryTimer.current)
    },
    [],
  )

  const fetchStatus = useCallback(async () => {
    const next = await getAppRpcClient(apiBase).request("speech/status", {})
    return next
  }, [apiBase])

  // biome-ignore lint/correctness/useExhaustiveDependencies: refreshTick triggers manual retry.
  useEffect(() => {
    let active = true
    void fetchStatus().then(
      (next) => {
        if (!active) return
        setStatus(next)
        setStatusError(undefined)
      },
      (cause: unknown) => {
        if (!active) return
        setStatusError(formatError(cause, t("Could not load speech status.")))
      },
    )
    return () => {
      active = false
    }
  }, [fetchStatus, refreshTick, t])

  const isDownloading =
    status?.localModels.some(
      (model) =>
        model.download.status === "downloading" ||
        model.download.status === "verifying",
    ) ?? false

  useEffect(() => {
    if (!isDownloading) return
    let active = true
    const interval = setInterval(() => {
      void fetchStatus().then(
        (next) => {
          if (!active) return
          setStatus(next)
          setStatusError(undefined)
        },
        () => {
          // Keep polling quietly; transient errors clear on next tick.
        },
      )
    }, pollIntervalMs)
    return () => {
      active = false
      clearInterval(interval)
    }
  }, [fetchStatus, isDownloading])

  const showAppleOption =
    !!window.yakitoriDesktop?.voice || preferences.dictationBackend === "apple"
  const engineOptions: readonly Readonly<{
    value: VoiceDictationBackend
    label: string
  }>[] = [
    ...(showAppleOption
      ? [{ value: "apple" as const, label: t("Apple Speech (macOS)") }]
      : []),
    { value: "local", label: t("Local offline model (GGUF)") },
    {
      value: "provider",
      label: t("Configured provider (Codex / OpenAI / Qwen / Gemini)"),
    },
    { value: "custom", label: t("Custom endpoint / Local app") },
  ]

  const runtimeLabel = status
    ? status.localBackends.some((backend) => /metal/i.test(backend))
      ? t("Apple Metal")
      : status.localBackends.length > 0
        ? status.localBackends.join(" · ")
        : t("CPU")
    : undefined

  const accelerated = status
    ? hasAcceleratedBackend(status.localBackends)
    : false

  const handleDownloadModel = async (modelId: string) => {
    setActionError(undefined)
    setBusyModelId(modelId)
    if (preferences.dictationLocalModel !== modelId) {
      update({ dictationLocalModel: modelId })
    }
    try {
      const next = await getAppRpcClient(apiBase).request(
        "speech/downloadModel",
        { modelId, mirror },
      )
      setStatus(next)
    } catch (cause: unknown) {
      setActionError(formatError(cause, t("Could not load speech status.")))
    } finally {
      setBusyModelId(undefined)
    }
  }

  const handleCancelDownload = async (modelId: string) => {
    setActionError(undefined)
    setBusyModelId(modelId)
    try {
      const next = await getAppRpcClient(apiBase).request(
        "speech/cancelDownload",
        { modelId },
      )
      setStatus(next)
    } catch (cause: unknown) {
      setActionError(formatError(cause, t("Could not load speech status.")))
    } finally {
      setBusyModelId(undefined)
    }
  }

  const handleDeleteModel = async (modelId: string) => {
    setActionError(undefined)
    setBusyModelId(modelId)
    try {
      const next = await getAppRpcClient(apiBase).request(
        "speech/deleteModel",
        { modelId },
      )
      setStatus(next)
    } catch (cause: unknown) {
      setActionError(formatError(cause, t("Could not load speech status.")))
    } finally {
      setBusyModelId(undefined)
    }
  }

  const handleUnload = async () => {
    setActionError(undefined)
    setUnloading(true)
    try {
      const next = await getAppRpcClient(apiBase).request(
        "speech/unloadModel",
        {},
      )
      setStatus(next)
    } catch (cause: unknown) {
      setActionError(formatError(cause, t("Could not load speech status.")))
    } finally {
      setUnloading(false)
    }
  }

  const commitCustomEndpoint = (value: string) => {
    if (endpointTimer.current !== undefined) {
      clearTimeout(endpointTimer.current)
      endpointTimer.current = undefined
    }
    const trimmed = value.trim()
    if (trimmed !== preferences.dictationCustomEndpoint) {
      update({ dictationCustomEndpoint: trimmed })
    }
  }

  const commitCustomModel = (value: string) => {
    if (modelTimer.current !== undefined) {
      clearTimeout(modelTimer.current)
      modelTimer.current = undefined
    }
    const trimmed = value.trim()
    if (trimmed !== preferences.dictationCustomModel) {
      update({ dictationCustomModel: trimmed })
    }
  }

  const commitDictionary = (value: string) => {
    if (dictionaryTimer.current !== undefined) {
      clearTimeout(dictionaryTimer.current)
      dictionaryTimer.current = undefined
    }
    if (value !== preferences.dictationDictionary) {
      update({ dictationDictionary: value })
    }
  }

  const providerTargets = status?.providerTargets ?? []
  const providerTargetOptions = [
    { value: "", label: t("Auto (first available)") },
    ...providerTargets.map((target) => ({
      value: target.id,
      label: target.label,
    })),
    ...(preferences.dictationProviderTarget &&
    !providerTargets.some(
      (target) => target.id === preferences.dictationProviderTarget,
    )
      ? [
          {
            value: preferences.dictationProviderTarget,
            label: preferences.dictationProviderTarget,
          },
        ]
      : []),
  ]

  const cleanupModels = status?.cleanupModels ?? []
  const cleanupModelOptions = [
    { value: "", label: t("Auto") },
    ...cleanupModels.map((model) => ({
      value: model.id,
      label: model.label,
    })),
    ...(preferences.dictationCleanupModel &&
    !cleanupModels.some(
      (model) => model.id === preferences.dictationCleanupModel,
    )
      ? [
          {
            value: preferences.dictationCleanupModel,
            label: preferences.dictationCleanupModel,
          },
        ]
      : []),
  ]

  const hexApp = status?.externalApps.find((app) => app.id === "hex")

  return (
    <>
      <div className="settings-group">
        <SettingRow title={t("Recognition engine")}>
          <Select
            aria-label={t("Recognition engine")}
            className="!w-[260px] max-w-full"
            value={preferences.dictationBackend}
            onValueChange={(dictationBackend) => update({ dictationBackend })}
            options={engineOptions}
          />
        </SettingRow>
        <SettingRow title={t("Dictation language")}>
          <Select
            aria-label={t("Dictation language")}
            value={preferences.dictationLanguage}
            onValueChange={(dictationLanguage) => update({ dictationLanguage })}
            options={[
              { value: "system", label: t("System") },
              { value: "zh-CN", label: "简体中文" },
              { value: "en-US", label: "English" },
            ]}
          />
        </SettingRow>
      </div>

      {preferences.dictationBackend === "local" && (
        <>
          <div className="settings-section-heading">
            <h3>{t("Local models")}</h3>
            <div className="flex items-center gap-2">
              {status ? (
                status.localRuntimeAvailable ? (
                  <Badge variant="secondary">{runtimeLabel}</Badge>
                ) : (
                  <Badge variant="outline">{t("Runtime unavailable")}</Badge>
                )
              ) : null}
              {status?.loadedModelId && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={unloading}
                  onClick={() => void handleUnload()}
                >
                  {unloading ? t("Unloading…") : t("Unload from memory")}
                </Button>
              )}
            </div>
          </div>

          {status && !status.localRuntimeAvailable && (
            <p className="settings-hint mb-3">
              {t(
                "Local offline transcription runtime is unavailable in this environment.",
              )}
            </p>
          )}

          <div className="settings-group">
            <SettingRow
              title={t("Download mirror")}
              description={t("Choose where model weights are downloaded from.")}
            >
              <Select<SpeechDownloadMirror>
                aria-label={t("Download mirror")}
                value={mirror}
                onValueChange={setMirror}
                options={[
                  { value: "auto", label: t("Auto (fastest)") },
                  { value: "huggingface", label: "Hugging Face" },
                  { value: "hf-mirror", label: "HF-Mirror" },
                ]}
              />
            </SettingRow>

            {!status && !statusError ? (
              <div className="settings-row">
                <p role="status">{t("Loading speech status…")}</p>
              </div>
            ) : null}

            {(status?.localModels ?? []).map((model) => {
              const inProgress =
                model.download.status === "downloading" ||
                model.download.status === "verifying"
              const percent =
                model.download.totalBytes > 0
                  ? Math.min(
                      100,
                      Math.round(
                        (model.download.downloadedBytes /
                          model.download.totalBytes) *
                          100,
                      ),
                    )
                  : 0
              const isSelected = preferences.dictationLocalModel === model.id
              const localizedDescription = localModelDescriptions[model.id]
              return (
                <div key={model.id} className="settings-row">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <h4>{model.name}</h4>
                      {model.recommended ? (
                        <Badge variant="secondary">{t("Recommended")}</Badge>
                      ) : null}
                      {model.loaded ? (
                        <Badge variant="outline">{t("Loaded")}</Badge>
                      ) : null}
                    </div>
                    <p>
                      {localizedDescription
                        ? t(localizedDescription)
                        : model.description}
                    </p>
                    <p className="mt-1 tabular-nums">
                      {formatModelMetrics(model, accelerated)}
                    </p>
                    {inProgress ? (
                      <div className="mt-2.5 max-w-64 space-y-1">
                        <div
                          className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
                          role="progressbar"
                          aria-valuenow={percent}
                          aria-valuemin={0}
                          aria-valuemax={100}
                        >
                          <div
                            className="h-full bg-foreground transition-[width] duration-200"
                            style={{ width: `${percent}%` }}
                          />
                        </div>
                        <p role="status" className="text-xs tabular-nums">
                          {model.download.status === "verifying"
                            ? t("Verifying download…")
                            : t("Downloading… {0}%", percent)}
                        </p>
                      </div>
                    ) : null}
                    {model.download.status === "error" &&
                    model.download.error ? (
                      <p role="alert" className="text-xs text-destructive">
                        {model.download.error}
                      </p>
                    ) : null}
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    {inProgress ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={busyModelId === model.id}
                        onClick={() => void handleCancelDownload(model.id)}
                      >
                        {t("Cancel")}
                      </Button>
                    ) : model.installed ? (
                      <>
                        {isSelected ? (
                          <Button
                            type="button"
                            variant="secondary"
                            size="sm"
                            disabled
                          >
                            {t("Active")}
                          </Button>
                        ) : (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() =>
                              update({ dictationLocalModel: model.id })
                            }
                          >
                            {t("Use")}
                          </Button>
                        )}
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          disabled={busyModelId === model.id}
                          onClick={() => void handleDeleteModel(model.id)}
                        >
                          {t("Delete")}
                        </Button>
                      </>
                    ) : (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={
                          !status?.localRuntimeAvailable ||
                          busyModelId === model.id
                        }
                        onClick={() => void handleDownloadModel(model.id)}
                      >
                        {t("Download")}
                      </Button>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        </>
      )}

      {preferences.dictationBackend === "provider" && (
        <>
          <h3 className="settings-section-heading">
            {t("Provider transcription")}
          </h3>
          <div className="settings-group">
            <SettingRow title={t("Transcription model")}>
              <Select
                aria-label={t("Transcription model")}
                className="!w-[240px] max-w-full"
                value={preferences.dictationProviderTarget}
                onValueChange={(dictationProviderTarget) =>
                  update({ dictationProviderTarget })
                }
                options={providerTargetOptions}
              />
            </SettingRow>
          </div>
          {status && providerTargets.length === 0 && (
            <p className="settings-hint">
              {t(
                "No transcription models are available yet. Connect a Codex subscription, OpenAI, Qwen (DashScope), or Gemini account in Providers & accounts.",
              )}
            </p>
          )}
        </>
      )}

      {preferences.dictationBackend === "custom" && (
        <>
          <h3 className="settings-section-heading">{t("Custom endpoint")}</h3>
          {hexApp && (
            <div className="settings-group mb-4">
              <SettingRow
                title={
                  hexApp.running
                    ? t("Hex detected (running)")
                    : t("Hex detected")
                }
                description={hexApp.endpoint}
              >
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    setCustomEndpointDraft(hexApp.endpoint)
                    commitCustomEndpoint(hexApp.endpoint)
                  }}
                >
                  {t("Use Hex")}
                </Button>
              </SettingRow>
            </div>
          )}
          <div className="settings-group">
            <div className="settings-row">
              <div className="w-full space-y-2">
                <div>
                  <h4>{t("Endpoint URL")}</h4>
                  <p>{t("OpenAI-compatible audio transcription endpoint.")}</p>
                </div>
                <Input
                  aria-label={t("Endpoint URL")}
                  placeholder="http://127.0.0.1:8080/v1/audio/transcriptions"
                  value={customEndpointDraft}
                  onChange={(event) => {
                    const next = event.target.value
                    setCustomEndpointDraft(next)
                    if (endpointTimer.current !== undefined) {
                      clearTimeout(endpointTimer.current)
                    }
                    endpointTimer.current = setTimeout(() => {
                      endpointTimer.current = undefined
                      commitCustomEndpoint(next)
                    }, inputSaveDebounceMs)
                  }}
                  onBlur={(event) => commitCustomEndpoint(event.target.value)}
                />
              </div>
            </div>
            <div className="settings-row">
              <div className="w-full space-y-2">
                <div>
                  <h4>{t("Model name (optional)")}</h4>
                  <p>
                    {t(
                      "Sent as the model field in multipart transcription requests.",
                    )}
                  </p>
                </div>
                <Input
                  aria-label={t("Model name (optional)")}
                  placeholder="qwen3-asr-0.6b"
                  value={customModelDraft}
                  onChange={(event) => {
                    const next = event.target.value
                    setCustomModelDraft(next)
                    if (modelTimer.current !== undefined) {
                      clearTimeout(modelTimer.current)
                    }
                    modelTimer.current = setTimeout(() => {
                      modelTimer.current = undefined
                      commitCustomModel(next)
                    }, inputSaveDebounceMs)
                  }}
                  onBlur={(event) => commitCustomModel(event.target.value)}
                />
              </div>
            </div>
          </div>
        </>
      )}

      <h3 className="settings-section-heading">{t("Cleanup & dictionary")}</h3>
      <div className="settings-group">
        <SwitchRow
          title={t("Clean up transcripts")}
          description={t(
            "Remove filler words (um, uh, 呃), fix punctuation, and apply spoken self-corrections using a configured chat model.",
          )}
          checked={preferences.dictationCleanup}
          onChange={(dictationCleanup) => update({ dictationCleanup })}
        />
        {preferences.dictationCleanup && (
          <SettingRow title={t("Cleanup model")}>
            <Select
              aria-label={t("Cleanup model")}
              className="!w-[240px] max-w-full"
              value={preferences.dictationCleanupModel}
              onValueChange={(dictationCleanupModel) =>
                update({ dictationCleanupModel })
              }
              options={cleanupModelOptions}
            />
          </SettingRow>
        )}
        <div className="settings-row">
          <div className="w-full space-y-2">
            <div>
              <h4>{t("Custom dictionary")}</h4>
              <p>
                {t(
                  "One term per line, or use wrong => right to fix recurring misrecognitions (for example, Yagitory => Yakitori).",
                )}
              </p>
            </div>
            <textarea
              aria-label={t("Custom dictionary")}
              rows={5}
              placeholder={"Yakitori\nYagitory => Yakitori"}
              className="w-full rounded-md border border-input bg-transparent px-3 py-2 font-mono text-xs leading-5 outline-none focus-visible:ring-2 focus-visible:ring-ring"
              value={dictionaryDraft}
              onChange={(event) => {
                const next = event.target.value
                setDictionaryDraft(next)
                if (dictionaryTimer.current !== undefined) {
                  clearTimeout(dictionaryTimer.current)
                }
                dictionaryTimer.current = setTimeout(() => {
                  dictionaryTimer.current = undefined
                  commitDictionary(next)
                }, inputSaveDebounceMs)
              }}
              onBlur={(event) => commitDictionary(event.target.value)}
            />
          </div>
        </div>
      </div>

      {statusError ? (
        <div className="mt-4 flex items-center gap-3">
          <p role="alert" className="text-sm text-destructive">
            {statusError}
          </p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setRefreshTick((tick) => tick + 1)}
          >
            {t("Retry")}
          </Button>
        </div>
      ) : null}

      {actionError ? (
        <p role="alert" className="mt-3 text-sm text-destructive">
          {actionError}
        </p>
      ) : null}

      {saveFailed && (
        <p role="alert" className="mt-3 text-sm text-destructive">
          {t("Your preferences could not be saved. Check available storage.")}
        </p>
      )}
    </>
  )
}
