import { app, type BrowserWindow, ipcMain, Notification } from "electron"
import type {
  CompletionNotificationRequest,
  CompletionNotificationTarget,
  NotificationDeliveryResult,
} from "../protocol/completion-notifications.ts"
import { requireTrustedSender } from "./resource-opener.ts"

export function registerCompletionNotifications(window: BrowserWindow): void {
  const pending = new Map<string, Notification>()
  const clear = () => {
    for (const notification of pending.values()) notification.close()
    pending.clear()
  }
  window.webContents.on("did-start-navigation", (details) => {
    if (details.isMainFrame && !details.isSameDocument) clear()
  })
  window.once("closed", clear)
  window.webContents.ipc.on(
    "yakitori:notification-dismiss",
    (event, key: unknown) => {
      if (
        event.senderFrame !== window.webContents.mainFrame ||
        typeof key !== "string"
      )
        return
      pending.get(key)?.close()
      pending.delete(key)
    },
  )
  ipcMain.handle("yakitori:notification-permission", (event) => {
    requireTrustedSender(event.sender, event.senderFrame, window)
    // Electron has no API for reading the OS's per-app notification setting.
    return Notification.isSupported() ? "granted" : "unsupported"
  })
  ipcMain.handle(
    "yakitori:notification-show",
    (event, input: unknown): NotificationDeliveryResult => {
      requireTrustedSender(event.sender, event.senderFrame, window)
      const request = requireNotificationRequest(input)
      if (!Notification.isSupported()) return "unsupported"
      // Main owns native focus; a renderer document's focus can be stale while
      // minimized or while a native dialog / embedded browser has focus.
      if (request.mode === "unfocused" && window.isFocused())
        return "suppressed"
      const notification = new Notification({
        title: request.title,
        body: request.body,
        silent: !request.sound,
        ...(request.sound && process.platform === "darwin" && app.isPackaged
          ? { sound: "yakitori-serve.wav" }
          : {}),
      })
      const { pendingKey } = request
      if (pendingKey) {
        pending.get(pendingKey)?.close()
        pending.set(pendingKey, notification)
        const forget = () => {
          if (pending.get(pendingKey) === notification)
            pending.delete(pendingKey)
        }
        notification.once("close", forget)
        notification.once("failed", forget)
      }
      notification.on("click", () => {
        if (window.isDestroyed()) return
        if (window.isMinimized()) window.restore()
        window.show()
        window.focus()
        if (request.target)
          window.webContents.send("yakitori:notification-open", request.target)
      })
      notification.on("failed", (_event, error) => {
        console.error("yakitori: native completion notification failed", error)
      })
      notification.show()
      return "sent"
    },
  )
}

function requireNotificationRequest(
  input: unknown,
): CompletionNotificationRequest {
  if (
    typeof input !== "object" ||
    input === null ||
    !("title" in input) ||
    typeof input.title !== "string" ||
    !("body" in input) ||
    typeof input.body !== "string" ||
    !("mode" in input) ||
    (input.mode !== "unfocused" && input.mode !== "always") ||
    !("sound" in input) ||
    typeof input.sound !== "boolean"
  ) {
    throw new TypeError("Invalid completion notification.")
  }
  let target: CompletionNotificationTarget | undefined
  const pendingKey = "pendingKey" in input ? input.pendingKey : undefined
  if (pendingKey !== undefined && typeof pendingKey !== "string")
    throw new TypeError("Invalid notification request key.")
  if ("target" in input && input.target !== undefined) {
    const raw = input.target
    if (
      typeof raw !== "object" ||
      raw === null ||
      !("sessionId" in raw) ||
      typeof raw.sessionId !== "string" ||
      !("apiBase" in raw) ||
      typeof raw.apiBase !== "string"
    )
      throw new TypeError("Invalid notification destination.")
    const engineId = "engineId" in raw ? raw.engineId : undefined
    if (engineId !== undefined && typeof engineId !== "string")
      throw new TypeError("Invalid notification engine.")
    target = {
      sessionId: raw.sessionId,
      apiBase: raw.apiBase,
      ...(engineId === undefined ? {} : { engineId }),
    }
  }
  return {
    ...(target ? { target } : {}),
    ...(pendingKey ? { pendingKey } : {}),
    title: input.title,
    body: input.body,
    mode: input.mode,
    sound: input.sound,
  }
}
