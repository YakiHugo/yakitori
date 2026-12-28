import { createHash, randomUUID } from "node:crypto"
import { answerText, type StoredThread, type ThreadStore } from "../../core/index.ts"
import { createUserInput } from "../../core/user-input.ts"
import { createSessionId, EventType } from "../../kernel/index.ts"
import type {
  WeixinCapabilityMode,
  WeixinChannelState,
  WeixinConnectionStatus,
  WeixinLoginAttempt,
} from "../../protocol/weixin.ts"
import type { SessionEventHub, SessionEventSubscription } from "../event-hub.ts"
import type { ServerHandlers } from "../session-handler-contract.ts"
import {
  chunkWeixinText,
  extractInboundText,
  filterWeixinMarkdown,
} from "./format.ts"
import {
  createILinkClient,
  type ILinkClient,
  ILINK_DEFAULT_BASE_URL,
  STALE_TOKEN_ERRCODE,
  type WeixinMessage,
  WeixinMessageType,
  WeixinTypingStatus,
} from "./ilink-client.ts"
import {
  type NewWeixinInboxEntry,
  type WeixinCredentials,
  type WeixinInboxRecord,
  WeixinStore,
} from "./weixin-store.ts"

const STALE_TOKEN_PAUSE_MS = 60 * 60 * 1000
const QR_LOGIN_TIMEOUT_MS = 8 * 60 * 1000
const MAX_QR_REFRESH_COUNT = 3
const MAX_CONSECUTIVE_POLL_FAILURES = 3
const POLL_RETRY_DELAY_MS = 2_000
const POLL_BACKOFF_DELAY_MS = 30_000
const TYPING_KEEPALIVE_MS = 5_000
const MAX_OUTBOX_ATTEMPTS = 3

export type WeixinServiceOptions = Readonly<{
  directory: string
  handlers: Pick<
    ServerHandlers,
    "createSession" | "execSession" | "cancelTurn" | "readSidebar"
  >
  threadStore: ThreadStore
  eventHub: SessionEventHub
  onCapabilityPolicyChanged?: (sessionId: string) => Promise<void> | void
  notifyChanged?: () => void
  log?: (message: string) => void
  botAgent?: string
  fetchFn?: typeof fetch
  baseUrl?: string
  allowLoopbackBaseUrl?: boolean
  autoStart?: boolean
  pollRetryDelayMs?: number
  pollBackoffDelayMs?: number
}>

type ActiveLoginControl = {
  attemptId: string
  abort: AbortController
  pinResolver?: ((pin: string) => void) | undefined
}

type ActiveTurnTracking = {
  inbox: WeixinInboxRecord
  sessionId: string
  turnId: string
  subscription: SessionEventSubscription
  typingTimer?: ReturnType<typeof setInterval> | undefined
  typingTicket?: string | undefined
  settled: boolean
}

function deterministicRequestId(dedupKey: string): string {
  const digest = createHash("sha256").update(dedupKey).digest("hex").slice(0, 32)
  return `weixin_${digest}`
}

function contentHashOf(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 24)
}

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    timer.unref()
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    signal.addEventListener("abort", onAbort, { once: true })
  })
}

function extractStoredTurnOutcome(stored: StoredThread, turnId: string):
  | Readonly<{ state: "completed"; text: string | null }>
  | Readonly<{ state: "failed"; message: string }>
  | Readonly<{ state: "interrupted"; reason?: string }>
  | Readonly<{ state: "started" }>
  | Readonly<{ state: "missing" }> {
  let sawStart = false
  const responseItems = stored.rollout.flatMap((entry) =>
    entry.item.type === "response_item" ? [entry.item.item] : [],
  )

  for (let index = stored.rollout.length - 1; index >= 0; index--) {
    const item = stored.rollout[index]?.item
    if (!item) continue
    if (item.type === "turn_completed" && item.turnId === turnId) {
      if (item.outcome === "completed") {
        let text: string | null = null
        try {
          text = answerText(
            responseItems,
            turnId,
            item.completion?.answerItemIds,
          )
        } catch {
          text = answerText(responseItems, turnId)
        }
        return { state: "completed", text }
      }
      if (item.outcome === "failed") {
        return {
          state: "failed",
          message: item.error?.message ?? "Turn execution failed.",
        }
      }
      return {
        state: "interrupted",
        ...(item.interruptionReason === undefined
          ? {}
          : { reason: item.interruptionReason }),
      }
    }
    if (item.type === "turn_started" && item.turnId === turnId) {
      sawStart = true
    }
  }
  return sawStart ? { state: "started" } : { state: "missing" }
}

export class WeixinService {
  private readonly store: WeixinStore
  private readonly client: ILinkClient
  private readonly options: WeixinServiceOptions
  private readonly log: (message: string) => void

  private shuttingDown = false
  private closed = false
  private runtimeStatus: WeixinConnectionStatus = "disconnected"
  private loginAttempt: WeixinLoginAttempt | undefined
  private activeLogin: ActiveLoginControl | undefined
  private monitorAbort: AbortController | undefined
  private monitorTask: Promise<void> | undefined
  private dispatchChain: Promise<void> = Promise.resolve()
  private outboxChain: Promise<void> = Promise.resolve()
  private activeTurn: ActiveTurnTracking | undefined
  private typingTicketCache = new Map<string, string>()

  constructor(options: WeixinServiceOptions) {
    this.options = options
    this.log = options.log ?? (() => {})
    this.store = new WeixinStore(options.directory)
    this.client = createILinkClient({
      ...(options.fetchFn === undefined ? {} : { fetchFn: options.fetchFn }),
      ...(options.baseUrl === undefined ? {} : { baseUrl: options.baseUrl }),
      ...(options.botAgent === undefined ? {} : { botAgent: options.botAgent }),
      ...(options.allowLoopbackBaseUrl === undefined
        ? {}
        : { allowLoopbackBaseUrl: options.allowLoopbackBaseUrl }),
    })

    if (options.autoStart !== false) {
      this.startMonitorIfReady()
    }
  }

  private emitChanged(): void {
    this.options.notifyChanged?.()
  }

  resolveSessionCapabilityPolicy(
    sessionId: string,
  ): WeixinCapabilityMode | undefined {
    if (this.closed) return undefined
    const recorded = this.store.readBoundSessionCapabilityMode(sessionId)
    if (recorded === undefined) return undefined
    // Never allow a historical read_only session to exceed a tightened chat_only setting.
    const current = this.store.readState().capabilityMode
    if (current === "chat_only") return "chat_only"
    return recorded
  }

  readState(): WeixinChannelState {
    const creds = this.store.readCredentials()
    const persisted = this.store.readState()
    if (!creds) {
      return {
        ...(this.loginAttempt === undefined ? {} : { login: this.loginAttempt }),
      }
    }
    const paused =
      persisted.pausedUntilMs !== undefined &&
      persisted.pausedUntilMs > Date.now()
    const status: WeixinConnectionStatus = !persisted.enabled
      ? "disconnected"
      : paused
        ? "paused"
        : this.runtimeStatus
    return {
      account: {
        accountId: creds.accountId,
        ownerUserId: creds.ownerUserId,
        enabled: persisted.enabled,
        status,
        capabilityMode: persisted.capabilityMode,
        ...(persisted.boundSessionId === undefined
          ? {}
          : { boundSessionId: persisted.boundSessionId }),
        connectedAt: creds.connectedAt,
        ...(persisted.lastInboundAt === undefined
          ? {}
          : { lastInboundAt: persisted.lastInboundAt }),
        ...(persisted.lastOutboundAt === undefined
          ? {}
          : { lastOutboundAt: persisted.lastOutboundAt }),
        ...(paused && persisted.pausedUntilMs !== undefined
          ? { pausedUntil: new Date(persisted.pausedUntilMs).toISOString() }
          : {}),
        ...(persisted.lastError === undefined
          ? {}
          : { lastError: persisted.lastError }),
      },
      ...(this.loginAttempt === undefined ? {} : { login: this.loginAttempt }),
    }
  }

  async loginStart(params: { verifyPin?: boolean } = {}): Promise<WeixinChannelState> {
    if (this.shuttingDown || this.closed) {
      throw new Error("WeChat service is shutting down.")
    }
    this.cancelActiveLoginInternal("cancelled")

    const attemptId = `wxlogin_${randomUUID()}`
    const abort = new AbortController()
    const control: ActiveLoginControl = { attemptId, abort }
    this.activeLogin = control
    this.loginAttempt = {
      attemptId,
      state: "starting",
      message: "Requesting WeChat QR code...",
    }
    this.emitChanged()

    try {
      const qr = await this.client.fetchBotQrCode({
        localTokenList: this.store.listLocalTokenHistory(),
        verifyPin: params.verifyPin === true,
        signal: abort.signal,
      })
      if (this.activeLogin !== control || abort.signal.aborted) {
        return this.readState()
      }
      this.loginAttempt = {
        attemptId,
        state: "qr_ready",
        qrcodeUrl: qr.qrcode_img_content,
        message: "Scan this QR code with WeChat to connect.",
      }
      this.emitChanged()
      void this.runLoginPollLoop(control, qr.qrcode, params.verifyPin === true)
    } catch (error) {
      if (this.activeLogin === control) {
        this.activeLogin = undefined
        this.loginAttempt = {
          attemptId,
          state: "failed",
          message:
            error instanceof Error ? error.message : "Failed to start WeChat login.",
        }
        this.emitChanged()
      }
    }
    return this.readState()
  }

  loginSubmitPin(attemptId: string, pin: string): WeixinChannelState {
    const trimmed = pin.trim()
    if (!trimmed) {
      throw new Error("PIN code cannot be empty.")
    }
    const control = this.activeLogin
    if (!control || control.attemptId !== attemptId || !control.pinResolver) {
      throw new Error("No WeChat login is waiting for a PIN.")
    }
    const resolve = control.pinResolver
    control.pinResolver = undefined
    this.loginAttempt = {
      attemptId,
      state: "pin_submitted",
      ...(this.loginAttempt?.qrcodeUrl === undefined
        ? {}
        : { qrcodeUrl: this.loginAttempt.qrcodeUrl }),
      message: "Verifying PIN...",
    }
    this.emitChanged()
    resolve(trimmed)
    return this.readState()
  }

  loginCancel(attemptId: string): WeixinChannelState {
    if (this.activeLogin?.attemptId === attemptId) {
      this.cancelActiveLoginInternal("cancelled")
    } else if (this.loginAttempt?.attemptId === attemptId) {
      this.loginAttempt = undefined
      this.emitChanged()
    }
    return this.readState()
  }

  async updateSettings(patch: {
    enabled?: boolean
    capabilityMode?: WeixinCapabilityMode
  }): Promise<WeixinChannelState> {
    const previous = this.store.readState()
    const capabilityChanged =
      patch.capabilityMode !== undefined &&
      patch.capabilityMode !== previous.capabilityMode
    this.store.updateSettings({
      ...(patch.enabled === undefined ? {} : { enabled: patch.enabled }),
      ...(patch.capabilityMode === undefined
        ? {}
        : { capabilityMode: patch.capabilityMode }),
      ...(capabilityChanged ? { boundSessionId: null } : {}),
      ...(patch.enabled === true ? { pausedUntilMs: null, lastError: null } : {}),
    })

    if (capabilityChanged && previous.boundSessionId !== undefined) {
      await this.options.onCapabilityPolicyChanged?.(previous.boundSessionId)
    }

    if (patch.enabled === false) {
      await this.stopMonitor({ sendStopNotice: true })
    } else if (patch.enabled === true) {
      this.startMonitorIfReady()
    }
    this.emitChanged()
    return this.readState()
  }

  async disconnect(): Promise<WeixinChannelState> {
    this.cancelActiveLoginInternal("cancelled")
    await this.stopMonitor({ sendStopNotice: true })
    this.store.clearAccount()
    this.typingTicketCache.clear()
    this.runtimeStatus = "disconnected"
    this.loginAttempt = undefined
    this.emitChanged()
    return this.readState()
  }

  /**
   * Called immediately on first shutdown signal so long-polling aborts and
   * no new WeChat turns can prolong desktop/server shutdown.
   */
  beginShutdown(): void {
    this.shuttingDown = true
    this.cancelActiveLoginInternal("cancelled")
    this.monitorAbort?.abort()
    if (this.activeTurn) {
      this.clearTypingTimer(this.activeTurn)
      this.activeTurn.subscription.close()
      this.activeTurn = undefined
    }
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.beginShutdown()
    await this.stopMonitor({ sendStopNotice: true })
    await Promise.allSettled([this.dispatchChain, this.outboxChain])
    this.closed = true
    this.store.close()
  }

  private cancelActiveLoginInternal(finalState: "cancelled" | "failed"): void {
    const control = this.activeLogin
    if (!control) return
    this.activeLogin = undefined
    control.pinResolver = undefined
    control.abort.abort()
    if (this.loginAttempt?.attemptId === control.attemptId) {
      this.loginAttempt = {
        attemptId: control.attemptId,
        state: finalState,
      }
      this.emitChanged()
    }
  }

  private waitForPin(control: ActiveLoginControl): Promise<string | undefined> {
    return new Promise((resolve) => {
      if (control.abort.signal.aborted) {
        resolve(undefined)
        return
      }
      const onAbort = () => {
        control.pinResolver = undefined
        resolve(undefined)
      }
      control.abort.signal.addEventListener("abort", onAbort, { once: true })
      control.pinResolver = (pin: string) => {
        control.abort.signal.removeEventListener("abort", onAbort)
        resolve(pin)
      }
    })
  }

  private async runLoginPollLoop(
    control: ActiveLoginControl,
    initialQrCode: string,
    verifyPin: boolean,
  ): Promise<void> {
    let qrcode = initialQrCode
    let pollBaseUrl = this.client.defaultBaseUrl
    let pendingVerifyCode: string | undefined
    let refreshCount = 1
    const deadline = Date.now() + QR_LOGIN_TIMEOUT_MS

    while (
      Date.now() < deadline &&
      !control.abort.signal.aborted &&
      this.activeLogin === control
    ) {
      try {
        const status = await this.client.pollQrStatus({
          baseUrl: pollBaseUrl,
          qrcode,
          ...(pendingVerifyCode === undefined
            ? {}
            : { verifyCode: pendingVerifyCode }),
          signal: control.abort.signal,
        })
        if (control.abort.signal.aborted || this.activeLogin !== control) return

        if (status.status.includes("need_verifycode")) {
          const isRetry = pendingVerifyCode !== undefined
          this.loginAttempt = {
            attemptId: control.attemptId,
            state: "need_pin",
            ...(this.loginAttempt?.qrcodeUrl === undefined
              ? {}
              : { qrcodeUrl: this.loginAttempt.qrcodeUrl }),
            message: "Enter the PIN shown in WeChat on your phone.",
            ...(isRetry
              ? { pinError: "PIN did not match. Please try again." }
              : {}),
          }
          this.emitChanged()
          const entered = await this.waitForPin(control)
          if (!entered || control.abort.signal.aborted || this.activeLogin !== control) {
            return
          }
          pendingVerifyCode = entered
          continue
        }

        if (status.status === "scaned") {
          pendingVerifyCode = undefined
          this.loginAttempt = {
            attemptId: control.attemptId,
            state: "scanned",
            ...(this.loginAttempt?.qrcodeUrl === undefined
              ? {}
              : { qrcodeUrl: this.loginAttempt.qrcodeUrl }),
            message: "QR code scanned. Confirm on your phone.",
          }
          this.emitChanged()
        } else if (status.status === "scaned_but_redirect") {
          if (status.redirect_host) {
            pollBaseUrl = this.client.validateRedirectHost(status.redirect_host)
          }
        } else if (
          status.status === "expired" ||
          status.status === "verify_code_blocked"
        ) {
          pendingVerifyCode = undefined
          refreshCount += 1
          if (refreshCount > MAX_QR_REFRESH_COUNT) {
            this.activeLogin = undefined
            this.loginAttempt = {
              attemptId: control.attemptId,
              state: "expired",
              message:
                status.status === "verify_code_blocked"
                  ? "Too many incorrect PIN attempts. Start again."
                  : "QR code expired. Start again.",
            }
            this.emitChanged()
            return
          }
          const refreshed = await this.client.fetchBotQrCode({
            localTokenList: this.store.listLocalTokenHistory(),
            verifyPin,
            signal: control.abort.signal,
          })
          if (control.abort.signal.aborted || this.activeLogin !== control) return
          qrcode = refreshed.qrcode
          pollBaseUrl = this.client.defaultBaseUrl
          this.loginAttempt = {
            attemptId: control.attemptId,
            state: "qr_ready",
            qrcodeUrl: refreshed.qrcode_img_content,
            message:
              status.status === "verify_code_blocked"
                ? "PIN blocked. Scan the refreshed QR code."
                : "QR code refreshed. Scan with WeChat.",
          }
          this.emitChanged()
        } else if (status.status === "binded_redirect") {
          this.activeLogin = undefined
          this.loginAttempt = {
            attemptId: control.attemptId,
            state: "already_connected",
            message: "This WeChat ClawBot is already connected.",
          }
          this.emitChanged()
          this.startMonitorIfReady()
          return
        } else if (status.status === "confirmed") {
          const accountId = status.ilink_bot_id?.trim()
          const ownerUserId = status.ilink_user_id?.trim()
          const botToken = status.bot_token?.trim()
          if (!accountId || !ownerUserId || !botToken) {
            throw new Error(
              "WeChat login response is missing bot credentials or owner identity.",
            )
          }
          const resolvedBaseUrl = status.baseurl?.trim()
            ? this.client.validateBaseUrl(status.baseurl)
            : this.client.defaultBaseUrl
          await this.stopMonitor({ sendStopNotice: false })
          this.store.saveCredentials({
            accountId,
            ownerUserId,
            botToken,
            baseUrl: resolvedBaseUrl,
          })
          this.typingTicketCache.clear()
          this.activeLogin = undefined
          this.loginAttempt = {
            attemptId: control.attemptId,
            state: "confirmed",
            message: "WeChat connected.",
          }
          this.emitChanged()
          this.startMonitorIfReady()
          return
        }
      } catch (error) {
        if (control.abort.signal.aborted || this.activeLogin !== control) return
        this.activeLogin = undefined
        this.loginAttempt = {
          attemptId: control.attemptId,
          state: "failed",
          message:
            error instanceof Error ? error.message : "WeChat login failed.",
        }
        this.emitChanged()
        return
      }

      await sleepWithAbort(1_000, control.abort.signal)
    }

    if (this.activeLogin === control && !control.abort.signal.aborted) {
      this.activeLogin = undefined
      this.loginAttempt = {
        attemptId: control.attemptId,
        state: "expired",
        message: "WeChat login timed out. Try again.",
      }
      this.emitChanged()
    }
  }

  startMonitorIfReady(): void {
    if (this.shuttingDown || this.closed || this.monitorTask) return
    const creds = this.store.readCredentials()
    const state = this.store.readState()
    if (!creds || !state.enabled) {
      this.runtimeStatus = "disconnected"
      return
    }
    const abort = new AbortController()
    this.monitorAbort = abort
    this.runtimeStatus = "connecting"
    this.emitChanged()
    this.monitorTask = this.runMonitorLoop(creds, abort.signal).finally(() => {
      if (this.monitorAbort === abort) {
        this.monitorAbort = undefined
        this.monitorTask = undefined
      }
      if (!this.shuttingDown && !this.closed) {
        const persisted = this.store.readState()
        if (!persisted.enabled) {
          this.runtimeStatus = "disconnected"
        }
        this.emitChanged()
      }
    })
  }

  private async stopMonitor(opts: { sendStopNotice: boolean }): Promise<void> {
    const creds = this.store.readCredentials()
    const abort = this.monitorAbort
    const task = this.monitorTask
    this.monitorAbort = undefined
    this.monitorTask = undefined
    abort?.abort()
    if (task) {
      await task.catch(() => {})
    }
    if (opts.sendStopNotice && creds) {
      await this.client
        .notifyStop({
          baseUrl: creds.baseUrl,
          token: creds.botToken,
          timeoutMs: 2_000,
        })
        .catch(() => {})
    }
    this.runtimeStatus = "disconnected"
  }

  private async reconcileOnStartup(creds: WeixinCredentials): Promise<void> {
    this.store.markInFlightOutboxUnknown()

    const inflightInbox = this.store.listInboxByStatus([
      "dispatching",
      "admitted",
    ])
    for (const record of inflightInbox) {
      if (record.sessionId && record.turnId) {
        const stored = await this.options.threadStore.readThread(
          record.sessionId,
        )
        if (stored) {
          const outcome = extractStoredTurnOutcome(stored, record.turnId)
          if (outcome.state === "completed") {
            this.enqueueFinalReply(
              record,
              creds.ownerUserId,
              outcome.text ?? "(No reply)",
            )
            this.store.updateInbox(record.dedupKey, { status: "completed" })
            continue
          }
          if (outcome.state === "failed") {
            this.enqueueFinalReply(
              record,
              creds.ownerUserId,
              `Task failed: ${outcome.message}`,
            )
            this.store.updateInbox(record.dedupKey, { status: "failed" })
            continue
          }
        }
      }
      // Never auto-replay tasks whose execution may have already started.
      this.store.updateInbox(record.dedupKey, { status: "interrupted" })
    }

    this.scheduleOutboxDrain(creds)

    const pendingReceived = this.store.listInboxByStatus(["received"])
    for (const record of pendingReceived) {
      this.scheduleDispatch(record, creds)
    }
  }

  private async runMonitorLoop(
    creds: WeixinCredentials,
    signal: AbortSignal,
  ): Promise<void> {
    await this.reconcileOnStartup(creds)
    if (signal.aborted) return

    try {
      await this.client.notifyStart({
        baseUrl: creds.baseUrl,
        token: creds.botToken,
        signal,
      })
    } catch (error) {
      if (signal.aborted) return
      this.log(`[weixin] notifyStart warning: ${String(error)}`)
    }

    let nextTimeoutMs: number | undefined
    let consecutiveFailures = 0

    while (!signal.aborted && !this.shuttingDown) {
      const state = this.store.readState()
      if (!state.enabled) return

      if (state.pausedUntilMs !== undefined && state.pausedUntilMs > Date.now()) {
        this.runtimeStatus = "paused"
        this.emitChanged()
        await sleepWithAbort(
          Math.min(state.pausedUntilMs - Date.now(), 60_000),
          signal,
        )
        continue
      }
      if (state.pausedUntilMs !== undefined) {
        this.store.updateSettings({ pausedUntilMs: null, lastError: null })
      }

      try {
        const resp = await this.client.getUpdates({
          baseUrl: creds.baseUrl,
          token: creds.botToken,
          getUpdatesBuf: state.getUpdatesBuf,
          ...(nextTimeoutMs === undefined ? {} : { timeoutMs: nextTimeoutMs }),
          signal,
        })
        if (signal.aborted || this.shuttingDown) return

        const isError =
          (resp.ret !== undefined && resp.ret !== 0) ||
          (resp.errcode !== undefined && resp.errcode !== 0)
        if (isError) {
          if (
            resp.errcode === STALE_TOKEN_ERRCODE ||
            resp.ret === STALE_TOKEN_ERRCODE
          ) {
            const pausedUntilMs = Date.now() + STALE_TOKEN_PAUSE_MS
            this.store.updateSettings({
              pausedUntilMs,
              lastError:
                "WeChat bot token expired (-14). Reconnect WeChat in settings.",
            })
            this.runtimeStatus = "paused"
            this.emitChanged()
            continue
          }
          consecutiveFailures += 1
          this.store.updateSettings({
            lastError: `WeChat poll error (${resp.errcode ?? resp.ret}): ${resp.errmsg ?? "unknown"}`,
          })
          this.runtimeStatus = "error"
          this.emitChanged()
          await sleepWithAbort(
            consecutiveFailures >= MAX_CONSECUTIVE_POLL_FAILURES
              ? (this.options.pollBackoffDelayMs ?? POLL_BACKOFF_DELAY_MS)
              : (this.options.pollRetryDelayMs ?? POLL_RETRY_DELAY_MS),
            signal,
          )
          continue
        }

        consecutiveFailures = 0
        if (this.runtimeStatus !== "connected" || state.lastError !== undefined) {
          this.runtimeStatus = "connected"
          if (state.lastError !== undefined) {
            this.store.updateSettings({ lastError: null })
          }
          this.emitChanged()
        }

        if (
          resp.longpolling_timeout_ms !== undefined &&
          resp.longpolling_timeout_ms > 0
        ) {
          nextTimeoutMs = resp.longpolling_timeout_ms
        }

        const nextCursor = resp.get_updates_buf ?? state.getUpdatesBuf
        const validEntries = this.filterInboundMessages(
          creds,
          resp.msgs ?? [],
        )

        if (nextCursor !== state.getUpdatesBuf || validEntries.length > 0) {
          const inserted = this.store.recordUpdatesBatch(
            nextCursor,
            validEntries,
          )
          if (inserted.length > 0) {
            this.emitChanged()
            for (const record of inserted) {
              this.scheduleDispatch(record, creds)
            }
          }
        }
      } catch (error) {
        if (signal.aborted || this.shuttingDown) return
        consecutiveFailures += 1
        this.store.updateSettings({
          lastError:
            error instanceof Error ? error.message : "WeChat poll failed.",
        })
        this.runtimeStatus = "error"
        this.emitChanged()
        await sleepWithAbort(
          consecutiveFailures >= MAX_CONSECUTIVE_POLL_FAILURES
            ? (this.options.pollBackoffDelayMs ?? POLL_BACKOFF_DELAY_MS)
            : (this.options.pollRetryDelayMs ?? POLL_RETRY_DELAY_MS),
          signal,
        )
      }
    }
  }

  private filterInboundMessages(
    creds: WeixinCredentials,
    messages: readonly WeixinMessage[],
  ): NewWeixinInboxEntry[] {
    const accepted: NewWeixinInboxEntry[] = []
    for (const msg of messages) {
      if (msg.message_type !== WeixinMessageType.USER) continue
      const senderId = msg.from_user_id?.trim() ?? ""
      if (!creds.ownerUserId || senderId !== creds.ownerUserId) {
        this.log(
          `[weixin] rejected inbound message from unauthorized sender`,
        )
        continue
      }
      const messageId = msg.message_id?.trim() ?? ""
      const contextToken = msg.context_token?.trim() ?? ""
      if (!messageId || !contextToken) {
        this.log(
          `[weixin] ignored inbound message missing message_id or context_token`,
        )
        continue
      }
      const extracted = extractInboundText(msg)
      const bodyText = extracted.hasTextContent
        ? extracted.unsupportedLabels.length > 0
          ? `${extracted.text}\n\n[Unsupported attachments omitted: ${extracted.unsupportedLabels.join(", ")}]`
          : extracted.text
        : extracted.unsupportedLabels.length > 0
          ? `__UNSUPPORTED_MEDIA__:${extracted.unsupportedLabels.join(", ")}`
          : ""
      if (!bodyText) continue

      accepted.push({
        dedupKey: `${creds.accountId}:${senderId}:${messageId}`,
        accountId: creds.accountId,
        senderId,
        messageId,
        contextToken,
        bodyText,
        contentHash: contentHashOf(bodyText),
      })
    }
    return accepted
  }

  private scheduleDispatch(
    record: WeixinInboxRecord,
    creds: WeixinCredentials,
  ): void {
    this.dispatchChain = this.dispatchChain
      .then(() => this.dispatchInboxRecord(record, creds))
      .catch((error) => {
        this.log(`[weixin] dispatch error: ${String(error)}`)
      })
  }

  private async dispatchInboxRecord(
    record: WeixinInboxRecord,
    creds: WeixinCredentials,
  ): Promise<void> {
    if (this.shuttingDown || this.closed) return

    if (record.bodyText.startsWith("__UNSUPPORTED_MEDIA__:")) {
      const kinds = record.bodyText.slice("__UNSUPPORTED_MEDIA__:".length)
      this.store.updateInbox(record.dedupKey, { status: "completed" })
      this.enqueueFinalReply(
        record,
        creds.ownerUserId,
        `WeChat channel currently supports text and voice transcripts only (received: ${kinds}).`,
      )
      this.scheduleOutboxDrain(creds)
      return
    }

    const trimmed = record.bodyText.trim()
    if (trimmed.startsWith("/")) {
      await this.handleSlashCommand(record, trimmed, creds)
      return
    }

    const sessionId = await this.ensureBoundSession()
    const requestId = deterministicRequestId(record.dedupKey)
    this.store.updateInbox(record.dedupKey, {
      status: "dispatching",
      sessionId,
      requestId,
    })

    // Subscribe BEFORE admitting so we never miss a fast turn completion.
    let tracking: ActiveTurnTracking | undefined
    const subscription = this.options.eventHub.subscribe(
      sessionId,
      (delivery) => {
        if (!tracking || tracking.settled) return
        if (delivery.kind === "reset") {
          const current = tracking
          current.settled = true
          this.finishActiveTurn(current)
          this.store.updateInbox(current.inbox.dedupKey, {
            status: "interrupted",
          })
          return
        }
        if (delivery.kind !== "durable") return
        for (const envelope of delivery.events) {
          if (
            envelope.type === EventType.TurnCompleted &&
            envelope.data.turnId === tracking.turnId
          ) {
            const current = tracking
            current.settled = true
            void this.onTrackedTurnCompleted(current, creds)
            return
          }
        }
      },
    )

    if (!this.options.handlers.execSession) {
      subscription.close()
      this.store.updateInbox(record.dedupKey, { status: "failed" })
      this.enqueueFinalReply(
        record,
        creds.ownerUserId,
        "WeChat execution is unavailable on this server.",
      )
      this.scheduleOutboxDrain(creds)
      return
    }

    const result = await this.options.handlers.execSession({
      sessionId,
      requestId,
      role: "user",
      content: createUserInput(record.bodyText),
      approvalMode: "noninteractive-deny",
    })

    if (!result.ok) {
      subscription.close()
      const reason =
        typeof result.error.details === "object" &&
        result.error.details !== null &&
        "reason" in result.error.details
          ? (result.error.details as { reason?: string }).reason
          : undefined
      if (reason === "session_busy") {
        this.store.updateInbox(record.dedupKey, { status: "rejected" })
        this.enqueueFinalReply(
          record,
          creds.ownerUserId,
          "A task is currently running. Please wait for it to finish, or send /cancel.",
        )
        this.scheduleOutboxDrain(creds)
        return
      }
      this.store.updateInbox(record.dedupKey, { status: "failed" })
      this.enqueueFinalReply(
        record,
        creds.ownerUserId,
        `Could not start task: ${result.error.message}`,
      )
      this.scheduleOutboxDrain(creds)
      return
    }

    const turnId = result.value.turnId
    this.store.updateInbox(record.dedupKey, {
      status: "admitted",
      sessionId,
      requestId,
      turnId,
    })

    tracking = {
      inbox: record,
      sessionId,
      turnId,
      subscription,
      settled: false,
    }
    this.activeTurn = tracking
    void this.startTypingKeepalive(tracking, creds)

    // Guard against the turn completing between execSession and tracking assignment.
    const stored = await this.options.threadStore.readThread(sessionId)
    if (stored && !tracking.settled) {
      const outcome = extractStoredTurnOutcome(stored, turnId)
      if (
        outcome.state === "completed" ||
        outcome.state === "failed" ||
        outcome.state === "interrupted"
      ) {
        tracking.settled = true
        await this.onTrackedTurnCompleted(tracking, creds)
      }
    }
  }

  private async handleSlashCommand(
    record: WeixinInboxRecord,
    commandText: string,
    creds: WeixinCredentials,
  ): Promise<void> {
    const command = commandText.split(/\s+/)[0]?.toLowerCase() ?? ""
    const state = this.store.readState()

    if (command === "/help") {
      const modeLabel =
        state.capabilityMode === "read_only"
          ? "read_only (workspace read/search)"
          : "chat_only (no local tools)"
      this.store.updateInbox(record.dedupKey, { status: "completed" })
      this.enqueueFinalReply(
        record,
        creds.ownerUserId,
        [
          "Yakitori WeChat commands:",
          "/status - show current session & mode",
          "/cancel - cancel the running WeChat task",
          "/new - start a fresh WeChat session",
          "/help - show this message",
          "",
          `Current mode: ${modeLabel}`,
        ].join("\n"),
      )
      this.scheduleOutboxDrain(creds)
      return
    }

    if (command === "/status") {
      const active = this.activeTurn
      const lines = [
        `Mode: ${state.capabilityMode === "read_only" ? "read_only" : "chat_only"}`,
        `Session: ${state.boundSessionId ?? "(not created yet)"}`,
        `Task: ${active ? `running (${active.turnId})` : "idle"}`,
      ]
      this.store.updateInbox(record.dedupKey, { status: "completed" })
      this.enqueueFinalReply(record, creds.ownerUserId, lines.join("\n"))
      this.scheduleOutboxDrain(creds)
      return
    }

    if (command === "/cancel") {
      const active = this.activeTurn
      if (!active) {
        this.store.updateInbox(record.dedupKey, { status: "completed" })
        this.enqueueFinalReply(
          record,
          creds.ownerUserId,
          "No WeChat task is currently running.",
        )
        this.scheduleOutboxDrain(creds)
        return
      }
      const cancelled = await this.options.handlers.cancelTurn({
        sessionId: active.sessionId,
      })
      this.store.updateInbox(record.dedupKey, { status: "completed" })
      this.enqueueFinalReply(
        record,
        creds.ownerUserId,
        cancelled.ok
          ? "Cancellation requested for the current WeChat task."
          : `Could not cancel task: ${cancelled.error.message}`,
      )
      this.scheduleOutboxDrain(creds)
      return
    }

    if (command === "/new") {
      if (this.activeTurn) {
        this.store.updateInbox(record.dedupKey, { status: "rejected" })
        this.enqueueFinalReply(
          record,
          creds.ownerUserId,
          "Wait for the current task to finish or send /cancel before starting a new session.",
        )
        this.scheduleOutboxDrain(creds)
        return
      }
      const sessionId = await this.createFreshBoundSession()
      this.store.updateInbox(record.dedupKey, {
        status: "completed",
        sessionId,
      })
      this.enqueueFinalReply(
        record,
        creds.ownerUserId,
        `Started a new WeChat session (${sessionId}).`,
      )
      this.scheduleOutboxDrain(creds)
      return
    }

    this.store.updateInbox(record.dedupKey, { status: "completed" })
    this.enqueueFinalReply(
      record,
      creds.ownerUserId,
      `Unknown command: ${command}. Send /help for available commands.`,
    )
    this.scheduleOutboxDrain(creds)
  }

  private async ensureBoundSession(): Promise<string> {
    const persisted = this.store.readState()
    if (persisted.boundSessionId) {
      const meta = await this.options.threadStore.readThreadMetadata(
        persisted.boundSessionId,
      )
      if (meta) {
        const sidebar = await this.options.handlers.readSidebar()
        const archived =
          sidebar.ok &&
          sidebar.value.entries[persisted.boundSessionId]?.archived === true
        if (!archived) {
          this.store.recordBoundSession(persisted.boundSessionId)
          return persisted.boundSessionId
        }
      }
    }
    return this.createFreshBoundSession()
  }

  private async createFreshBoundSession(): Promise<string> {
    const reservedId = createSessionId()
    const capabilityMode = this.store.readState().capabilityMode
    // Record ownership BEFORE createSession instantiates the turn processor
    // so the restricted capability policy applies from the very first turn.
    this.store.recordBoundSession(reservedId, capabilityMode)
    const created = await this.options.handlers.createSession(
      { title: "WeChat" },
      reservedId,
    )
    if (!created.ok) {
      throw new Error(
        `Could not create WeChat session: ${created.error.message}`,
      )
    }
    const sessionId = created.value.session.id
    this.store.recordBoundSession(sessionId, capabilityMode)
    this.store.updateSettings({ boundSessionId: sessionId })
    this.emitChanged()
    return sessionId
  }

  private async onTrackedTurnCompleted(
    tracking: ActiveTurnTracking,
    creds: WeixinCredentials,
  ): Promise<void> {
    this.finishActiveTurn(tracking)
    await this.sendCancelTyping(tracking, creds)

    const stored = await this.options.threadStore.readThread(tracking.sessionId)
    if (!stored) {
      this.store.updateInbox(tracking.inbox.dedupKey, { status: "failed" })
      this.enqueueFinalReply(
        tracking.inbox,
        creds.ownerUserId,
        "The WeChat session is no longer available.",
      )
      this.scheduleOutboxDrain(creds)
      return
    }

    const outcome = extractStoredTurnOutcome(stored, tracking.turnId)
    if (outcome.state === "completed") {
      this.store.updateInbox(tracking.inbox.dedupKey, { status: "completed" })
      this.enqueueFinalReply(
        tracking.inbox,
        creds.ownerUserId,
        outcome.text ?? "(No reply)",
      )
    } else if (outcome.state === "failed") {
      this.store.updateInbox(tracking.inbox.dedupKey, { status: "failed" })
      this.enqueueFinalReply(
        tracking.inbox,
        creds.ownerUserId,
        `Task failed: ${outcome.message}`,
      )
    } else {
      this.store.updateInbox(tracking.inbox.dedupKey, { status: "interrupted" })
      this.enqueueFinalReply(
        tracking.inbox,
        creds.ownerUserId,
        outcome.state === "interrupted" && outcome.reason
          ? `Task interrupted: ${outcome.reason}`
          : "Task was interrupted.",
      )
    }
    this.scheduleOutboxDrain(creds)
  }

  private finishActiveTurn(tracking: ActiveTurnTracking): void {
    this.clearTypingTimer(tracking)
    tracking.subscription.close()
    if (this.activeTurn === tracking) {
      this.activeTurn = undefined
    }
  }

  private clearTypingTimer(tracking: ActiveTurnTracking): void {
    if (tracking.typingTimer !== undefined) {
      clearInterval(tracking.typingTimer)
      tracking.typingTimer = undefined
    }
  }

  private async startTypingKeepalive(
    tracking: ActiveTurnTracking,
    creds: WeixinCredentials,
  ): Promise<void> {
    if (tracking.settled || this.shuttingDown) return
    let ticket = this.typingTicketCache.get(creds.ownerUserId)
    if (!ticket) {
      try {
        const config = await this.client.getConfig({
          baseUrl: creds.baseUrl,
          token: creds.botToken,
          ilinkUserId: creds.ownerUserId,
          contextToken: tracking.inbox.contextToken,
          signal: this.monitorAbort?.signal,
        })
        if (config.typing_ticket?.trim()) {
          ticket = config.typing_ticket.trim()
          this.typingTicketCache.set(creds.ownerUserId, ticket)
        }
      } catch {
        return
      }
    }
    if (!ticket || tracking.settled || this.shuttingDown) return
    tracking.typingTicket = ticket
    const sendPulse = () => {
      if (tracking.settled || this.shuttingDown || !tracking.typingTicket) return
      void this.client
        .sendTyping({
          baseUrl: creds.baseUrl,
          token: creds.botToken,
          ilinkUserId: creds.ownerUserId,
          typingTicket: tracking.typingTicket,
          status: WeixinTypingStatus.TYPING,
          signal: this.monitorAbort?.signal,
        })
        .catch(() => {})
    }
    sendPulse()
    tracking.typingTimer = setInterval(sendPulse, TYPING_KEEPALIVE_MS)
    tracking.typingTimer.unref()
  }

  private async sendCancelTyping(
    tracking: ActiveTurnTracking,
    creds: WeixinCredentials,
  ): Promise<void> {
    if (!tracking.typingTicket) return
    await this.client
      .sendTyping({
        baseUrl: creds.baseUrl,
        token: creds.botToken,
        ilinkUserId: creds.ownerUserId,
        typingTicket: tracking.typingTicket,
        status: WeixinTypingStatus.CANCEL,
      })
      .catch(() => {})
  }

  private enqueueFinalReply(
    inbox: WeixinInboxRecord,
    toUserId: string,
    rawText: string,
  ): void {
    const filtered = filterWeixinMarkdown(rawText) || rawText.trim() || "(Empty reply)"
    const chunks = chunkWeixinText(filtered)
    this.store.enqueueOutbox(
      chunks.map((chunk, chunkIndex) => ({
        inboxKey: inbox.dedupKey,
        toUserId,
        contextToken: inbox.contextToken,
        clientId: `yakitori-wx-${createHash("sha256")
          .update(`${inbox.dedupKey}:${chunkIndex}`)
          .digest("hex")
          .slice(0, 24)}`,
        chunkIndex,
        bodyText: chunk,
      })),
    )
  }

  private scheduleOutboxDrain(creds: WeixinCredentials): void {
    this.outboxChain = this.outboxChain
      .then(() => this.drainOutbox(creds))
      .catch((error) => {
        this.log(`[weixin] outbox drain error: ${String(error)}`)
      })
  }

  private async drainOutbox(creds: WeixinCredentials): Promise<void> {
    if (this.shuttingDown || this.closed) return
    const pending = this.store.listPendingOutbox()
    for (const item of pending) {
      if (this.shuttingDown || this.closed) return
      const state = this.store.readState()
      if (!state.enabled) return
      if (state.pausedUntilMs !== undefined && state.pausedUntilMs > Date.now()) {
        return
      }
      this.store.markOutboxSending(item.id)
      try {
        await this.client.sendMessage({
          baseUrl: creds.baseUrl,
          token: creds.botToken,
          toUserId: item.toUserId,
          text: item.bodyText,
          contextToken: item.contextToken,
          clientId: item.clientId,
          signal: this.monitorAbort?.signal,
        })
        this.store.markOutboxSent(item.id)
        this.emitChanged()
      } catch (error) {
        const message =
          error instanceof Error ? error.message : String(error)
        const isTimeoutOrAbort =
          error instanceof Error && error.name === "AbortError"
        if (isTimeoutOrAbort) {
          this.store.markOutboxOutcome(item.id, "unknown", message)
        } else if (item.attempts + 1 >= MAX_OUTBOX_ATTEMPTS) {
          this.store.markOutboxOutcome(item.id, "failed", message)
        } else {
          this.store.markOutboxOutcome(item.id, "pending", message)
        }
        this.store.updateSettings({ lastError: message })
        this.emitChanged()
      }
    }
  }
}

export function createWeixinService(
  options: WeixinServiceOptions,
): WeixinService {
  return new WeixinService(options)
}

export { ILINK_DEFAULT_BASE_URL }
