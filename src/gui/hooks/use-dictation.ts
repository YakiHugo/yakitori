import {
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react"
import type { SpeechTranscribeParams } from "../../protocol/rpc-speech.ts"
import type {
  VoiceDictationBackend,
  VoiceDictationEvent,
  VoiceDictationLocale,
} from "../../protocol/voice-dictation.ts"
import { translate } from "../i18n/use-translation.ts"
import {
  type BrowserAudioCapture,
  isBrowserAudioCaptureSupported,
  startBrowserAudioCapture,
} from "../lib/browser-audio-capture.ts"
import { getAppRpcClient } from "../lib/rpc-client.ts"
import { usePreferencesStore } from "../store/preferences-store.ts"

export type DictationFinish = "confirm" | "discard" | "detach"
export type DictationInsertion = Readonly<{
  contextualStrings: readonly string[]
  update(final: string, volatile: string): void
  finish(outcome: DictationFinish): void
}>

export type UseDictationOptions = Readonly<{
  apiBase?: string | undefined
  cwd?: string | undefined
}>

type DictationTarget = Readonly<{
  focus(): void
  beginDictation(onInvalidated: () => void): DictationInsertion | undefined
}>

type PrivacyPane = "microphone" | "speech"

type Recording = {
  id: string
  transport: "native" | "browser"
  backend: VoiceDictationBackend
  locale: VoiceDictationLocale
  localModel: string
  providerTarget: string
  customEndpoint: string
  customModel: string
  cleanup: boolean
  cleanupModel: string
  dictionary: string
  apiBase: string
  cwd: string | undefined
  contextualStrings: readonly string[]
  finalText: string
  insertion: DictationInsertion
  unsubscribe(): void
  browserCapture?: BrowserAudioCapture | undefined
  finishing: boolean
  pendingRpc: boolean
}

function mergeContextualStrings(
  base: readonly string[],
  extra: readonly string[],
): readonly string[] {
  if (extra.length === 0) return base
  const merged: string[] = []
  const seen = new Set<string>()
  for (const term of [...base, ...extra]) {
    const trimmed = term.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    merged.push(trimmed)
  }
  return merged
}

function resolveApiBase(explicit?: string): string {
  if (explicit) return explicit
  const location = globalThis.location
  if (!location) return "http://127.0.0.1"
  const queryApi = new URLSearchParams(location.search).get("api")
  return queryApi || location.origin
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

export function useDictation(
  editor: RefObject<DictationTarget | null>,
  surface: RefObject<HTMLElement | null>,
  disabled: boolean,
  options?: UseDictationOptions,
) {
  const voice = window.yakitoriDesktop?.voice
  const dictationBackend = usePreferencesStore(
    (state) => state.dictationBackend,
  )
  const dictationDictionary = usePreferencesStore(
    (state) => state.dictationDictionary,
  )
  const browserCaptureSupported = isBrowserAudioCaptureSupported()
  const available =
    !!voice || (dictationBackend !== "apple" && browserCaptureSupported)
  const resolvedApiBase = resolveApiBase(options?.apiBase)
  const cwd = options?.cwd

  const current = useRef<Recording | undefined>(undefined)
  const cachedKeyterms = useRef<readonly string[]>([])
  useEffect(() => {
    if (!voice || dictationBackend !== "apple") {
      cachedKeyterms.current = []
      return
    }
    let activeRequest = true
    void getAppRpcClient(resolvedApiBase)
      .request("speech/keyterms", {
        ...(cwd ? { cwd } : {}),
        ...(dictationDictionary ? { dictionary: dictationDictionary } : {}),
      })
      .then(
        (response) => {
          if (activeRequest) cachedKeyterms.current = response.terms
        },
        () => {
          if (activeRequest) cachedKeyterms.current = []
        },
      )
    return () => {
      activeRequest = false
    }
  }, [cwd, dictationBackend, dictationDictionary, resolvedApiBase, voice])
  const meter = useRef<((level: number) => void) | undefined>(undefined)
  const [phase, setPhase] = useState<"starting" | "recording" | "stopping">()
  const active = phase !== undefined
  const [error, setError] = useState<{ message: string; pane?: PrivacyPane }>()
  const clearError = useCallback(() => setError(undefined), [])
  useEffect(() => {
    // Transient dictation errors without a settings action auto-clear like toasts.
    if (!error || error.pane) return
    const timer = setTimeout(() => setError(undefined), 4500)
    return () => clearTimeout(timer)
  }, [error])
  const restoreFocus = useRef(false)
  const heldDictationEnter = useRef(false)

  const close = useCallback(
    (session: Recording, outcome: DictationFinish) => {
      restoreFocus.current =
        outcome !== "detach" &&
        (document.activeElement === document.body ||
          !!surface.current?.contains(document.activeElement))
      current.current = undefined
      session.unsubscribe()
      session.insertion.finish(outcome)
      setPhase(undefined)
    },
    [surface],
  )

  const transcribeAudio = useCallback(
    (session: Recording, wavBase64: string, mimeType: string) => {
      if (session.backend === "apple") return
      const params: SpeechTranscribeParams = {
        audioBase64: wavBase64,
        mimeType,
        backend: session.backend,
        locale: session.locale,
        ...(session.cwd ? { cwd: session.cwd } : {}),
        ...(session.contextualStrings.length > 0
          ? { contextualStrings: session.contextualStrings }
          : {}),
        ...(session.dictionary ? { dictionary: session.dictionary } : {}),
        cleanup: session.cleanup,
        ...(session.cleanupModel ? { cleanupModel: session.cleanupModel } : {}),
        ...(session.backend === "local" && session.localModel
          ? { modelId: session.localModel }
          : {}),
        ...(session.backend === "provider" && session.providerTarget
          ? { providerTarget: session.providerTarget }
          : {}),
        ...(session.backend === "custom" && session.customEndpoint
          ? { customEndpoint: session.customEndpoint }
          : {}),
        ...(session.backend === "custom" && session.customModel
          ? { customModel: session.customModel }
          : {}),
      }
      void getAppRpcClient(session.apiBase)
        .request("speech/transcribe", params)
        .then(
          (result) => {
            if (current.current !== session) return
            session.insertion.update(result.text, "")
            close(session, "confirm")
          },
          (cause: unknown) => {
            if (current.current !== session) return
            close(session, "discard")
            setError({ message: errorMessage(cause) })
          },
        )
    },
    [close],
  )

  const cleanupAppleTranscript = useCallback(
    (session: Recording) => {
      session.finishing = true
      session.pendingRpc = true
      setPhase("stopping")
      void getAppRpcClient(session.apiBase)
        .request("speech/cleanup", {
          text: session.finalText,
          ...(session.cwd ? { cwd: session.cwd } : {}),
          ...(session.contextualStrings.length > 0
            ? { contextualStrings: session.contextualStrings }
            : {}),
          ...(session.dictionary ? { dictionary: session.dictionary } : {}),
          cleanup: session.cleanup,
          ...(session.cleanupModel
            ? { cleanupModel: session.cleanupModel }
            : {}),
        })
        .then(
          (result) => {
            if (current.current !== session) return
            session.insertion.update(result.text, "")
            close(session, "confirm")
          },
          () => {
            // Fail open to the already-recognized transcript if cleanup fails.
            if (current.current !== session) return
            close(session, "confirm")
          },
        )
    },
    [close],
  )

  const cancel = useCallback(
    (outcome: "discard" | "detach" = "discard") => {
      const session = current.current
      if (!session) return
      close(session, outcome)
      if (session.transport === "browser") {
        session.browserCapture?.cancel()
        return
      }
      if (!voice) return
      void voice.cancel(session.id).catch((cause: unknown) => {
        if (outcome === "discard" && !current.current)
          setError({ message: errorMessage(cause) })
      })
    },
    [close, voice],
  )

  useLayoutEffect(() => {
    if (phase === undefined && restoreFocus.current) {
      restoreFocus.current = false
      editor.current?.focus()
    }
  }, [editor, phase])
  useEffect(() => () => cancel("detach"), [cancel])
  useLayoutEffect(() => {
    const element = surface.current
    if (!active || !element) return
    // Workspace tabs keep their editors mounted while hidden.
    const visibility = new ResizeObserver(() => {
      if (!element.checkVisibility()) cancel("detach")
    })
    visibility.observe(element)
    return () => visibility.disconnect()
  }, [active, cancel, surface])

  const start = useCallback(() => {
    if (
      !available ||
      disabled ||
      current.current ||
      document.querySelector("[data-dictating]")
    )
      return
    const prefs = usePreferencesStore.getState()
    const backend = prefs.dictationBackend
    if (backend === "apple" && !voice) return
    if (!voice && !isBrowserAudioCaptureSupported()) return

    const insertion = editor.current?.beginDictation(() => cancel("detach"))
    if (!insertion) return
    editor.current?.focus()
    const id = crypto.randomUUID()
    const transport: "native" | "browser" = voice ? "native" : "browser"

    const session: Recording = {
      id,
      transport,
      backend,
      locale: prefs.dictationLanguage,
      localModel: prefs.dictationLocalModel,
      providerTarget: prefs.dictationProviderTarget,
      customEndpoint: prefs.dictationCustomEndpoint,
      customModel: prefs.dictationCustomModel,
      cleanup: prefs.dictationCleanup,
      cleanupModel: prefs.dictationCleanupModel,
      dictionary: prefs.dictationDictionary,
      apiBase: resolvedApiBase,
      cwd,
      contextualStrings: insertion.contextualStrings,
      finalText: "",
      insertion,
      finishing: false,
      pendingRpc: false,
      unsubscribe: () => {},
    }

    if (voice) {
      session.unsubscribe = voice.onEvent((event: VoiceDictationEvent) => {
        if (current.current !== session || event.sessionId !== id) return
        switch (event.type) {
          case "state":
            if (event.state === "idle") {
              if (session.pendingRpc) return
              if (
                session.backend === "apple" &&
                (session.cleanup || session.dictionary.trim() !== "") &&
                session.finalText.trim() !== ""
              ) {
                cleanupAppleTranscript(session)
                return
              }
              close(session, "confirm")
            } else if (!session.finishing) {
              setPhase(event.state)
            }
            break
          case "level":
            meter.current?.(event.level)
            break
          case "transcript":
            session.finalText = event.finalText
            insertion.update(event.finalText, event.volatileText)
            break
          case "audio":
            session.finishing = true
            session.pendingRpc = true
            setPhase("stopping")
            transcribeAudio(session, event.wavBase64, "audio/wav")
            break
          case "error":
            close(session, "confirm")
            if (event.code === "microphone_denied")
              setError({
                message: translate(
                  "Allow Yakitori Speech to use the microphone in System Settings.",
                ),
                pane: "microphone",
              })
            else if (event.code === "speech_denied")
              setError({
                message: translate(
                  "Allow speech recognition for Yakitori Speech in System Settings.",
                ),
                pane: "speech",
              })
            else if (event.code === "locale_unavailable")
              setError({
                message: translate(
                  "On-device dictation is unavailable for this language.",
                ),
              })
            else setError({ message: event.message })
            break
        }
      })
    }

    current.current = session
    setError(undefined)
    setPhase("starting")

    if (!voice) {
      void startBrowserAudioCapture((level) => {
        if (current.current === session) meter.current?.(level)
      }).then(
        (capture) => {
          if (current.current !== session) {
            capture.cancel()
            return
          }
          session.browserCapture = capture
          if (!session.finishing) setPhase("recording")
        },
        (cause: unknown) => {
          if (current.current !== session) return
          close(session, "discard")
          const denied =
            cause instanceof DOMException && cause.name === "NotAllowedError"
          setError({
            message: denied
              ? translate(
                  "Allow microphone access in your browser to use dictation.",
                )
              : errorMessage(cause),
          })
        },
      )
      return
    }

    if (backend === "apple") {
      // Merge prefetched project/dictionary keyterms synchronously so voice.start
      // fires immediately with zero RPC startup latency.
      const contextualStrings = mergeContextualStrings(
        insertion.contextualStrings,
        cachedKeyterms.current,
      )
      session.contextualStrings = contextualStrings
      void voice
        .start({
          sessionId: id,
          locale: session.locale,
          mode: "apple",
          contextualStrings,
        })
        .catch((cause: unknown) => {
          if (current.current !== session) return
          close(session, "discard")
          setError({ message: errorMessage(cause) })
        })
      return
    }

    void voice
      .start({
        sessionId: id,
        locale: session.locale,
        mode: "capture",
      })
      .catch((cause: unknown) => {
        if (current.current !== session) return
        close(session, "discard")
        setError({ message: errorMessage(cause) })
      })
  }, [
    available,
    cancel,
    cleanupAppleTranscript,
    close,
    cwd,
    disabled,
    editor,
    resolvedApiBase,
    transcribeAudio,
    voice,
  ])

  const finish = useCallback(() => {
    const session = current.current
    if (!session || session.finishing || phase !== "recording") return
    session.finishing = true
    setPhase("stopping")
    if (session.transport === "browser") {
      const capture = session.browserCapture
      if (!capture) {
        close(session, "discard")
        return
      }
      session.pendingRpc = true
      void capture.stop().then(
        ({ wavBase64 }) => {
          if (current.current !== session) return
          transcribeAudio(session, wavBase64, "audio/wav")
        },
        (cause: unknown) => {
          if (current.current !== session) return
          close(session, "discard")
          setError({ message: errorMessage(cause) })
        },
      )
      return
    }
    if (!voice) return
    void voice.stop(session.id).catch((cause: unknown) => {
      if (current.current !== session) return
      close(session, "confirm")
      setError({ message: errorMessage(cause) })
      void voice
        .cancel(session.id)
        .catch((error: unknown) => setError({ message: errorMessage(error) }))
    })
  }, [close, phase, transcribeAudio, voice])

  useEffect(() => {
    if (!available) return
    const keydown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229)
        return
      if (event.key === "Enter" && event.repeat && heldDictationEnter.current) {
        event.preventDefault()
        event.stopPropagation()
        return
      }
      const target = event.target instanceof Element ? event.target : null
      const modal = document.querySelector(
        'dialog[open], [role="dialog"][aria-modal="true"]',
      )
      if (modal && !modal.contains(surface.current)) return
      if (
        event.metaKey &&
        event.shiftKey &&
        !event.altKey &&
        !event.ctrlKey &&
        event.code === "KeyM"
      ) {
        const targetSurface =
          document.querySelector("[data-dictating]") ??
          target?.closest("[data-dictation-surface]") ??
          target
            ?.closest("[data-side-chat-id]")
            ?.querySelector("[data-composer-surface]") ??
          Array.from(
            document.querySelectorAll<HTMLElement>("[data-composer-surface]"),
          ).find((element) => element.checkVisibility())
        if (targetSurface !== surface.current) return
        event.preventDefault()
        event.stopPropagation()
        if (!event.repeat) {
          if (current.current) finish()
          else start()
        }
        return
      }
      if (
        !current.current ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey
      )
        return
      if (event.key !== "Escape" && event.key !== "Enter") return
      if (
        event.key === "Enter" &&
        target &&
        target !== document.body &&
        !surface.current?.contains(target)
      )
        return
      // Both actions return focus to the editor while Enter can still repeat.
      if (event.key === "Enter") heldDictationEnter.current = true
      // Keep native button activation for keyboard cancellation.
      if (event.key === "Enter" && target?.closest("[data-dictation-cancel]"))
        return
      event.preventDefault()
      event.stopPropagation()
      if (!event.repeat) {
        if (event.key === "Escape") cancel()
        else finish()
      }
    }
    const keyup = (event: KeyboardEvent) => {
      if (event.key === "Enter") heldDictationEnter.current = false
    }
    window.addEventListener("keydown", keydown, true)
    window.addEventListener("keyup", keyup, true)
    return () => {
      window.removeEventListener("keydown", keydown, true)
      window.removeEventListener("keyup", keyup, true)
    }
  }, [available, cancel, finish, start, surface])

  return {
    available,
    phase,
    error,
    clearError,
    start,
    finish,
    cancel,
    meter,
    openSettings() {
      if (error?.pane) {
        const pane = error.pane
        setError(undefined)
        void voice
          ?.openPrivacySettings(pane)
          .catch((cause: unknown) => setError({ message: errorMessage(cause) }))
      }
    },
  }
}
