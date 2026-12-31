import type { VoiceDictationLocale } from "./voice-dictation.ts"

export const preferenceLanguages = ["system", "en", "zh-CN"] as const
export type PreferenceLanguage = (typeof preferenceLanguages)[number]

export const preferenceAppearances = ["light", "dark", "system"] as const
export type Appearance = (typeof preferenceAppearances)[number]

export const preferenceSendShortcuts = ["enter", "mod-enter"] as const
export type SendShortcut = (typeof preferenceSendShortcuts)[number]

export const preferenceNotificationModes = [
  "off",
  "unfocused",
  "always",
] as const
export type NotificationMode = (typeof preferenceNotificationModes)[number]

export type QuitConfirmation = "active" | "always" | "never"
export type QuitShortcut = "single" | "hold" | "double"
export const computerPictureSizes = {
  small: { width: 240, height: 150 },
  large: { width: 420, height: 300 },
} as const
export type ComputerPictureSize = keyof typeof computerPictureSizes

export function isQuitConfirmation(value: unknown): value is QuitConfirmation {
  return value === "active" || value === "always" || value === "never"
}

export function isQuitShortcut(value: unknown): value is QuitShortcut {
  return value === "single" || value === "hold" || value === "double"
}

export function isComputerPictureSize(
  value: unknown,
): value is ComputerPictureSize {
  return value === "small" || value === "large"
}

export type Preferences = Readonly<{
  language: PreferenceLanguage
  dictationLanguage: VoiceDictationLocale
  appearance: Appearance
  sendShortcut: SendShortcut
  developerTools: boolean
  notificationMode: NotificationMode
  notificationReplies: boolean
  notificationRequests: boolean
  notificationFailures: boolean
  notificationPreviews: boolean
  notificationSound: boolean
  dockBadge: boolean
  dockBounce: boolean
  keepAwake: boolean
  confirmQuit: QuitConfirmation
  quitShortcut: QuitShortcut
  confirmDelete: boolean
  confirmArchive: boolean
  computerPictureSize: ComputerPictureSize
  computerRecordingPointer: boolean
}>

export type TomlPreferences = Readonly<{
  language: PreferenceLanguage
  dictation_language: VoiceDictationLocale
  appearance: Appearance
  send_shortcut: SendShortcut
  developer_tools: boolean
  notification_mode: NotificationMode
  notification_replies: boolean
  notification_requests: boolean
  notification_failures: boolean
  notification_previews: boolean
  notification_sound: boolean
  dock_badge: boolean
  dock_bounce: boolean
  keep_awake: boolean
  confirm_quit: QuitConfirmation
  quit_shortcut: QuitShortcut
  confirm_delete: boolean
  confirm_archive: boolean
  computer_picture_size: ComputerPictureSize
  computer_recording_pointer: boolean
}>

export const defaultPreferences: Preferences = {
  language: "system",
  dictationLanguage: "system",
  appearance: "light",
  sendShortcut: "enter",
  developerTools: false,
  // Follow Codex's notification condition: only interrupt when unfocused.
  notificationMode: "unfocused",
  notificationReplies: true,
  notificationRequests: true,
  notificationFailures: true,
  notificationPreviews: true,
  notificationSound: true,
  dockBadge: true,
  dockBounce: true,
  keepAwake: true,
  confirmQuit: "active",
  quitShortcut: "single",
  confirmDelete: true,
  confirmArchive: false,
  computerPictureSize: "small",
  computerRecordingPointer: true,
}

export function isPreferenceLanguage(
  value: unknown,
): value is PreferenceLanguage {
  return value === "system" || value === "en" || value === "zh-CN"
}

export function isDictationLocale(
  value: unknown,
): value is VoiceDictationLocale {
  return value === "system" || value === "zh-CN" || value === "en-US"
}

export function isAppearance(value: unknown): value is Appearance {
  return value === "light" || value === "dark" || value === "system"
}

export function isSendShortcut(value: unknown): value is SendShortcut {
  return value === "enter" || value === "mod-enter"
}

export function isNotificationMode(value: unknown): value is NotificationMode {
  return value === "off" || value === "unfocused" || value === "always"
}

export function normalizePreferences(value: unknown): Preferences {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return defaultPreferences
  }
  const record = value as Record<string, unknown>
  const dictation = record.dictationLanguage ?? record.dictation_language
  const sendShortcut = record.sendShortcut ?? record.send_shortcut
  const developerTools = record.developerTools ?? record.developer_tools
  const notificationMode = record.notificationMode ?? record.notification_mode
  const notificationReplies =
    record.notificationReplies ?? record.notification_replies
  const notificationRequests =
    record.notificationRequests ?? record.notification_requests
  const notificationFailures =
    record.notificationFailures ?? record.notification_failures
  const notificationPreviews =
    record.notificationPreviews ?? record.notification_previews
  const notificationSound =
    record.notificationSound ?? record.notification_sound
  const dockBadge = record.dockBadge ?? record.dock_badge
  const dockBounce = record.dockBounce ?? record.dock_bounce
  const keepAwake = record.keepAwake ?? record.keep_awake
  const confirmQuit = record.confirmQuit ?? record.confirm_quit
  const quitShortcut = record.quitShortcut ?? record.quit_shortcut
  const confirmDelete = record.confirmDelete ?? record.confirm_delete
  const confirmArchive = record.confirmArchive ?? record.confirm_archive
  const computerPictureSize =
    record.computerPictureSize ?? record.computer_picture_size
  const computerRecordingPointer =
    record.computerRecordingPointer ?? record.computer_recording_pointer
  return {
    language: isPreferenceLanguage(record.language)
      ? record.language
      : defaultPreferences.language,
    dictationLanguage: isDictationLocale(dictation)
      ? dictation
      : defaultPreferences.dictationLanguage,
    appearance: isAppearance(record.appearance)
      ? record.appearance
      : defaultPreferences.appearance,
    sendShortcut: isSendShortcut(sendShortcut)
      ? sendShortcut
      : defaultPreferences.sendShortcut,
    developerTools:
      typeof developerTools === "boolean"
        ? developerTools
        : defaultPreferences.developerTools,
    notificationMode: isNotificationMode(notificationMode)
      ? notificationMode
      : defaultPreferences.notificationMode,
    notificationReplies:
      typeof notificationReplies === "boolean"
        ? notificationReplies
        : defaultPreferences.notificationReplies,
    notificationRequests:
      typeof notificationRequests === "boolean"
        ? notificationRequests
        : defaultPreferences.notificationRequests,
    notificationFailures:
      typeof notificationFailures === "boolean"
        ? notificationFailures
        : defaultPreferences.notificationFailures,
    notificationPreviews:
      typeof notificationPreviews === "boolean"
        ? notificationPreviews
        : defaultPreferences.notificationPreviews,
    notificationSound:
      typeof notificationSound === "boolean"
        ? notificationSound
        : defaultPreferences.notificationSound,
    dockBadge:
      typeof dockBadge === "boolean" ? dockBadge : defaultPreferences.dockBadge,
    dockBounce:
      typeof dockBounce === "boolean"
        ? dockBounce
        : defaultPreferences.dockBounce,
    keepAwake:
      typeof keepAwake === "boolean" ? keepAwake : defaultPreferences.keepAwake,
    confirmQuit: isQuitConfirmation(confirmQuit)
      ? confirmQuit
      : defaultPreferences.confirmQuit,
    quitShortcut: isQuitShortcut(quitShortcut)
      ? quitShortcut
      : defaultPreferences.quitShortcut,
    confirmDelete:
      typeof confirmDelete === "boolean"
        ? confirmDelete
        : defaultPreferences.confirmDelete,
    confirmArchive:
      typeof confirmArchive === "boolean"
        ? confirmArchive
        : defaultPreferences.confirmArchive,
    computerPictureSize: isComputerPictureSize(computerPictureSize)
      ? computerPictureSize
      : defaultPreferences.computerPictureSize,
    computerRecordingPointer:
      typeof computerRecordingPointer === "boolean"
        ? computerRecordingPointer
        : defaultPreferences.computerRecordingPointer,
  }
}

export function preferencesToToml(preferences: Preferences): TomlPreferences {
  return {
    language: preferences.language,
    dictation_language: preferences.dictationLanguage,
    appearance: preferences.appearance,
    send_shortcut: preferences.sendShortcut,
    developer_tools: preferences.developerTools,
    notification_mode: preferences.notificationMode,
    notification_replies: preferences.notificationReplies,
    notification_requests: preferences.notificationRequests,
    notification_failures: preferences.notificationFailures,
    notification_previews: preferences.notificationPreviews,
    notification_sound: preferences.notificationSound,
    dock_badge: preferences.dockBadge,
    dock_bounce: preferences.dockBounce,
    keep_awake: preferences.keepAwake,
    confirm_quit: preferences.confirmQuit,
    quit_shortcut: preferences.quitShortcut,
    confirm_delete: preferences.confirmDelete,
    confirm_archive: preferences.confirmArchive,
    computer_picture_size: preferences.computerPictureSize,
    computer_recording_pointer: preferences.computerRecordingPointer,
  }
}
