import { app, type BrowserWindow, type IpcMainEvent } from "electron"
import type { DockAttentionUpdate } from "../protocol/completion-notifications.ts"

export const DOCK_BOUNCE_DELAY_MS = 30 * 60 * 1000

export function formatDockBadge(count: number): string {
  if (count <= 0) return ""
  return count > 99 ? "99+" : String(count)
}

function parseDockAttentionUpdate(
  input: unknown,
): DockAttentionUpdate | undefined {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return undefined
  }
  const record = input as Record<string, unknown>
  const { badgeCount, waitingSessionIds } = record
  if (
    typeof badgeCount !== "number" ||
    !Number.isInteger(badgeCount) ||
    badgeCount < 0
  ) {
    return undefined
  }
  if (!Array.isArray(waitingSessionIds)) return undefined
  const ids: string[] = []
  const seen = new Set<string>()
  for (const item of waitingSessionIds) {
    if (typeof item !== "string" || item.length === 0) return undefined
    if (seen.has(item)) continue
    seen.add(item)
    ids.push(item)
  }
  return { badgeCount, waitingSessionIds: ids }
}

export function registerDockAttention(
  window: BrowserWindow,
  options: Readonly<{ bounceDelayMs?: number; now?: () => number }> = {},
): () => void {
  const bounceDelayMs = options.bounceDelayMs ?? DOCK_BOUNCE_DELAY_MS
  const now = options.now ?? (() => Date.now())
  const waitingSince = new Map<string, number>()
  let unfocusedSince: number | undefined = window.isFocused()
    ? undefined
    : now()
  let lastBadge: string | undefined
  let bounceTimer: ReturnType<typeof setTimeout> | undefined
  let activeBounceId: number | undefined
  let disposed = false

  const clearTimer = () => {
    if (bounceTimer === undefined) return
    clearTimeout(bounceTimer)
    bounceTimer = undefined
  }

  const cancelBounce = () => {
    if (activeBounceId === undefined) return
    app.dock?.cancelBounce(activeBounceId)
    activeBounceId = undefined
  }

  const syncBounce = () => {
    clearTimer()
    if (
      disposed ||
      window.isDestroyed() ||
      unfocusedSince === undefined ||
      waitingSince.size === 0
    ) {
      cancelBounce()
      return
    }
    if (activeBounceId !== undefined) return
    // Count only time spent waiting while the window is unfocused so a brief
    // focus check resets the reminder clock without bouncing immediately on blur.
    let earliest = Number.POSITIVE_INFINITY
    for (const enteredAt of waitingSince.values()) {
      const effective = Math.max(enteredAt, unfocusedSince)
      if (effective < earliest) earliest = effective
    }
    const delay = Math.max(0, earliest + bounceDelayMs - now())
    if (delay === 0) {
      activeBounceId = app.dock?.bounce("critical")
      return
    }
    bounceTimer = setTimeout(() => {
      bounceTimer = undefined
      if (
        disposed ||
        window.isDestroyed() ||
        window.isFocused() ||
        waitingSince.size === 0 ||
        activeBounceId !== undefined
      ) {
        return
      }
      activeBounceId = app.dock?.bounce("critical")
    }, delay)
  }

  const onAttention = (event: IpcMainEvent, input: unknown) => {
    if (disposed || window.isDestroyed()) return
    if (event.senderFrame !== window.webContents.mainFrame) return
    const update = parseDockAttentionUpdate(input)
    if (!update) return
    const badge = formatDockBadge(update.badgeCount)
    if (badge !== lastBadge) {
      lastBadge = badge
      app.dock?.setBadge(badge)
    }
    const nextIds = new Set(update.waitingSessionIds)
    for (const id of waitingSince.keys()) {
      if (!nextIds.has(id)) waitingSince.delete(id)
    }
    const timestamp = now()
    for (const id of nextIds) {
      if (!waitingSince.has(id)) waitingSince.set(id, timestamp)
    }
    syncBounce()
  }

  const onFocus = () => {
    unfocusedSince = undefined
    syncBounce()
  }

  const onBlur = () => {
    if (unfocusedSince === undefined) unfocusedSince = now()
    syncBounce()
  }

  const dispose = () => {
    if (disposed) return
    disposed = true
    clearTimer()
    cancelBounce()
    if (lastBadge !== undefined && lastBadge !== "") {
      lastBadge = ""
      app.dock?.setBadge("")
    }
    window.off("focus", onFocus)
    window.off("blur", onBlur)
    window.off("closed", dispose)
    if (!window.isDestroyed()) {
      window.webContents.ipc.removeListener(
        "yakitori:dock-attention",
        onAttention,
      )
    }
  }

  window.webContents.ipc.on("yakitori:dock-attention", onAttention)
  window.on("focus", onFocus)
  window.on("blur", onBlur)
  window.once("closed", dispose)

  return dispose
}
