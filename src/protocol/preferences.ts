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

export type Preferences = Readonly<{
  language: PreferenceLanguage
  dictationLanguage: VoiceDictationLocale
  appearance: Appearance
  sendShortcut: SendShortcut
  notificationMode: NotificationMode
  notificationSound: boolean
  dockBadge: boolean
  dockBounce: boolean
}>

export type TomlPreferences = Readonly<{
  language: PreferenceLanguage
  dictation_language: VoiceDictationLocale
  appearance: Appearance
  send_shortcut: SendShortcut
  notification_mode: NotificationMode
  notification_sound: boolean
  dock_badge: boolean
  dock_bounce: boolean
}>

export const defaultPreferences: Preferences = {
  language: "system",
  dictationLanguage: "system",
  appearance: "light",
  sendShortcut: "enter",
  // Follow Codex's notification condition: only interrupt when unfocused.
  notificationMode: "unfocused",
  notificationSound: true,
  dockBadge: true,
  dockBounce: true,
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
  const notificationMode = record.notificationMode ?? record.notification_mode
  const notificationSound =
    record.notificationSound ?? record.notification_sound
  const dockBadge = record.dockBadge ?? record.dock_badge
  const dockBounce = record.dockBounce ?? record.dock_bounce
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
    notificationMode: isNotificationMode(notificationMode)
      ? notificationMode
      : defaultPreferences.notificationMode,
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
  }
}

export function preferencesToToml(preferences: Preferences): TomlPreferences {
  return {
    language: preferences.language,
    dictation_language: preferences.dictationLanguage,
    appearance: preferences.appearance,
    send_shortcut: preferences.sendShortcut,
    notification_mode: preferences.notificationMode,
    notification_sound: preferences.notificationSound,
    dock_badge: preferences.dockBadge,
    dock_bounce: preferences.dockBounce,
  }
}
