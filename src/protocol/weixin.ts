export type WeixinCapabilityMode =
  | "chat_only"
  | "read_only"
  | "automation"
  | "super_agent"

export type WeixinConnectionStatus =
  | "disconnected"
  | "connecting"
  | "connected"
  | "paused"
  | "error"

export type WeixinLoginAttemptState =
  | "starting"
  | "qr_ready"
  | "scanned"
  | "need_pin"
  | "pin_submitted"
  | "confirmed"
  | "already_connected"
  | "expired"
  | "failed"
  | "cancelled"

export type WeixinLoginAttempt = Readonly<{
  attemptId: string
  state: WeixinLoginAttemptState
  qrcodeUrl?: string
  message?: string
  pinError?: string
}>

export type WeixinAccountState = Readonly<{
  accountId: string
  ownerUserId: string
  enabled: boolean
  status: WeixinConnectionStatus
  capabilityMode: WeixinCapabilityMode
  boundSessionId?: string
  connectedAt?: string
  lastInboundAt?: string
  lastOutboundAt?: string
  pausedUntil?: string
  lastError?: string
}>

export type WeixinChannelState = Readonly<{
  account?: WeixinAccountState
  login?: WeixinLoginAttempt
}>

export type WeixinRpcParams = Readonly<{
  "weixin/read": Record<string, never>
  "weixin/loginStart": Readonly<{ verifyPin?: boolean }>
  "weixin/loginSubmitPin": Readonly<{ attemptId: string; pin: string }>
  "weixin/loginCancel": Readonly<{ attemptId: string }>
  "weixin/updateSettings": Readonly<{
    enabled?: boolean
    capabilityMode?: WeixinCapabilityMode
    expectedAccountId?: string
    expectedOwnerUserId?: string
  }>
  "weixin/disconnect": Record<string, never>
}>

export type WeixinRpcResponses = Readonly<{
  "weixin/read": WeixinChannelState
  "weixin/loginStart": WeixinChannelState
  "weixin/loginSubmitPin": WeixinChannelState
  "weixin/loginCancel": WeixinChannelState
  "weixin/updateSettings": WeixinChannelState
  "weixin/disconnect": WeixinChannelState
}>
