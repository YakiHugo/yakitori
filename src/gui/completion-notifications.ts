import type {
  CompletionNotificationRequest,
  CompletionNotificationTarget,
  NotificationDeliveryResult,
  NotificationPermissionState,
} from "../protocol/completion-notifications.ts"
import type {
  SessionAttentionNotification,
  SessionCompletedNotification,
} from "../protocol/rpc-methods.ts"
import { translators } from "./i18n/messages.ts"
import { getLocale } from "./i18n/use-translation.ts"
import type { AppRpcClient } from "./lib/rpc-client.ts"
import { permissionPresentation } from "./permission-presentation.ts"
import { usePreferencesStore } from "./store/preferences-store.ts"

export type { NotificationDeliveryResult, NotificationPermissionState }

type CompletionSource = Pick<
  AppRpcClient,
  "subscribeToCompletions" | "subscribeToAttention"
>

type SessionNotice = SessionCompletedNotification | SessionAttentionNotification

function notificationCopy(event: SessionNotice, previews: boolean) {
  const t = translators[getLocale()]
  const name = previews && event.title?.trim()
  if ("automationStatus" in event && event.automationStatus) {
    return {
      title: t(
        event.automationStatus === "failed"
          ? "Yakitori — automation failed"
          : event.automationStatus === "interrupted"
            ? "Yakitori — automation interrupted"
            : "Yakitori — automation complete",
      ),
      body: name || t("Open Yakitori to view details."),
    }
  }
  const status =
    "kind" in event
      ? event.kind === "approval"
        ? t("Approval needed")
        : event.kind === "failed"
          ? t("Execution failed")
          : t("Answer needed")
      : event.reason === "refused"
        ? t("Response refused")
        : event.reason === "truncated"
          ? t("Response truncated")
          : t("New reply")
  let detail = previews ? event.preview?.trim() : undefined
  if (
    previews &&
    "kind" in event &&
    event.kind === "approval" &&
    event.action
  ) {
    const action = permissionPresentation(event.action, t).title
    detail = detail ? t("{0}: {1}", action, detail) : action
  }
  return {
    title: name ? t("{0} · {1}", status, name) : status,
    body: detail || t("Open Yakitori to view details."),
  }
}

// A client's lifetime spans session selection, reconnects, and React effect
// remounts. Consume even suppressed completions so settings/focus changes never
// turn an old completion into a notification.
const consumedByClient = new WeakMap<CompletionSource, Set<string>>()

export function startCompletionNotifications(
  client: CompletionSource,
  apiBase: string,
  open?: (target: CompletionNotificationTarget) => void,
): () => void {
  const apiOrigin = new URL(apiBase, window.location.href).origin
  const consumed = consumedByClient.get(client) ?? new Set<string>()
  consumedByClient.set(client, consumed)
  const stopOpen =
    open &&
    window.yakitoriDesktop?.notifications?.onOpen?.((target) => {
      if (target.apiBase === apiBase) open(target)
    })
  const pending = new Map<string, AbortController>()
  const clearRequests = () => {
    for (const request of pending.values()) request.abort()
    pending.clear()
  }
  const deliver = (event: SessionNotice) => {
    const request = "requestId" in event
    const identity = [event.sessionId, event.turnId]
    if (request) identity.push(event.requestId)
    const key = JSON.stringify(identity)
    if (request && event.kind === "resolved") {
      pending.get(key)?.abort()
      pending.delete(key)
      consumed.add(key)
      return
    }
    if (consumed.has(key)) return
    consumed.add(key)
    const prefs = usePreferencesStore.getState()
    const enabled = request
      ? prefs.notificationRequests
      : "kind" in event || event.automationStatus === "failed"
        ? prefs.notificationFailures
        : prefs.notificationReplies
    if (!enabled || prefs.notificationMode === "off") return
    const tag = `yakitori:${JSON.stringify([apiOrigin, ...identity])}`
    const controller = request ? new AbortController() : undefined
    if (controller) pending.set(key, controller)
    void showNotification(
      {
        ...notificationCopy(event, prefs.notificationPreviews),
        ...(event.sessionId
          ? {
              target: {
                apiBase,
                sessionId: event.sessionId,
                ...(event.engineId ? { engineId: event.engineId } : {}),
              },
            }
          : {}),
        ...(request ? { pendingKey: tag } : {}),
        mode: prefs.notificationMode,
        sound: prefs.notificationSound,
      },
      tag,
      open,
      controller?.signal,
    )
  }
  const stop = client.subscribeToCompletions(deliver)
  const stopAttention = client.subscribeToAttention((event) =>
    event ? deliver(event) : clearRequests(),
  )
  return () => {
    stop()
    stopAttention()
    clearRequests()
    stopOpen?.()
  }
}

export async function getNotificationPermission(): Promise<NotificationPermissionState> {
  const native = window.yakitoriDesktop?.notifications
  if (native !== undefined) return native.permission()
  return typeof Notification === "undefined"
    ? "unsupported"
    : Notification.permission
}

async function requestNotificationPermission(): Promise<NotificationPermissionState> {
  const native = window.yakitoriDesktop?.notifications
  if (native !== undefined) return native.permission()
  if (typeof Notification === "undefined") return "unsupported"
  return Notification.permission === "default"
    ? Notification.requestPermission()
    : Notification.permission
}

export async function sendTestNotification(): Promise<NotificationDeliveryResult> {
  try {
    const permission = await requestNotificationPermission()
    if (permission === "unsupported") return "unsupported"
    if (permission !== "granted") return "denied"
    const t = translators[getLocale()]
    return showNotification({
      title: t("Yakitori — test notification"),
      body: t("System notifications are working."),
      mode: "always",
      sound: usePreferencesStore.getState().notificationSound,
    })
  } catch (error) {
    console.error("yakitori: notification permission request failed", error)
    return "failed"
  }
}

async function showNotification(
  request: CompletionNotificationRequest,
  tag?: string,
  open?: (target: CompletionNotificationTarget) => void,
  signal?: AbortSignal,
): Promise<NotificationDeliveryResult> {
  try {
    const native = window.yakitoriDesktop?.notifications
    if (native !== undefined) {
      const { pendingKey } = request
      if (pendingKey)
        signal?.addEventListener("abort", () => native.dismiss(pendingKey), {
          once: true,
        })
      return await native.show(request)
    }
    if (typeof Notification === "undefined") return "unsupported"
    if (
      request.mode === "unfocused" &&
      document.visibilityState === "visible" &&
      document.hasFocus()
    ) {
      return "suppressed"
    }
    // Only the explicit settings action requests permission. A live completion
    // must never open a browser prompt or replay after a later permission grant.
    if (Notification.permission !== "granted") return "denied"
    const notification = new Notification(request.title, {
      body: request.body,
      silent: !request.sound,
      // The browser replaces same-origin notifications sharing a tag, including
      // deliveries from other tabs. Keep its default renotify=false.
      ...(tag === undefined ? {} : { tag }),
    })
    signal?.addEventListener("abort", () => notification.close(), {
      once: true,
    })
    notification.onclick = () => {
      window.focus()
      if (request.target) open?.(request.target)
      notification.close()
    }
    return "sent"
  } catch (error) {
    console.error("yakitori: completion notification failed", error)
    return "failed"
  }
}
