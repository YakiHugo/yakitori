export type NotificationPermissionState =
  | "granted"
  | "denied"
  | "default"
  | "unsupported"

export type NotificationDeliveryResult =
  | "sent"
  | "suppressed"
  | "denied"
  | "unsupported"
  | "failed"

export type CompletionNotificationTarget = Readonly<{
  apiBase: string
  sessionId: string
  engineId?: string
}>

export type CompletionNotificationRequest = Readonly<{
  title: string
  body: string
  mode: "unfocused" | "always"
  sound: boolean
  pendingKey?: string
  target?: CompletionNotificationTarget
}>

export type CompletionNotificationBridge = Readonly<{
  onOpen(listener: (target: CompletionNotificationTarget) => void): () => void
  permission(): Promise<NotificationPermissionState>
  dismiss(pendingKey: string): void
  show(
    input: CompletionNotificationRequest,
  ): Promise<NotificationDeliveryResult>
}>

export type DockAttentionUpdate = Readonly<{
  badgeCount: number
  waitingSessionIds: readonly string[]
}>

export type DockAttentionBridge = Readonly<{
  setAttention(input: DockAttentionUpdate): void
}>
