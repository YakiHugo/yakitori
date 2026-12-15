import {
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react"
import type { VoiceDictationEvent } from "../../protocol/voice-dictation.ts"
import { translate } from "../i18n/use-translation.ts"
import { usePreferencesStore } from "../store/preferences-store.ts"

export type DictationFinish = "confirm" | "discard" | "detach"
export type DictationInsertion = Readonly<{
  contextualStrings: readonly string[]
  update(final: string, volatile: string): void
  finish(outcome: DictationFinish): void
}>

type DictationTarget = Readonly<{
  focus(): void
  beginDictation(onInvalidated: () => void): DictationInsertion | undefined
}>

type PrivacyPane = "microphone" | "speech"
type Recording = {
  id: string
  insertion: DictationInsertion
  unsubscribe(): void
  finishing: boolean
}

export function useDictation(
  editor: RefObject<DictationTarget | null>,
  surface: RefObject<HTMLElement | null>,
  disabled: boolean,
) {
  const voice = window.yakitoriDesktop?.voice
  const current = useRef<Recording | undefined>(undefined)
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
  const cancel = useCallback(
    (outcome: "discard" | "detach" = "discard") => {
      const session = current.current
      if (!session || !voice) return
      close(session, outcome)
      void voice.cancel(session.id).catch((cause: unknown) => {
        if (outcome === "discard" && !current.current)
          setError({ message: String(cause) })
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
      !voice ||
      disabled ||
      current.current ||
      document.querySelector("[data-dictating]")
    )
      return
    const insertion = editor.current?.beginDictation(() => cancel("detach"))
    if (!insertion) return
    editor.current?.focus()
    const id = crypto.randomUUID()
    const session: Recording = {
      id,
      insertion,
      finishing: false,
      unsubscribe: voice.onEvent((event: VoiceDictationEvent) => {
        if (current.current !== session || event.sessionId !== id) return
        switch (event.type) {
          case "state":
            if (event.state === "idle") close(session, "confirm")
            else if (!session.finishing) setPhase(event.state)
            break
          case "level":
            meter.current?.(event.level)
            break
          case "transcript":
            insertion.update(event.finalText, event.volatileText)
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
      }),
    }
    current.current = session
    setError(undefined)
    setPhase("starting")
    void voice
      .start({
        sessionId: id,
        locale: usePreferencesStore.getState().dictationLanguage,
        contextualStrings: insertion.contextualStrings,
      })
      .catch((cause: unknown) => {
        if (current.current !== session) return
        close(session, "discard")
        setError({ message: String(cause) })
      })
  }, [cancel, close, disabled, editor, voice])

  const finish = useCallback(() => {
    const session = current.current
    if (!voice || !session || session.finishing || phase !== "recording") return
    session.finishing = true
    setPhase("stopping")
    void voice.stop(session.id).catch((cause: unknown) => {
      if (current.current !== session) return
      close(session, "confirm")
      setError({ message: String(cause) })
      void voice
        .cancel(session.id)
        .catch((error: unknown) => setError({ message: String(error) }))
    })
  }, [close, phase, voice])

  useEffect(() => {
    if (!voice) return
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
  }, [cancel, finish, start, surface, voice])

  return {
    available: !!voice,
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
          .catch((cause: unknown) => setError({ message: String(cause) }))
      }
    },
  }
}
