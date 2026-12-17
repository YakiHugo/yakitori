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
  useUiOverlayStore,
} from "../../src/gui/store/renderer-stores.ts"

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
      .updatePreferences({ appearance: "dark" })
    await usePreferencesStore.getState().updatePreferences({
      language: "zh-CN",
      dictationLanguage: "en-US",
      sendShortcut: "mod-enter",
      notificationMode: "always",
      notificationSound: false,
    })

    const saved = {
      language: "zh-CN",
      dictationLanguage: "en-US",
      appearance: "dark",
      sendShortcut: "mod-enter",
      notificationMode: "always",
      notificationSound: false,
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
      language: "system",
      dictationLanguage: "system",
      appearance: "light",
      sendShortcut: "enter",
      notificationMode: "unfocused",
      notificationSound: true,
    })
  })

  it("validates saved fields individually and ignores unrelated fields", () => {
    expect(
      normalizePreferences({
        language: "fr",
        dictationLanguage: "invalid",
        appearance: "system",
        sendShortcut: "space",
        notificationMode: "off",
        notificationSound: "false",
        unrelated: true,
      }),
    ).toEqual({
      language: "system",
      dictationLanguage: "system",
      appearance: "system",
      sendShortcut: "enter",
      notificationMode: "off",
      notificationSound: true,
    })

    expect(
      normalizePreferences({
        appearance: false,
        send_shortcut: "mod-enter",
        notification_mode: "sometimes",
        notification_sound: false,
      }),
    ).toEqual({
      language: "system",
      dictationLanguage: "system",
      appearance: "light",
      sendShortcut: "mod-enter",
      notificationMode: "unfocused",
      notificationSound: false,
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
  it("uses a dedicated navigation surface and returns to the app", async () => {
    const closeSettings = vi.fn()
    useUiOverlayStore.setState({ settingsSection: "general", closeSettings })
    render(<SettingsPage />)

    expect(
      screen.getByRole("complementary", { name: "Settings navigation" }),
    ).toBeDefined()
    const nav = screen.getByRole("navigation", { name: "Settings sections" })
    expect(nav.textContent).toContain("Preferences")
    expect(nav.textContent).toContain("Execution")
    expect(nav.textContent).toContain("Accounts & usage")
    expect(nav.textContent).toContain("Diagnostics")

    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: "Back to app" }))
    expect(closeSettings).toHaveBeenCalledOnce()
  })

  it("saves changes from general and notification controls", async () => {
    vi.stubGlobal("yakitoriDesktop", { voice: {} })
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

    await waitFor(() => {
      expect(savedPreferences).toEqual({
        language: "system",
        dictationLanguage: "zh-CN",
        appearance: "system",
        sendShortcut: "mod-enter",
        notificationMode: "always",
        notificationSound: false,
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
      expect(savedPreferences.notificationMode).toBe("off")
    })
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
