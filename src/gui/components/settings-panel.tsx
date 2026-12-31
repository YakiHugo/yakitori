import { useTranslation } from "../i18n/use-translation.ts"
import { type ReactNode, useEffect, useState } from "react"
import type {
  DesktopRunControls,
  PowerState,
} from "../../protocol/desktop-activity.ts"
import {
  getNotificationPermission,
  type NotificationPermissionState,
  sendTestNotification,
} from "../completion-notifications.ts"
import type { Message } from "../i18n/messages.ts"
import {
  type Preferences,
  usePreferencesStore,
} from "../store/preferences-store.ts"
import { AppUpdateSettings } from "./app-update-settings.tsx"
import { Select } from "./ui/select.tsx"
import "../styles/settings.css"

export function usePreferenceSettings() {
  const preferences = usePreferencesStore()
  const [saveFailed, setSaveFailed] = useState(false)
  const update = (patch: Partial<Preferences>) => {
    void preferences.updatePreferences(patch).then(
      () => {
        setSaveFailed(false)
      },
      () => {
        setSaveFailed(true)
      },
    )
  }
  return { preferences, saveFailed, update }
}

export function GeneralSettingsSection() {
  const { t } = useTranslation()
  const { preferences, saveFailed, update } = usePreferenceSettings()
  return (
    <>
      <div className="settings-group">
        <SettingRow title={t("Language")}>
          <Select
            aria-label={t("Language")}
            value={preferences.language}
            onValueChange={(language) => update({ language })}
            options={[
              { value: "system", label: t("System") },
              { value: "en", label: "English" },
              { value: "zh-CN", label: "简体中文" },
            ]}
          />
        </SettingRow>
        {window.yakitoriDesktop?.voice && (
          <SettingRow title={t("Dictation language")}>
            <Select
              aria-label={t("Dictation language")}
              value={preferences.dictationLanguage}
              onValueChange={(dictationLanguage) =>
                update({ dictationLanguage })
              }
              options={[
                { value: "system", label: t("System") },
                { value: "zh-CN", label: "简体中文" },
                { value: "en-US", label: "English" },
              ]}
            />
          </SettingRow>
        )}
        <SettingRow title={t("Appearance")}>
          <Select
            aria-label={t("Appearance")}
            value={preferences.appearance}
            onValueChange={(appearance) => update({ appearance })}
            options={[
              { value: "light", label: t("Light") },
              { value: "dark", label: t("Dark") },
              { value: "system", label: t("System") },
            ]}
          />
        </SettingRow>
        <SettingRow
          title={t("Send messages with")}
          description={
            preferences.sendShortcut === "enter"
              ? t(
                  "Applies to conversations and side chats. Use Shift + Enter to add a new line.",
                )
              : t(
                  "Applies to conversations and side chats. Enter adds a new line. ⌘ / Ctrl + Enter sends your message.",
                )
          }
        >
          <Select
            aria-label={t("Send messages with")}
            value={preferences.sendShortcut}
            onValueChange={(sendShortcut) => update({ sendShortcut })}
            options={[
              { value: "enter", label: "Enter" },
              { value: "mod-enter", label: "⌘ / Ctrl + Enter" },
            ]}
          />
        </SettingRow>
        <SwitchRow
          title={t("Developer tools")}
          description={t(
            "Browse and edit project files and review Git changes. You can always preview files from chat.",
          )}
          checked={preferences.developerTools}
          onChange={(developerTools) => update({ developerTools })}
        />
      </div>
      {window.yakitoriDesktop?.runControls && (
        <DesktopSettings
          controls={window.yakitoriDesktop.runControls}
          mac={window.yakitoriDesktop.platform === "darwin"}
          preferences={preferences}
          update={update}
        />
      )}
      <h3 className="settings-section-heading">{t("Conversation actions")}</h3>
      <div className="settings-group">
        <SwitchRow
          title={t("Confirm before deleting conversations")}
          description={t(
            "Includes side chats. We always ask before stopping tasks, discarding drafts or deleting attached side chats.",
          )}
          checked={preferences.confirmDelete}
          onChange={(confirmDelete) => update({ confirmDelete })}
        />
        <SwitchRow
          title={t("Confirm before archiving a conversation")}
          description={t(
            "Archived conversations can be restored. We always ask before archiving in bulk.",
          )}
          checked={preferences.confirmArchive}
          onChange={(confirmArchive) => update({ confirmArchive })}
        />
      </div>
      <AppUpdateSettings />
      {saveFailed && (
        <p role="alert" className="text-sm text-destructive">
          {t("Your preferences could not be saved. Check available storage.")}
        </p>
      )}
    </>
  )
}

export function SwitchRow({
  title,
  description,
  checked,
  disabled,
  onChange,
}: Readonly<{
  title: string
  description?: string
  checked: boolean
  disabled?: boolean
  onChange(value: boolean): void
}>) {
  return (
    <SettingRow title={title} description={description}>
      <input
        type="checkbox"
        role="switch"
        aria-label={title}
        aria-checked={checked}
        checked={checked}
        disabled={disabled}
        className="settings-switch"
        onChange={(event) => onChange(event.target.checked)}
      />
    </SettingRow>
  )
}

function DesktopSettings({
  controls,
  mac,
  preferences,
  update,
}: Readonly<{
  controls: DesktopRunControls
  mac: boolean
  preferences: Preferences
  update(patch: Partial<Preferences>): void
}>) {
  const { t } = useTranslation()
  const [power, setPower] = useState<PowerState>()
  useEffect(() => {
    let initial = true
    const off = controls.onPowerState((value) => {
      initial = false
      setPower(value)
    })
    void controls.powerState().then(
      (value) => {
        if (initial) setPower(value)
      },
      () => {
        if (initial) setPower("unavailable")
      },
    )
    return () => {
      initial = false
      off()
    }
  }, [controls])
  return (
    <>
      <div className="settings-section-heading">
        <h3>{t("Desktop controls")}</h3>
        <span role="status" data-power={power}>
          {power === "awake"
            ? t("Preventing sleep")
            : power === "idle"
              ? t("Idle sleep allowed")
              : power && t("Sleep prevention unavailable")}
        </span>
      </div>
      <div className="settings-group">
        <SwitchRow
          title={t("Keep awake while tasks run")}
          description={t(
            "The display can turn off. Allow sleep when tasks finish or all are waiting for you.",
          )}
          checked={preferences.keepAwake}
          onChange={(keepAwake) => update({ keepAwake })}
        />
        <SettingRow
          title={t("Confirm before quitting")}
          description={
            mac
              ? t(
                  "Closing the window keeps tasks running. Click the Dock icon to return.",
                )
              : t("Tasks waiting for you also count as unfinished.")
          }
        >
          <Select
            aria-label={t("Confirm before quitting")}
            value={preferences.confirmQuit}
            onValueChange={(confirmQuit) => update({ confirmQuit })}
            options={[
              { value: "active", label: t("With unfinished tasks") },
              { value: "always", label: t("Always") },
              { value: "never", label: t("Never") },
            ]}
          />
        </SettingRow>
        {mac && (
          <SettingRow
            title={t("Quit shortcut")}
            description={t(
              "Choose how to trigger ⌘Q. The confirmation rule above still applies.",
            )}
          >
            <Select
              aria-label={t("Quit shortcut")}
              value={preferences.quitShortcut}
              onValueChange={(quitShortcut) => update({ quitShortcut })}
              options={[
                { value: "single", label: t("Press once") },
                { value: "hold", label: t("Press and hold") },
                { value: "double", label: t("Press twice") },
              ]}
            />
          </SettingRow>
        )}
      </div>
    </>
  )
}

export function NotificationSettingsSection() {
  const { t } = useTranslation()
  const { preferences, saveFailed, update } = usePreferenceSettings()
  const disabled = preferences.notificationMode === "off"
  return (
    <>
      <div className="settings-group">
        <SettingRow title={t("Send notifications")}>
          <Select
            aria-label={t("Send notifications")}
            value={preferences.notificationMode}
            onValueChange={(notificationMode) => update({ notificationMode })}
            options={[
              { value: "unfocused", label: t("When away") },
              { value: "always", label: t("Always") },
              { value: "off", label: t("Never") },
            ]}
          />
        </SettingRow>
        <SwitchRow
          title={t("Notification sound")}
          checked={preferences.notificationSound}
          disabled={disabled}
          onChange={(notificationSound) => update({ notificationSound })}
        />
        <SwitchRow
          title={t("Show notification previews")}
          description={t(
            "Conversation titles and message details may appear on your lock screen.",
          )}
          checked={preferences.notificationPreviews}
          disabled={disabled}
          onChange={(notificationPreviews) => update({ notificationPreviews })}
        />
      </div>
      <p className="settings-hint">
        {t(
          "“When away” sends notifications only while the app window is not in focus.",
        )}
      </p>
      <div className="settings-group">
        <SwitchRow
          title={t("New replies")}
          checked={preferences.notificationReplies}
          disabled={disabled}
          onChange={(notificationReplies) => update({ notificationReplies })}
        />
        <SwitchRow
          title={t("Approval and input requests")}
          checked={preferences.notificationRequests}
          disabled={disabled}
          onChange={(notificationRequests) => update({ notificationRequests })}
        />
        <SwitchRow
          title={t("Execution failures")}
          checked={preferences.notificationFailures}
          disabled={disabled}
          onChange={(notificationFailures) => update({ notificationFailures })}
        />
      </div>
      {window.yakitoriDesktop?.dock && (
        <div className="settings-group">
          <SettingRow
            title={t("Dock icon badge")}
            description={t(
              "Show the number of sessions that need attention on the Dock icon.",
            )}
          >
            <input
              type="checkbox"
              role="switch"
              aria-checked={preferences.dockBadge}
              aria-label={t("Dock icon badge")}
              className="settings-switch"
              checked={preferences.dockBadge}
              onChange={(event) => update({ dockBadge: event.target.checked })}
            />
          </SettingRow>
          <SettingRow
            title={t("Bounce Dock icon when waiting")}
            description={t(
              "Bounce the Dock icon if a session waits for approval or input for 30 minutes while the app is not in focus.",
            )}
          >
            <input
              type="checkbox"
              role="switch"
              aria-checked={preferences.dockBounce}
              aria-label={t("Bounce Dock icon when waiting")}
              className="settings-switch"
              checked={preferences.dockBounce}
              onChange={(event) => update({ dockBounce: event.target.checked })}
            />
          </SettingRow>
        </div>
      )}
      <NotificationCheck />
      {saveFailed && (
        <p role="alert" className="text-sm text-destructive">
          {t("Your preferences could not be saved. Check available storage.")}
        </p>
      )}
    </>
  )
}

function NotificationCheck() {
  const { t } = useTranslation()
  const [permission, setPermission] = useState<NotificationPermissionState>()
  const [testing, setTesting] = useState(false)
  const [message, setMessage] = useState<Message>()
  useEffect(() => {
    let current = true
    const refresh = () => {
      void getNotificationPermission().then(
        (value) => {
          if (current) setPermission(value)
        },
        () => {
          if (current) setMessage("Could not check notification availability.")
        },
      )
    }
    refresh()
    window.addEventListener("focus", refresh)
    return () => {
      current = false
      window.removeEventListener("focus", refresh)
    }
  }, [])
  return (
    <div className="settings-notification-check">
      <p>
        {permission === "unsupported"
          ? t("System notifications are unavailable in this environment.")
          : permission === "denied"
            ? t(
                "Notifications are blocked. Allow them in your browser’s site settings.",
              )
            : window.yakitoriDesktop?.notifications
              ? t(
                  "Delivery follows your system notification and Focus settings.",
                )
              : permission === "default"
                ? t("Send a test to allow notifications in this browser.")
                : t("Browser notifications are enabled.")}
      </p>
      <button
        type="button"
        disabled={
          testing || permission === "unsupported" || permission === "denied"
        }
        onClick={async () => {
          setTesting(true)
          const result = await sendTestNotification()
          setMessage(
            result === "sent"
              ? "Test notification sent. If it does not appear, check your system notification settings."
              : result === "denied"
                ? "Permission was not granted. Allow notifications in your browser’s site settings."
                : result === "unsupported"
                  ? "System notifications are unavailable in this environment."
                  : "The test notification could not be sent.",
          )
          if (result === "denied") setPermission("denied")
          if (result === "sent") setPermission("granted")
          if (result === "unsupported") setPermission("unsupported")
          setTesting(false)
        }}
      >
        {testing ? t("Sending…") : t("Send test notification")}
      </button>
      {message && <p role="status">{t(message)}</p>}
    </div>
  )
}

export function SettingRow({
  title,
  description,
  children,
}: Readonly<{
  title: string
  description?: string | undefined
  children: ReactNode
}>) {
  return (
    <div className="settings-row">
      <div>
        <h4>{title}</h4>
        {description ? <p>{description}</p> : null}
      </div>
      {children}
    </div>
  )
}
