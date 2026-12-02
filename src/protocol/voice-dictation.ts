export type VoiceDictationLocale = "system" | "zh-CN" | "en-US"

export type VoiceDictationStart = Readonly<{
  sessionId: string
  locale: VoiceDictationLocale
  contextualStrings?: readonly string[]
}>

export type VoiceHelperEvent =
  | Readonly<{
      type: "state"
      state: "idle" | "starting" | "recording" | "stopping"
    }>
  | Readonly<{ type: "level"; level: number }>
  | Readonly<{ type: "transcript"; finalText: string; volatileText: string }>
  | Readonly<{
      type: "error"
      code:
        | "microphone_denied"
        | "speech_denied"
        | "locale_unavailable"
        | "recognition_failed"
        | "microphone_unavailable"
        | "invalid_command"
        | "helper_unavailable"
      message: string
    }>

export type VoiceDictationEvent = VoiceHelperEvent &
  Readonly<{ sessionId: string }>

export type VoiceDictationBridge = Readonly<{
  start(input: VoiceDictationStart): Promise<void>
  stop(sessionId: string): Promise<void>
  cancel(sessionId: string): Promise<void>
  openPrivacySettings(permission: "microphone" | "speech"): Promise<void>
  onEvent(listener: (event: VoiceDictationEvent) => void): () => void
}>
