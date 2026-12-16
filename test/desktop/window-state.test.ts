import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import {
  DEFAULT_WINDOW_SIZE,
  readWindowState,
  resolveInitialWindowBackgroundColor,
  resolveInitialWindowBounds,
  resolveMacTrafficLightPosition,
  writeWindowStateAtomic,
} from "../../src/desktop/window-state.ts"

describe("desktop window state", () => {
  it("persists and reloads bounds, maximized state, and theme atomically", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "yakitori-window-state-"))
    try {
      const filePath = path.join(dir, "window-state.json")
      expect(readWindowState(filePath)).toEqual({})

      const state = {
        bounds: { x: 120, y: 80, width: 1320, height: 840 },
        maximized: true,
        appearance: "dark" as const,
        resolvedDark: true,
      }
      writeWindowStateAtomic(filePath, state)
      expect(readWindowState(filePath)).toEqual(state)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("ignores corrupt JSON and invalid field values without failing startup", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "yakitori-window-state-"))
    try {
      const filePath = path.join(dir, "window-state.json")
      writeFileSync(filePath, "{broken")
      expect(readWindowState(filePath)).toEqual({})

      writeFileSync(
        filePath,
        JSON.stringify({
          bounds: { x: 0, y: 0, width: 200, height: 100 },
          maximized: "yes",
          appearance: "neon",
          resolvedDark: true,
        }),
      )
      expect(readWindowState(filePath)).toEqual({ resolvedDark: true })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("restores saved bounds when visible on a connected display and falls back when unplugged", () => {
    const primary = { x: 0, y: 25, width: 1512, height: 957 }
    const external = { x: 1512, y: 0, width: 2560, height: 1415 }

    expect(resolveInitialWindowBounds(undefined, [primary])).toEqual(
      DEFAULT_WINDOW_SIZE,
    )

    const onExternal = { x: 1700, y: 100, width: 1280, height: 860 }
    expect(resolveInitialWindowBounds(onExternal, [primary, external])).toEqual(
      onExternal,
    )

    // External monitor unplugged -> drop offscreen x/y and keep clamped size.
    expect(resolveInitialWindowBounds(onExternal, [primary])).toEqual({
      width: 1280,
      height: 860,
    })

    // Titlebar stuck above top edge -> reject coordinates.
    const aboveTop = { x: 100, y: -300, width: 1200, height: 800 }
    expect(resolveInitialWindowBounds(aboveTop, [primary])).toEqual({
      width: 1200,
      height: 800,
    })
  })

  it("picks transparent vibrancy background on macOS and theme-matched background elsewhere", () => {
    expect(resolveInitialWindowBackgroundColor("darwin", true)).toBe(
      "#00000000",
    )
    expect(resolveInitialWindowBackgroundColor("darwin", false)).toBe(
      "#00000000",
    )
    expect(resolveInitialWindowBackgroundColor("linux", true)).toBe("#0a0a0a")
    expect(resolveInitialWindowBackgroundColor("linux", false)).toBe("#ffffff")
  })

  it("centers macOS traffic lights inside the 40pt titlebar across macOS releases", () => {
    expect(resolveMacTrafficLightPosition("24.5.0")).toEqual({ x: 14, y: 14 })
    expect(resolveMacTrafficLightPosition("25.6.0")).toEqual({ x: 14, y: 13 })
    expect(resolveMacTrafficLightPosition("unknown")).toEqual({ x: 14, y: 14 })
  })
})
