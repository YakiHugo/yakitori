// Native Weixin ClawBot iLink HTTP/JSON client.
// Protocol details follow Tencent's MIT-licensed @tencent-weixin/openclaw-weixin
// (2.4.10 / 3.0.0-beta-1) and docs/protocol_zh_CN.md.
import { randomBytes } from "node:crypto"
import {
  downloadCdnMedia,
  uploadCdnMedia,
  type WeixinCdnMedia,
  type WeixinUploadUrl,
} from "./ilink-media.ts"

export const ILINK_DEFAULT_BASE_URL = "https://ilinkai.weixin.qq.com"
export const ILINK_BOT_TYPE = "3"
export const ILINK_APP_ID = "bot"
export const ILINK_PROTOCOL_VERSION = "2.4.10"
export const STALE_TOKEN_ERRCODE = -14

const DEFAULT_LONG_POLL_TIMEOUT_MS = 35_000
const DEFAULT_API_TIMEOUT_MS = 15_000
const DEFAULT_CONFIG_TIMEOUT_MS = 10_000

export const WeixinMessageType = {
  NONE: 0,
  USER: 1,
  BOT: 2,
} as const

export const WeixinMessageItemType = {
  NONE: 0,
  TEXT: 1,
  IMAGE: 2,
  VOICE: 3,
  FILE: 4,
  VIDEO: 5,
  TOOL_CALL_START: 11,
  TOOL_CALL_RESULT: 12,
} as const

export const WeixinMessageState = {
  NEW: 0,
  GENERATING: 1,
  FINISH: 2,
} as const

export const WeixinTypingStatus = {
  TYPING: 1,
  CANCEL: 2,
} as const

export type WeixinBaseInfo = Readonly<{
  channel_version?: string
  bot_agent?: string
}>

export type WeixinRefMessage = Readonly<{
  message_item?: WeixinMessageItem
  title?: string
  svr_id?: string
}>

export type WeixinMessageItem = Readonly<{
  type?: number
  create_time_ms?: number
  update_time_ms?: number
  is_completed?: boolean
  msg_id?: string
  ref_msg?: WeixinRefMessage
  text_item?: Readonly<{ text?: string }>
  image_item?: Readonly<{
    media?: WeixinCdnMedia
    thumb_media?: WeixinCdnMedia
    aeskey?: string
    url?: string
    mid_size?: number
    thumb_size?: number
    thumb_height?: number
    thumb_width?: number
    hd_size?: number
  }>
  voice_item?: Readonly<{
    media?: WeixinCdnMedia
    encode_type?: number
    bits_per_sample?: number
    sample_rate?: number
    text?: string
    playtime?: number
  }>
  file_item?: Readonly<{
    media?: WeixinCdnMedia
    file_name?: string
    md5?: string
    len?: string
  }>
  video_item?: Readonly<{
    media?: WeixinCdnMedia
    video_size?: number
    play_length?: number
    video_md5?: string
    thumb_media?: WeixinCdnMedia
    thumb_size?: number
    thumb_height?: number
    thumb_width?: number
  }>
  tool_call_start_item?: Readonly<{
    tool_name?: string
    tool_call_id?: string
  }>
  tool_call_result_item?: Readonly<{
    tool_name?: string
    tool_call_id?: string
    status?: string
  }>
}>

export type WeixinMessage = Readonly<{
  seq?: number
  message_id?: string
  from_user_id?: string
  to_user_id?: string
  client_id?: string
  create_time_ms?: number
  update_time_ms?: number
  delete_time_ms?: number
  session_id?: string
  group_id?: string
  message_type?: number
  message_state?: number
  item_list?: readonly WeixinMessageItem[]
  context_token?: string
  run_id?: string
}>

export type WeixinQrCodeResponse = Readonly<{
  qrcode: string
  qrcode_img_content: string
}>

export type WeixinQrStatus =
  | "wait"
  | "scaned"
  | "confirmed"
  | "expired"
  | "scaned_but_redirect"
  | "need_verifycode"
  | "confirmed_but_need_verifycode"
  | "verify_code_blocked"
  | "binded_redirect"

export type WeixinQrStatusResponse = Readonly<{
  status: WeixinQrStatus
  bot_token?: string
  ilink_bot_id?: string
  baseurl?: string
  ilink_user_id?: string
  redirect_host?: string
}>

export type WeixinGetUpdatesResponse = Readonly<{
  ret?: number
  errcode?: number
  errmsg?: string
  msgs?: readonly WeixinMessage[]
  get_updates_buf?: string
  longpolling_timeout_ms?: number
}>

export type WeixinSendMessageResponse = Readonly<{
  message_id?: string
  ret?: number
  errmsg?: string
}>

export type WeixinGetConfigResponse = Readonly<{
  ret?: number
  errmsg?: string
  typing_ticket?: string
}>

export type WeixinNotifyResponse = Readonly<{
  ret?: number
  errmsg?: string
}>

export type ILinkClientOptions = Readonly<{
  fetchFn?: typeof fetch
  baseUrl?: string
  botAgent?: string
  channelVersion?: string
  allowLoopbackBaseUrl?: boolean
}>

const LOSSLESS_ID_FIELDS = new Set(["message_id", "msg_id", "svr_id"])

function encodeClientVersion(version: string): number {
  const parts = version
    .split("-")[0]
    ?.split(".")
    .map((segment) => Number.parseInt(segment, 10))
  const major = parts?.[0] ?? 0
  const minor = parts?.[1] ?? 0
  const patch = parts?.[2] ?? 0
  return ((major & 0xff) << 16) | ((minor & 0xff) << 8) | (patch & 0xff)
}

const ILINK_CLIENT_VERSION = String(encodeClientVersion(ILINK_PROTOCOL_VERSION))

export function sanitizeBotAgent(raw: string | undefined): string {
  const fallback = "Yakitori/0.0.0"
  if (!raw || typeof raw !== "string") return fallback
  const trimmed = raw.trim()
  if (!trimmed) return fallback
  const sanitized = trimmed.replace(/[^\x20-\x7e]/g, "").slice(0, 256)
  return sanitized || fallback
}

function isLoopbackHost(hostname: string): boolean {
  return (
    hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1"
  )
}

function isTrustedWeixinHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase()
  return normalized === "weixin.qq.com" || normalized.endsWith(".weixin.qq.com")
}

export function validateWeixinBaseUrl(
  rawUrl: string,
  allowLoopback = false,
): string {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new Error(`Invalid Weixin API base URL: ${rawUrl}`)
  }
  if (parsed.username || parsed.password) {
    throw new Error("Weixin API base URL must not contain credentials.")
  }
  const loopbackAllowed =
    allowLoopback &&
    (parsed.protocol === "http:" || parsed.protocol === "https:") &&
    isLoopbackHost(parsed.hostname)
  if (!loopbackAllowed) {
    if (parsed.protocol !== "https:") {
      throw new Error(`Weixin API base URL must use HTTPS: ${parsed.origin}`)
    }
    if (!isTrustedWeixinHost(parsed.hostname)) {
      throw new Error(`Untrusted Weixin API host rejected: ${parsed.hostname}`)
    }
  }
  return parsed.toString().replace(/\/+$/, "")
}

export function validateWeixinRedirectHost(
  redirectHost: string,
  allowLoopback = false,
): string {
  const trimmed = redirectHost.trim()
  if (!trimmed || trimmed.includes("/") || trimmed.includes("@")) {
    throw new Error(`Invalid Weixin redirect host: ${redirectHost}`)
  }
  const scheme =
    allowLoopback && isLoopbackHost(trimmed.split(":")[0] ?? "")
      ? "http"
      : "https"
  return validateWeixinBaseUrl(`${scheme}://${trimmed}`, allowLoopback)
}

/**
 * Quote uint64 message identifier fields before JSON.parse so 64-bit server IDs
 * never lose precision as JS IEEE-754 numbers.
 */
export function parseWeixinApiJson<T>(rawText: string): T {
  if (!rawText.trim()) {
    throw new Error(
      "Weixin API returned an empty response body (HTTP-level success).",
    )
  }
  let output = ""
  let index = 0
  while (index < rawText.length) {
    if (rawText[index] !== '"') {
      output += rawText[index++]
      continue
    }
    const stringStart = index
    index++
    let escaped = false
    while (index < rawText.length) {
      const ch = rawText[index++]
      if (escaped) {
        escaped = false
      } else if (ch === "\\") {
        escaped = true
      } else if (ch === '"') {
        break
      }
    }
    const stringToken = rawText.slice(stringStart, index)
    output += stringToken

    let cursor = index
    while (/\s/.test(rawText[cursor] ?? "")) cursor++
    if (rawText[cursor] !== ":") continue

    let key: unknown
    try {
      key = JSON.parse(stringToken)
    } catch {
      continue
    }
    if (typeof key !== "string" || !LOSSLESS_ID_FIELDS.has(key)) continue

    output += rawText.slice(index, cursor + 1)
    cursor++
    while (/\s/.test(rawText[cursor] ?? "")) {
      output += rawText[cursor++]
    }
    const numberStart = cursor
    if (rawText[cursor] === "-") cursor++
    while (/\d/.test(rawText[cursor] ?? "")) cursor++
    if (
      cursor > numberStart &&
      !(cursor === numberStart + 1 && rawText[numberStart] === "-")
    ) {
      output += `"${rawText.slice(numberStart, cursor)}"`
      index = cursor
    } else {
      index = numberStart
    }
  }
  return JSON.parse(output) as T
}

function randomWechatUin(): string {
  const uint32 = randomBytes(4).readUInt32BE(0)
  return Buffer.from(String(uint32), "utf-8").toString("base64")
}

function combineSignals(
  timeoutMs: number | undefined,
  externalSignal: AbortSignal | undefined,
): { signal: AbortSignal | undefined; cleanup: () => void } {
  const timeoutController =
    timeoutMs !== undefined && timeoutMs > 0 ? new AbortController() : undefined
  const timer =
    timeoutController !== undefined && timeoutMs !== undefined
      ? setTimeout(() => timeoutController.abort(), timeoutMs)
      : undefined
  timer?.unref()

  if (!externalSignal) {
    return {
      signal: timeoutController?.signal,
      cleanup: () => {
        if (timer !== undefined) clearTimeout(timer)
      },
    }
  }
  if (!timeoutController) {
    return { signal: externalSignal, cleanup: () => {} }
  }
  if (externalSignal.aborted) {
    timeoutController.abort()
    if (timer !== undefined) clearTimeout(timer)
    return { signal: timeoutController.signal, cleanup: () => {} }
  }
  const onAbort = () => timeoutController.abort()
  externalSignal.addEventListener("abort", onAbort, { once: true })
  return {
    signal: timeoutController.signal,
    cleanup: () => {
      if (timer !== undefined) clearTimeout(timer)
      externalSignal.removeEventListener("abort", onAbort)
    },
  }
}

export function createILinkClient(options: ILinkClientOptions = {}) {
  const fetchFn = options.fetchFn ?? fetch
  const allowLoopback = options.allowLoopbackBaseUrl === true
  const defaultBaseUrl = validateWeixinBaseUrl(
    options.baseUrl ?? ILINK_DEFAULT_BASE_URL,
    allowLoopback,
  )
  const botAgent = sanitizeBotAgent(options.botAgent)
  const channelVersion = options.channelVersion ?? ILINK_PROTOCOL_VERSION

  const buildBaseInfo = (): WeixinBaseInfo => ({
    channel_version: channelVersion,
    bot_agent: botAgent,
  })

  const buildCommonHeaders = (): Record<string, string> => ({
    "iLink-App-Id": ILINK_APP_ID,
    "iLink-App-ClientVersion": ILINK_CLIENT_VERSION,
  })

  // Intentionally omit Content-Length: Node 24 undici rejects caller-supplied
  // Content-Length headers and calculates it automatically from the body.
  const buildPostHeaders = (token?: string): Record<string, string> => ({
    "Content-Type": "application/json",
    AuthorizationType: "ilink_bot_token",
    "X-WECHAT-UIN": randomWechatUin(),
    ...buildCommonHeaders(),
    ...(token?.trim() ? { Authorization: `Bearer ${token.trim()}` } : {}),
  })

  const getText = async (params: {
    baseUrl: string
    endpoint: string
    timeoutMs?: number | undefined
    signal?: AbortSignal | undefined
    label: string
  }): Promise<string> => {
    const validated = validateWeixinBaseUrl(params.baseUrl, allowLoopback)
    const url = new URL(params.endpoint, `${validated}/`)
    const { signal, cleanup } = combineSignals(params.timeoutMs, params.signal)
    try {
      const response = await fetchFn(url.toString(), {
        method: "GET",
        headers: buildCommonHeaders(),
        redirect: "error",
        ...(signal ? { signal } : {}),
      })
      const rawText = await response.text()
      if (!response.ok) {
        throw new Error(`${params.label} HTTP ${response.status}: ${rawText}`)
      }
      return rawText
    } finally {
      cleanup()
    }
  }

  const postText = async (params: {
    baseUrl: string
    endpoint: string
    body: Record<string, unknown>
    token?: string | undefined
    timeoutMs?: number | undefined
    signal?: AbortSignal | undefined
    label: string
  }): Promise<string> => {
    const validated = validateWeixinBaseUrl(params.baseUrl, allowLoopback)
    const url = new URL(params.endpoint, `${validated}/`)
    const { signal, cleanup } = combineSignals(params.timeoutMs, params.signal)
    try {
      const response = await fetchFn(url.toString(), {
        method: "POST",
        headers: buildPostHeaders(params.token),
        body: JSON.stringify(params.body),
        redirect: "error",
        ...(signal ? { signal } : {}),
      })
      const rawText = await response.text()
      if (!response.ok) {
        throw new Error(`${params.label} HTTP ${response.status}: ${rawText}`)
      }
      return rawText
    } finally {
      cleanup()
    }
  }

  return {
    defaultBaseUrl,
    validateBaseUrl: (url: string) => validateWeixinBaseUrl(url, allowLoopback),
    validateRedirectHost: (host: string) =>
      validateWeixinRedirectHost(host, allowLoopback),

    async fetchBotQrCode(
      params: {
        baseUrl?: string
        localTokenList?: readonly string[]
        verifyPin?: boolean | undefined
        signal?: AbortSignal | undefined
      } = {},
    ): Promise<WeixinQrCodeResponse> {
      const body: Record<string, unknown> = {
        local_token_list: [...(params.localTokenList ?? [])],
      }
      if (params.verifyPin) {
        body.bot_spam_business_data = Buffer.from(
          JSON.stringify({ verify_pin: 1 }),
          "utf-8",
        ).toString("base64")
      }
      const rawText = await postText({
        baseUrl: params.baseUrl ?? defaultBaseUrl,
        endpoint: `ilink/bot/get_bot_qrcode?bot_type=${encodeURIComponent(ILINK_BOT_TYPE)}`,
        body,
        timeoutMs: DEFAULT_API_TIMEOUT_MS,
        signal: params.signal,
        label: "fetchBotQrCode",
      })
      return parseWeixinApiJson<WeixinQrCodeResponse>(rawText)
    },

    async pollQrStatus(params: {
      baseUrl: string
      qrcode: string
      verifyCode?: string
      timeoutMs?: number | undefined
      signal?: AbortSignal | undefined
    }): Promise<WeixinQrStatusResponse> {
      let endpoint = `ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(params.qrcode)}`
      if (params.verifyCode) {
        endpoint += `&verify_code=${encodeURIComponent(params.verifyCode)}`
      }
      try {
        const rawText = await getText({
          baseUrl: params.baseUrl,
          endpoint,
          timeoutMs: params.timeoutMs ?? DEFAULT_LONG_POLL_TIMEOUT_MS,
          signal: params.signal,
          label: "pollQrStatus",
        })
        return parseWeixinApiJson<WeixinQrStatusResponse>(rawText)
      } catch (error) {
        if (error instanceof Error && error.name === "AbortError") {
          if (params.signal?.aborted) throw error
          return { status: "wait" }
        }
        throw error
      }
    },

    async getUpdates(params: {
      baseUrl: string
      token: string
      getUpdatesBuf: string
      timeoutMs?: number | undefined
      signal?: AbortSignal | undefined
    }): Promise<WeixinGetUpdatesResponse> {
      try {
        const rawText = await postText({
          baseUrl: params.baseUrl,
          endpoint: "ilink/bot/getupdates",
          body: {
            get_updates_buf: params.getUpdatesBuf,
            base_info: buildBaseInfo(),
          },
          token: params.token,
          timeoutMs: params.timeoutMs ?? DEFAULT_LONG_POLL_TIMEOUT_MS,
          signal: params.signal,
          label: "getUpdates",
        })
        return parseWeixinApiJson<WeixinGetUpdatesResponse>(rawText)
      } catch (error) {
        if (error instanceof Error && error.name === "AbortError") {
          return {
            ret: 0,
            msgs: [],
            get_updates_buf: params.getUpdatesBuf,
          }
        }
        throw error
      }
    },

    async downloadMedia(params: {
      item: WeixinMessageItem
      maxBytes: number
      signal?: AbortSignal | undefined
    }): Promise<Buffer> {
      const { item, maxBytes, signal } = params
      const image =
        item.type === WeixinMessageItemType.IMAGE ? item.image_item : undefined
      const media =
        item.type === WeixinMessageItemType.FILE
          ? item.file_item?.media
          : item.type === WeixinMessageItemType.VIDEO
            ? item.video_item?.media
            : image?.media
      if (!media) throw new Error("Missing or unsupported Weixin media.")
      return downloadCdnMedia({ fetchFn, media, image, maxBytes, signal })
    },

    async uploadMedia(params: {
      baseUrl: string
      token: string
      toUserId: string
      kind: "image" | "file" | "video"
      fileName: string
      bytes: Buffer
      signal?: AbortSignal | undefined
    }): Promise<WeixinMessageItem> {
      const { kind, bytes, signal } = params
      // getuploadurl uses a different enum from message item types.
      const mediaType = { image: 1, video: 2, file: 3 }[kind]
      const { media, ciphertextSize } = await uploadCdnMedia({
        fetchFn,
        bytes,
        signal,
        async getUploadUrl(metadata) {
          const rawText = await postText({
            baseUrl: params.baseUrl,
            endpoint: "ilink/bot/getuploadurl",
            body: {
              ...metadata,
              media_type: mediaType,
              to_user_id: params.toUserId,
              base_info: buildBaseInfo(),
            },
            token: params.token,
            timeoutMs: DEFAULT_API_TIMEOUT_MS,
            signal,
            label: "getUploadUrl",
          })
          return parseWeixinApiJson<WeixinUploadUrl>(rawText)
        },
      })
      if (kind === "image") {
        return {
          type: WeixinMessageItemType.IMAGE,
          image_item: { media, mid_size: ciphertextSize },
        }
      }
      if (kind === "video") {
        return {
          type: WeixinMessageItemType.VIDEO,
          video_item: { media, video_size: ciphertextSize },
        }
      }
      return {
        type: WeixinMessageItemType.FILE,
        file_item: {
          media,
          file_name: params.fileName,
          len: String(bytes.length),
        },
      }
    },

    async sendMessage(params: {
      baseUrl: string
      token: string
      toUserId: string
      text?: string | undefined
      item?: WeixinMessageItem | undefined
      runId?: string | undefined
      contextToken: string
      clientId: string
      timeoutMs?: number | undefined
      signal?: AbortSignal | undefined
    }): Promise<WeixinSendMessageResponse> {
      if ((params.text === undefined) === (params.item === undefined)) {
        throw new Error(
          "Weixin sendMessage requires exactly one of text or item.",
        )
      }
      const rawText = await postText({
        baseUrl: params.baseUrl,
        endpoint: "ilink/bot/sendmessage",
        body: {
          msg: {
            from_user_id: "",
            to_user_id: params.toUserId,
            client_id: params.clientId,
            message_type: WeixinMessageType.BOT,
            message_state: WeixinMessageState.FINISH,
            item_list: [
              params.item ?? {
                type: WeixinMessageItemType.TEXT,
                text_item: { text: params.text },
              },
            ],
            context_token: params.contextToken,
            run_id: params.runId,
          },
          base_info: buildBaseInfo(),
        },
        token: params.token,
        timeoutMs: params.timeoutMs ?? DEFAULT_API_TIMEOUT_MS,
        signal: params.signal,
        label: "sendMessage",
      })
      const response = parseWeixinApiJson<WeixinSendMessageResponse>(rawText)
      if (response.ret !== undefined && response.ret !== 0) {
        throw new Error(
          `Weixin sendMessage failed (ret=${response.ret}): ${response.errmsg ?? "unknown error"}`,
        )
      }
      return response
    },

    async getConfig(params: {
      baseUrl: string
      token: string
      ilinkUserId: string
      contextToken?: string | undefined
      signal?: AbortSignal | undefined
    }): Promise<WeixinGetConfigResponse> {
      const rawText = await postText({
        baseUrl: params.baseUrl,
        endpoint: "ilink/bot/getconfig",
        body: {
          ilink_user_id: params.ilinkUserId,
          ...(params.contextToken === undefined
            ? {}
            : { context_token: params.contextToken }),
          base_info: buildBaseInfo(),
        },
        token: params.token,
        timeoutMs: DEFAULT_CONFIG_TIMEOUT_MS,
        signal: params.signal,
        label: "getConfig",
      })
      return parseWeixinApiJson<WeixinGetConfigResponse>(rawText)
    },

    async sendTyping(params: {
      baseUrl: string
      token: string
      ilinkUserId: string
      typingTicket: string
      status: 1 | 2
      signal?: AbortSignal | undefined
    }): Promise<void> {
      await postText({
        baseUrl: params.baseUrl,
        endpoint: "ilink/bot/sendtyping",
        body: {
          ilink_user_id: params.ilinkUserId,
          typing_ticket: params.typingTicket,
          status: params.status,
          base_info: buildBaseInfo(),
        },
        token: params.token,
        timeoutMs: DEFAULT_CONFIG_TIMEOUT_MS,
        signal: params.signal,
        label: "sendTyping",
      })
    },

    async notifyStart(params: {
      baseUrl: string
      token: string
      signal?: AbortSignal | undefined
    }): Promise<WeixinNotifyResponse> {
      const rawText = await postText({
        baseUrl: params.baseUrl,
        endpoint: "ilink/bot/msg/notifystart",
        body: { base_info: buildBaseInfo() },
        token: params.token,
        timeoutMs: DEFAULT_CONFIG_TIMEOUT_MS,
        signal: params.signal,
        label: "notifyStart",
      })
      return parseWeixinApiJson<WeixinNotifyResponse>(rawText)
    },

    async notifyStop(params: {
      baseUrl: string
      token: string
      timeoutMs?: number
    }): Promise<WeixinNotifyResponse> {
      const rawText = await postText({
        baseUrl: params.baseUrl,
        endpoint: "ilink/bot/msg/notifystop",
        body: { base_info: buildBaseInfo() },
        token: params.token,
        timeoutMs: params.timeoutMs ?? 5_000,
        label: "notifyStop",
      })
      return parseWeixinApiJson<WeixinNotifyResponse>(rawText)
    },
  }
}

export type ILinkClient = ReturnType<typeof createILinkClient>
