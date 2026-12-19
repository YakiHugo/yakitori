// @vitest-environment happy-dom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react"
import { userEvent } from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { PreferencesEffects } from "../../src/gui/components/preferences-effects.tsx"
import { SettingsPage } from "../../src/gui/components/settings-page.tsx"
import {
  defaultPreferences,
  ensurePreferencesSync,
  normalizePreferences,
  type Preferences,
  setPreferencesPersistenceForTests,
  usePreferencesStore,
} from "../../src/gui/store/preferences-store.ts"
import {
  useSessionStore,
  useSidebarStore,
  useUiOverlayStore,
} from "../../src/gui/store/renderer-stores.ts"
import { useSessionReadStore } from "../../src/gui/store/session-read-store.ts"
import { allSessionsListKey } from "../../src/gui/store/sidebar-store.ts"

let savedPreferences: Preferences = defaultPreferences
let failNextWrite: Error | undefined

beforeEach(() => {
  savedPreferences = defaultPreferences
  failNextWrite = undefined
  setPreferencesPersistenceForTests({
    async read() {
      return savedPreferences
    },
    async write(_apiBase, next) {
      if (failNextWrite !== undefined) {
        const error = failNextWrite
        failNextWrite = undefined
        throw error
      }
      savedPreferences = next
      return savedPreferences
    },
  })
  usePreferencesStore.setState(defaultPreferences)
  document.documentElement.classList.remove("dark")
  vi.spyOn(navigator, "languages", "get").mockReturnValue(["en-US"])
})

afterEach(() => {
  setPreferencesPersistenceForTests(undefined)
  vi.unstubAllGlobals()
  cleanup()
  usePreferencesStore.setState(defaultPreferences)
  document.documentElement.classList.remove("dark")
  document.documentElement.lang = "en"
})

describe("saved preferences", () => {
  it("persists partial updates through backend storage and rehydrates them cleanly", async () => {
    await usePreferencesStore
      .getState()
      .updatePreferences({ appearance: "dark", developerTools: true })
    await usePreferencesStore.getState().updatePreferences({
      language: "zh-CN",
      dictationLanguage: "en-US",
      sendShortcut: "mod-enter",
      notificationMode: "always",
      notificationSound: false,
      dockBadge: false,
      dockBounce: false,
    })

    const saved = {
      ...defaultPreferences,
      developerTools: true,
      language: "zh-CN",
      dictationLanguage: "en-US",
      appearance: "dark",
      sendShortcut: "mod-enter",
      notificationMode: "always",
      notificationSound: false,
      dockBadge: false,
      dockBounce: false,
    }
    expect(usePreferencesStore.getState()).toMatchObject(saved)
    usePreferencesStore.setState(defaultPreferences)
    await expect(
      usePreferencesStore.getState().hydratePreferences(),
    ).resolves.toEqual(saved)
    expect(usePreferencesStore.getState()).toMatchObject(saved)
  })

  it.each([
    undefined,
    null,
    42,
    "dark",
    [],
  ])("uses defaults when backend payload has no valid preferences: %s", (raw) => {
    expect(normalizePreferences(raw)).toEqual({
      ...defaultPreferences,
      keepAwake: true,
      confirmQuit: "active",
      quitShortcut: "single",
      developerTools: false,
      confirmDelete: true,
      confirmArchive: false,
      language: "system",
      dictationLanguage: "system",
      appearance: "light",
      sendShortcut: "enter",
      notificationMode: "unfocused",
      notificationSound: true,
      dockBadge: true,
      dockBounce: true,
    })
  })

  it("validates saved fields individually and ignores unrelated fields", () => {
    expect(
      normalizePreferences({
        language: "fr",
        dictationLanguage: "invalid",
        appearance: "system",
        sendShortcut: "space",
        developerTools: "true",
        notificationMode: "off",
        notificationSound: "false",
        dockBadge: "yes",
        dockBounce: 0,
        unrelated: true,
      }),
    ).toEqual({
      ...defaultPreferences,
      language: "system",
      dictationLanguage: "system",
      appearance: "system",
      sendShortcut: "enter",
      developerTools: false,
      notificationMode: "off",
      notificationSound: true,
      dockBadge: true,
      dockBounce: true,
    })

    expect(
      normalizePreferences({
        appearance: false,
        send_shortcut: "mod-enter",
        developer_tools: true,
        notification_mode: "sometimes",
        notification_sound: false,
        dock_badge: false,
        dock_bounce: false,
      }),
    ).toEqual({
      ...defaultPreferences,
      language: "system",
      dictationLanguage: "system",
      appearance: "light",
      sendShortcut: "mod-enter",
      developerTools: true,
      notificationMode: "unfocused",
      notificationSound: false,
      dockBadge: false,
      dockBounce: false,
    })
  })

  it("does not publish an update when saving fails", async () => {
    await usePreferencesStore
      .getState()
      .updatePreferences({ appearance: "dark" })
    failNextWrite = new Error("Config write failed")

    await expect(
      usePreferencesStore.getState().updatePreferences({ appearance: "light" }),
    ).rejects.toThrow("Config write failed")
    expect(usePreferencesStore.getState().appearance).toBe("dark")
    expect(savedPreferences.appearance).toBe("dark")
  })
})

describe("interface language", () => {
  it("follows changes to supported system languages until the user overrides it", async () => {
    const setLocale = vi.fn()
    vi.stubGlobal("yakitoriDesktop", { setLocale })
    const languages = vi.spyOn(navigator, "languages", "get")
    languages.mockReturnValue(["fr-FR", "zh-Hans-CN", "en-US"])
    useUiOverlayStore.setState({ settingsSection: "general" })
    render(
      <>
        <PreferencesEffects />
        <SettingsPage />
      </>,
    )

    expect(screen.getByRole("region", { name: "通用设置" })).toBeDefined()
    expect(document.documentElement.lang).toBe("zh-CN")
    expect(setLocale).toHaveBeenLastCalledWith("zh-CN")

    act(() => {
      languages.mockReturnValue(["zh-TW", "en-US"])
      window.dispatchEvent(new Event("languagechange"))
    })
    expect(
      screen.getByRole("region", { name: "General settings" }),
    ).toBeDefined()
    expect(document.documentElement.lang).toBe("en")
    expect(setLocale).toHaveBeenLastCalledWith("en")

    await act(async () => {
      await usePreferencesStore
        .getState()
        .updatePreferences({ language: "zh-CN" })
    })
    window.dispatchEvent(new Event("languagechange"))
    expect(screen.getByRole("region", { name: "通用设置" })).toBeDefined()
    expect(document.documentElement.lang).toBe("zh-CN")
  })
})

describe("appearance", () => {
  it("applies explicit themes, notifies desktop host, and follows system changes only in system mode", async () => {
    const setAppearance = vi.fn()
    vi.stubGlobal("yakitoriDesktop", { setAppearance })
    const media = Object.assign(new EventTarget(), {
      matches: true,
      media: "(prefers-color-scheme: dark)",
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
    })
    vi.spyOn(window, "matchMedia").mockReturnValue(media)
    const { unmount } = render(<PreferencesEffects />)
    expect(document.documentElement.classList.contains("dark")).toBe(false)
    expect(setAppearance).toHaveBeenLastCalledWith("light", false)

    await act(async () => {
      await usePreferencesStore
        .getState()
        .updatePreferences({ appearance: "dark" })
    })
    expect(document.documentElement.classList.contains("dark")).toBe(true)
    expect(setAppearance).toHaveBeenLastCalledWith("dark", true)

    act(() => {
      media.matches = false
      media.dispatchEvent(new Event("change"))
    })
    expect(document.documentElement.classList.contains("dark")).toBe(true)

    await act(async () => {
      await usePreferencesStore
        .getState()
        .updatePreferences({ appearance: "system" })
    })
    expect(document.documentElement.classList.contains("dark")).toBe(false)
    expect(setAppearance).toHaveBeenLastCalledWith("system", false)

    act(() => {
      media.matches = true
      media.dispatchEvent(new Event("change"))
    })
    expect(document.documentElement.classList.contains("dark")).toBe(true)
    expect(setAppearance).toHaveBeenLastCalledWith("system", true)

    act(() => {
      media.matches = false
      media.dispatchEvent(new Event("change"))
    })
    expect(document.documentElement.classList.contains("dark")).toBe(false)

    unmount()
    media.matches = true
    media.dispatchEvent(new Event("change"))
    expect(document.documentElement.classList.contains("dark")).toBe(false)
  })
})

describe("settings page", () => {
  it("keeps conversation confirmations available without a desktop bridge", async () => {
    const user = userEvent.setup()
    useUiOverlayStore.setState({ settingsSection: "general" })
    render(<SettingsPage />)
    expect(screen.queryByText("Desktop controls")).toBeNull()
    await user.click(
      screen.getByRole("switch", {
        name: "Confirm before deleting conversations",
      }),
    )
    await user.click(
      screen.getByRole("switch", {
        name: "Confirm before archiving a conversation",
      }),
    )
    expect(savedPreferences).toMatchObject({
      confirmDelete: false,
      confirmArchive: true,
    })
  })

  it("shows live power status on desktop and persists the desktop controls", async () => {
    let publish: ((state: string) => void) | undefined
    const initial = Promise.withResolvers<string>()
    vi.stubGlobal("yakitoriDesktop", {
      platform: "darwin",
      runControls: {
        powerState: () => initial.promise,
        onPowerState: (listener: (state: string) => void) => {
          publish = listener
          return () => {
            publish = undefined
          }
        },
      },
    })
    const user = userEvent.setup()
    useUiOverlayStore.setState({ settingsSection: "general" })
    render(<SettingsPage />)
    await act(async () => {
      publish?.("awake")
      initial.resolve("idle")
    })
    expect(screen.getByText("Preventing sleep")).toBeDefined()
    await user.click(
      screen.getByRole("switch", { name: "Keep awake while tasks run" }),
    )
    await user.click(
      screen.getByRole("combobox", { name: "Confirm before quitting" }),
    )
    await user.click(screen.getByRole("option", { name: "Always" }))
    await user.click(screen.getByRole("combobox", { name: "Quit shortcut" }))
    await user.click(screen.getByRole("option", { name: "Press twice" }))
    expect(savedPreferences).toMatchObject({
      keepAwake: false,
      confirmQuit: "always",
      quitShortcut: "double",
    })
  })

  it("saves changes from general and notification controls", async () => {
    vi.stubGlobal("yakitoriDesktop", {
      voice: {},
      dock: { setAttention: vi.fn() },
    })
    const user = userEvent.setup()
    useUiOverlayStore.setState({ settingsSection: "general" })
    render(<SettingsPage />)

    expect(
      screen.getByText(
        "Applies to conversations and side chats. Use Shift + Enter to add a new line.",
      ),
    ).toBeDefined()
    await user.click(
      screen.getByRole("combobox", { name: "Dictation language" }),
    )
    await user.click(screen.getByRole("option", { name: "简体中文" }))
    await user.click(screen.getByRole("combobox", { name: "Appearance" }))
    await user.click(screen.getByRole("option", { name: "System" }))
    await user.click(
      screen.getByRole("combobox", { name: "Send messages with" }),
    )
    await user.click(screen.getByRole("option", { name: "⌘ / Ctrl + Enter" }))
    expect(
      screen.getByText(
        "Applies to conversations and side chats. Enter adds a new line. ⌘ / Ctrl + Enter sends your message.",
      ),
    ).toBeDefined()
    await user.click(screen.getByRole("button", { name: "Notifications" }))
    await user.click(
      screen.getByRole("combobox", { name: "When work finishes" }),
    )
    await user.click(screen.getByRole("option", { name: "Always" }))
    await user.click(screen.getByRole("switch", { name: "Notification sound" }))
    await user.click(screen.getByRole("switch", { name: "Dock icon badge" }))
    await user.click(
      screen.getByRole("switch", { name: "Bounce Dock icon when waiting" }),
    )

    await waitFor(() => {
      expect(savedPreferences).toEqual({
        ...defaultPreferences,
        language: "system",
        dictationLanguage: "zh-CN",
        appearance: "system",
        sendShortcut: "mod-enter",
        notificationMode: "always",
        notificationSound: false,
        dockBadge: false,
        dockBounce: false,
      })
    })

    await user.click(
      screen.getByRole("combobox", { name: "When work finishes" }),
    )
    await user.click(screen.getByRole("option", { name: "Never" }))
    await waitFor(() => {
      expect(
        screen.getByRole("switch", { name: "Notification sound" }),
      ).toHaveProperty("disabled", true)
      expect(
        screen.getByRole("switch", { name: "Dock icon badge" }),
      ).toHaveProperty("disabled", false)
      expect(
        screen.getByRole("switch", { name: "Bounce Dock icon when waiting" }),
      ).toHaveProperty("disabled", false)
      expect(savedPreferences.notificationMode).toBe("off")
    })
  })

  it("syncs Dock badge counts and waiting session IDs from sidebar attention state", async () => {
    const setAttention = vi.fn()
    vi.stubGlobal("yakitoriDesktop", { dock: { setAttention } })
    useSessionReadStore.setState({ readSeqs: {} })
    useSidebarStore.setState({
      deletingSessionIds: new Set(),
      sessionsByProject: {
        [allSessionsListKey]: {
          sessions: [
            {
              id: "sess_waiting",
              rolloutId: "r1",
              conversationId: "c1",
              seq: 4,
              createdAt: "2026-12-17T08:00:00Z",
              updatedAt: "2026-12-17T08:01:00Z",
              status: "waiting",
            },
            {
              id: "sess_unread",
              rolloutId: "r2",
              conversationId: "c2",
              seq: 6,
              latestCompletionSeq: 6,
              createdAt: "2026-12-17T08:00:00Z",
              updatedAt: "2026-12-17T08:02:00Z",
              status: "idle",
            },
            {
              id: "sess_failed",
              rolloutId: "r3",
              conversationId: "c3",
              seq: 5,
              createdAt: "2026-12-17T08:00:00Z",
              updatedAt: "2026-12-17T08:03:00Z",
              status: "failed",
            },
            {
              id: "sess_idle",
              rolloutId: "r4",
              conversationId: "c4",
              seq: 2,
              createdAt: "2026-12-17T08:00:00Z",
              updatedAt: "2026-12-17T08:04:00Z",
              status: "idle",
            },
          ],
          loading: false,
        },
      },
    })

    const { unmount } = render(<PreferencesEffects />)
    await waitFor(() => {
      expect(setAttention).toHaveBeenLastCalledWith({
        badgeCount: 3,
        waitingSessionIds: ["sess_waiting"],
      })
    })

    act(() => {
      useSessionReadStore.getState().markRead("sess_unread", "r2", 6)
    })
    await waitFor(() => {
      expect(setAttention).toHaveBeenLastCalledWith({
        badgeCount: 2,
        waitingSessionIds: ["sess_waiting"],
      })
    })

    act(() => {
      usePreferencesStore.setState({ dockBadge: false, dockBounce: false })
    })
    await waitFor(() => {
      expect(setAttention).toHaveBeenLastCalledWith({
        badgeCount: 0,
        waitingSessionIds: [],
      })
    })

    unmount()
    useSidebarStore.setState({
      sessionsByProject: {},
      deletingSessionIds: new Set(),
    })
    useSessionReadStore.setState({ readSeqs: {} })
  })

  it("shows a failed save without changing the selected preference and allows retry", async () => {
    const user = userEvent.setup()
    useUiOverlayStore.setState({ settingsSection: "general" })
    render(<SettingsPage />)
    failNextWrite = new Error("Config write failed")

    const appearance = screen.getByRole("combobox", { name: "Appearance" })
    await user.click(appearance)
    await user.click(screen.getByRole("option", { name: "Dark" }))
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain(
        "could not be saved",
      )
    })
    expect(appearance.textContent).toBe("Light")

    await user.click(appearance)
    await user.click(screen.getByRole("option", { name: "Dark" }))
    await waitFor(() => {
      expect(screen.queryByRole("alert")).toBeNull()
      expect(appearance.textContent).toBe("Dark")
      expect(savedPreferences.appearance).toBe("dark")
    })
  })

  it("shares an in-flight boot hydration with PreferencesEffects without dropping a slow read", async () => {
    let resolveRead!: (value: Preferences) => void
    const read = vi.fn(
      () =>
        new Promise<Preferences>((resolve) => {
          resolveRead = resolve
        }),
    )
    setPreferencesPersistenceForTests({
      read,
      async write(_apiBase, next) {
        return next
      },
    })
    const apiBase = useSessionStore.getState().apiBase
    const boot = ensurePreferencesSync(apiBase)
    expect(read).toHaveBeenCalledTimes(1)

    const { unmount } = render(<PreferencesEffects />)
    expect(read).toHaveBeenCalledTimes(1)

    await act(async () => {
      resolveRead({ ...defaultPreferences, appearance: "dark" })
      await boot.ready
    })
    expect(usePreferencesStore.getState().appearance).toBe("dark")
    unmount()
    boot.stop()
  })
})
