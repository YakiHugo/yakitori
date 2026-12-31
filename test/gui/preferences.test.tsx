// @vitest-environment happy-dom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react"
import { userEvent } from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { PreferencesEffects } from "../../src/gui/components/preferences-effects.tsx"
import { SettingsPage } from "../../src/gui/components/settings-page.tsx"
import {
  defaultPreferences,
  ensurePreferencesSync,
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
import { sidebarFixture } from "../support/renderer-state-fixture.ts"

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

describe("settings page", () => {
  it("saves the opt-out for showing message previews in notifications", async () => {
    const user = userEvent.setup()
    useUiOverlayStore.setState({ settingsSection: "notifications" })
    render(<SettingsPage />)
    await user.click(
      screen.getByRole("switch", { name: "Show notification previews" }),
    )
    await waitFor(() => expect(savedPreferences.notificationPreviews).toBe(false))
  })

  it("syncs Dock badge counts and waiting session IDs from sidebar attention state", async () => {
    const setAttention = vi.fn()
    vi.stubGlobal("yakitoriDesktop", { dock: { setAttention } })
    useSessionReadStore.setState({ readSeqs: {} })
    useSidebarStore.setState({
      deletingSessionIds: new Set(),
      ...sidebarFixture({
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
      }),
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
      ...sidebarFixture({}),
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
    expect(usePreferencesStore.getState().appearance).toBe("light")
    expect(savedPreferences.appearance).toBe("light")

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
