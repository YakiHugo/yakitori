// @vitest-environment happy-dom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react"
import { userEvent } from "@testing-library/user-event"
import { afterEach, expect, it, vi } from "vitest"
import { AppUpdate } from "../../src/gui/components/app-update.tsx"
import { AppUpdateSettings } from "../../src/gui/components/app-update-settings.tsx"
import type {
  DesktopBuildInfo,
  DesktopUpdateBridge,
  DesktopUpdateRelease,
  DesktopUpdateState,
} from "../../src/protocol/desktop-update.ts"

const current: DesktopBuildInfo = {
  repository: "hugo/yakitori",
  version: "0.0.0",
  commit: "abcdef0123456789",
  dirty: false,
  builtAt: "2026-11-14T12:00:00Z",
  platform: "darwin",
  arch: "arm64",
}
const release: DesktopUpdateRelease = {
  commit: "123456789abcdef0",
}

function desktop(initial: DesktopUpdateState) {
  let listener: ((state: DesktopUpdateState) => void) | undefined
  const unsubscribe = vi.fn(() => {
    listener = undefined
  })
  const bridge = {
    getState: vi.fn(async () => initial),
    check: vi.fn(async () => {}),
    build: vi.fn(async () => {}),
    install: vi.fn(async () => {}),
    onState: vi.fn((next: (state: DesktopUpdateState) => void) => {
      listener = next
      return unsubscribe
    }),
  } satisfies DesktopUpdateBridge
  Object.defineProperty(window, "yakitoriDesktop", {
    configurable: true,
    value: { updates: bridge },
  })
  return {
    bridge,
    unsubscribe,
    emit(state: DesktopUpdateState) {
      act(() => listener?.(state))
    },
  }
}

afterEach(() => {
  cleanup()
  Object.defineProperty(window, "yakitoriDesktop", {
    configurable: true,
    value: undefined,
  })
})

it("keeps a newer desktop event when the initial snapshot arrives late", async () => {
  const { bridge, emit } = desktop({ phase: "idle", current })
  const snapshot = Promise.withResolvers<DesktopUpdateState>()
  bridge.getState.mockReturnValueOnce(snapshot.promise)
  render(<AppUpdate />)
  emit({ phase: "ready", current, release })
  await act(async () =>
    snapshot.resolve({ phase: "available", current, release }),
  )
  expect(screen.getByRole("button", { name: "Restart to update" })).toBeTruthy()
  expect(screen.queryByRole("button", { name: "Update available" })).toBeNull()
})

it("shows source revisions, warns before replacing a dirty build and builds on request", async () => {
  const user = userEvent.setup()
  const { bridge } = desktop({
    phase: "available",
    current: { ...current, dirty: true },
    release,
  })
  render(<AppUpdate />)
  await user.click(
    await screen.findByRole("button", { name: "Update available" }),
  )
  const dialog = screen.getByRole("dialog").textContent
  expect(dialog).toContain("abcdef0 · Uncommitted changes")
  expect(dialog).toContain("1234567")
  expect(screen.getByText(/Updating replaces this local build/)).toBeTruthy()
  await user.click(screen.getByRole("button", { name: "Build update" }))
  expect(bridge.build).toHaveBeenCalledOnce()
  expect(bridge.install).not.toHaveBeenCalled()
})

it("shows clean revisions without a replacement warning", async () => {
  const user = userEvent.setup()
  desktop({ phase: "available", current, release })
  render(<AppUpdate />)
  await user.click(
    await screen.findByRole("button", { name: "Update available" }),
  )
  expect(screen.getByRole("dialog").textContent).not.toContain(
    "Uncommitted changes",
  )
  expect(screen.queryByText(/Updating replaces this local build/)).toBeNull()
})

it("reports an indeterminate build in progress", async () => {
  const user = userEvent.setup()
  desktop({ phase: "building", current, release })
  render(<AppUpdate />)
  await user.click(
    await screen.findByRole("button", { name: "Building update" }),
  )
  expect(screen.getByRole("status").textContent).toBe("Building update…")
  expect(screen.getByRole("progressbar").hasAttribute("value")).toBe(false)
  expect(screen.queryByRole("button", { name: "Build update" })).toBeNull()
})

it("requires explicit restart confirmation and disables installation in progress", async () => {
  const user = userEvent.setup()
  const { bridge, emit } = desktop({ phase: "ready", current, release })
  render(<AppUpdate />)
  await user.click(
    await screen.findByRole("button", { name: "Restart to update" }),
  )
  expect(bridge.install).not.toHaveBeenCalled()
  await user.click(screen.getByRole("button", { name: "Restart and update" }))
  expect(bridge.install).toHaveBeenCalledOnce()
  emit({ phase: "installing", current, release })
  expect(
    (
      screen.getByRole("button", {
        name: "Installing update",
      }) as HTMLButtonElement
    ).disabled,
  ).toBe(true)
  expect(
    screen.queryByRole("button", { name: "Restart and update" }),
  ).toBeNull()
})

it.each([
  "check",
  "build",
  "install",
] as const)("retries a failed %s with its visible error", async (retry) => {
  const user = userEvent.setup()
  const { bridge } = desktop({
    phase: "error",
    current,
    release,
    message: "Connection interrupted",
    retry,
  })
  render(<AppUpdate />)
  await user.click(await screen.findByRole("button", { name: "Update failed" }))
  expect(screen.getByRole("alert").textContent).toBe("Connection interrupted")
  await user.click(screen.getByRole("button", { name: "Retry" }))
  expect(bridge[retry]).toHaveBeenCalledOnce()
})

it("shows rejected action requests and allows retrying the same operation", async () => {
  const user = userEvent.setup()
  const { bridge } = desktop({ phase: "available", current, release })
  bridge.build.mockRejectedValueOnce(new Error("Desktop connection lost"))
  render(<AppUpdate />)
  await user.click(
    await screen.findByRole("button", { name: "Update available" }),
  )
  await user.click(screen.getByRole("button", { name: "Build update" }))
  expect((await screen.findByRole("alert")).textContent).toBe(
    "Desktop connection lost",
  )
  await user.click(screen.getByRole("button", { name: "Retry" }))
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Build update" })).toBeTruthy(),
  )
  expect(bridge.build).toHaveBeenCalledTimes(2)
})

it("surfaces an initial bridge failure and reloads status on retry", async () => {
  const user = userEvent.setup()
  const { bridge } = desktop({ phase: "available", current, release })
  bridge.getState.mockRejectedValueOnce(new Error("Desktop unavailable"))
  render(<AppUpdate />)
  await user.click(await screen.findByRole("button", { name: "Update failed" }))
  expect(screen.getByRole("alert").textContent).toBe("Desktop unavailable")
  await user.click(screen.getByRole("button", { name: "Retry" }))
  expect(
    await screen.findByRole("button", { name: "Build update" }),
  ).toBeTruthy()
})

it("focuses the popover, restores focus on Escape, and dismisses outside", async () => {
  const user = userEvent.setup()
  desktop({ phase: "available", current, release })
  render(
    <>
      <AppUpdate />
      <button type="button">Outside</button>
    </>,
  )
  const trigger = await screen.findByRole("button", {
    name: "Update available",
  })
  await user.click(trigger)
  expect(document.activeElement).toBe(screen.getByRole("dialog"))
  await user.keyboard("{Escape}")
  expect(screen.queryByRole("dialog")).toBeNull()
  expect(document.activeElement).toBe(trigger)
  await user.click(trigger)
  await user.click(screen.getByRole("button", { name: "Outside" }))
  expect(screen.queryByRole("dialog")).toBeNull()
})

it("shows version details in settings and runs manual check, build, and install", async () => {
  const user = userEvent.setup()
  const { bridge, emit } = desktop({ phase: "idle", current })
  bridge.check.mockImplementationOnce(async () => {
    emit({ phase: "checking", current })
    emit({
      phase: "idle",
      current,
      checkedAt: "2026-11-14T12:30:00Z",
    })
  })
  render(<AppUpdateSettings />)
  expect(await screen.findByText("v0.0.0 · abcdef0")).toBeTruthy()
  await user.click(screen.getByRole("button", { name: "Check for updates" }))
  expect(bridge.check).toHaveBeenCalledOnce()
  expect(screen.getByRole("status").textContent).toContain("You’re up to date")

  emit({ phase: "available", current: { ...current, dirty: true }, release })
  expect(screen.getByText("1234567")).toBeTruthy()
  expect(screen.getByText(/Updating replaces this local build/)).toBeTruthy()
  await user.click(screen.getByRole("button", { name: "Build update" }))
  expect(bridge.build).toHaveBeenCalledOnce()

  emit({ phase: "ready", current, release })
  await user.click(screen.getByRole("button", { name: "Restart and update" }))
  expect(bridge.install).toHaveBeenCalledOnce()
})

it("shows unavailable state in settings without an update action button", async () => {
  desktop({
    phase: "unavailable",
    reason: "Updates are available in the installed macOS app.",
  })
  render(<AppUpdateSettings />)
  expect(
    await screen.findByText(
      "Updates are available in the installed macOS app.",
    ),
  ).toBeTruthy()
  expect(screen.queryByRole("button", { name: "Check for updates" })).toBeNull()
})

it("retries failed update checks from settings", async () => {
  const user = userEvent.setup()
  const { bridge } = desktop({
    phase: "error",
    current,
    message: "Network offline",
    retry: "check",
  })
  render(<AppUpdateSettings />)
  expect((await screen.findByRole("alert")).textContent).toBe("Network offline")
  await user.click(screen.getByRole("button", { name: "Retry" }))
  expect(bridge.check).toHaveBeenCalledOnce()
})
