import { randomUUID } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import path from "node:path"

export type WindowAppearance = "system" | "light" | "dark"

export function isWindowAppearance(value: unknown): value is WindowAppearance {
  return value === "system" || value === "light" || value === "dark"
}

export const DEFAULT_WINDOW_SIZE = {
  width: 1440,
  height: 900,
} as const

export const MIN_WINDOW_SIZE = {
  width: 960,
  height: 600,
} as const

export type WindowBounds = Readonly<{
  x: number
  y: number
  width: number
  height: number
}>

export type DisplayWorkArea = Readonly<{
  x: number
  y: number
  width: number
  height: number
}>

export type PersistedWindowState = Readonly<{
  bounds?: WindowBounds
  maximized?: boolean
  appearance?: WindowAppearance
  resolvedDark?: boolean
}>

export function readWindowState(filePath: string): PersistedWindowState {
  if (!existsSync(filePath)) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(filePath, "utf8"))
  } catch {
    return {}
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return {}
  }
  const record = parsed as Record<string, unknown>
  const bounds = parseBounds(record.bounds)
  const maximized =
    typeof record.maximized === "boolean" ? record.maximized : undefined
  const appearance = isWindowAppearance(record.appearance)
    ? record.appearance
    : undefined
  const resolvedDark =
    typeof record.resolvedDark === "boolean" ? record.resolvedDark : undefined
  return {
    ...(bounds === undefined ? {} : { bounds }),
    ...(maximized === undefined ? {} : { maximized }),
    ...(appearance === undefined ? {} : { appearance }),
    ...(resolvedDark === undefined ? {} : { resolvedDark }),
  }
}

export function writeWindowStateAtomic(
  filePath: string,
  state: PersistedWindowState,
): void {
  const directory = path.dirname(filePath)
  mkdirSync(directory, { recursive: true })
  const temporary = `${filePath}.${process.pid}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, "utf8")
    renameSync(temporary, filePath)
  } finally {
    rmSync(temporary, { force: true })
  }
}

export function resolveInitialWindowBounds(
  saved: WindowBounds | undefined,
  displays: readonly DisplayWorkArea[],
): Readonly<{ x?: number; y?: number; width: number; height: number }> {
  if (saved === undefined) return { ...DEFAULT_WINDOW_SIZE }
  const width = Math.max(MIN_WINDOW_SIZE.width, Math.round(saved.width))
  const height = Math.max(MIN_WINDOW_SIZE.height, Math.round(saved.height))
  const candidate: WindowBounds = {
    x: Math.round(saved.x),
    y: Math.round(saved.y),
    width,
    height,
  }
  if (displays.length === 0) return candidate
  if (displays.some((display) => isWindowVisibleOnDisplay(candidate, display))) {
    return candidate
  }
  const primary = displays[0]
  if (!primary) return { ...DEFAULT_WINDOW_SIZE }
  return {
    width: Math.max(
      MIN_WINDOW_SIZE.width,
      Math.min(width, Math.round(primary.width)),
    ),
    height: Math.max(
      MIN_WINDOW_SIZE.height,
      Math.min(height, Math.round(primary.height)),
    ),
  }
}

export function resolveInitialWindowBackgroundColor(
  platform: NodeJS.Platform,
  resolvedDark: boolean,
): string {
  // macOS vibrancy requires a transparent window background; nativeTheme
  // controls whether the sidebar vibrancy material renders dark or light.
  if (platform === "darwin") return "#00000000"
  return resolvedDark ? "#0a0a0a" : "#ffffff"
}

export function resolveMacTrafficLightPosition(
  darwinRelease: string,
): Readonly<{ x: number; y: number }> {
  // Center the native window controls inside the 40pt `.window-titlebar`.
  // macOS 26 (Darwin 25+) enlarged traffic lights from 12pt to 14pt.
  const major = Number.parseInt(darwinRelease.split(".")[0] ?? "", 10)
  const buttonDiameter = Number.isFinite(major) && major >= 25 ? 14 : 12
  return { x: 14, y: (40 - buttonDiameter) / 2 }
}

function parseBounds(value: unknown): WindowBounds | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined
  }
  const record = value as Record<string, unknown>
  if (
    typeof record.x !== "number" ||
    !Number.isFinite(record.x) ||
    typeof record.y !== "number" ||
    !Number.isFinite(record.y) ||
    typeof record.width !== "number" ||
    !Number.isFinite(record.width) ||
    typeof record.height !== "number" ||
    !Number.isFinite(record.height) ||
    record.width < MIN_WINDOW_SIZE.width ||
    record.height < MIN_WINDOW_SIZE.height
  ) {
    return undefined
  }
  return {
    x: Math.round(record.x),
    y: Math.round(record.y),
    width: Math.round(record.width),
    height: Math.round(record.height),
  }
}

function isWindowVisibleOnDisplay(
  windowBounds: WindowBounds,
  display: DisplayWorkArea,
): boolean {
  const overlapWidth =
    Math.min(windowBounds.x + windowBounds.width, display.x + display.width) -
    Math.max(windowBounds.x, display.x)
  const overlapHeight =
    Math.min(windowBounds.y + windowBounds.height, display.y + display.height) -
    Math.max(windowBounds.y, display.y)
  const titlebarAccessible =
    windowBounds.y >= display.y - 40 &&
    windowBounds.y <= display.y + display.height - 60
  return overlapWidth >= 120 && overlapHeight >= 80 && titlebarAccessible
}
