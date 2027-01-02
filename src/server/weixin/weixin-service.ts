import { createHash, randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { answerText, type StoredThread } from "../../core/index.ts"
import type { AgentThread } from "../../core/agent-thread.ts"
import type { RolloutAssets } from "../../core/rollout-assets.ts"
import { createUserInput, type InputContent } from "../../core/user-input.ts"
import { isKernelEvent } from "../../kernel/events.ts"
import { createSessionId, EventType } from "../../kernel/index.ts"
import { ATTACHMENT_FILE_SAFETY_BYTES } from "../../protocol/attachment-upload.ts"
import type { ModelSelection } from "../../protocol/event-primitives.ts"
import type { MateModeState, MateWorkMode } from "../../protocol/mate-mode.ts"
import type { RuntimePermissionRequest } from "../../protocol/permissions.ts"
import type {
  WeixinCapabilityMode,
  WeixinChannelState,
  WeixinConnectionStatus,
  WeixinLoginAttempt,
  WeixinRpcParams,
  WeixinTarget,
} from "../../protocol/weixin.ts"
import { ConfigurationError } from "../config-errors.ts"
import type {
  SessionDelivery,
  SessionEventHub,
  SessionEventSubscription,
} from "../event-hub.ts"
import { ApiErrorCode } from "../protocol.ts"
import type { ServerHandlers } from "../session-handler-contract.ts"
import { ApiBoundaryError } from "../thread-handler-errors.ts"
import { prepareWeixinInput } from "./attachments.ts"
import {
  confirmationPattern,
  confirmationReply,
  proposalMessage,
} from "./automation-tool.ts"
import {
  type ExternalPermission,
  type ExternalTurnState,
  readExternalTurn,
  respondExternalPermission,
  submitExternalTurn,
  watchExternalTurn,
} from "./external-turn.ts"
import {
  chunkWeixinText,
  extractInboundText,
  filterWeixinMarkdown,
  weixinCommand,
  weixinPermissionPrompt,
} from "./format.ts"
import {
  createILinkClient,
  ILINK_DEFAULT_BASE_URL,
  type ILinkClient,
  STALE_TOKEN_ERRCODE,
  type WeixinMessage,
  type WeixinMessageItem,
  WeixinMessageItemType,
  WeixinMessageType,
  WeixinTypingStatus,
} from "./ilink-client.ts"
import { createWeixinProgress } from "./progress.ts"
import { readWeixinFile } from "./send-file.ts"
import {
  type NewWeixinInboxEntry,
  type WeixinCredentials,
  type WeixinInboxRecord,
  WeixinStore,
} from "./weixin-store.ts"
import { WeixinWorkspace, type WorkspaceOptions } from "./workspace.ts"
import type { TaskNotice } from "../mate-tasks.ts"

const STALE_TOKEN_PAUSE_MS = 60 * 60 * 1000
const QR_LOGIN_TIMEOUT_MS = 8 * 60 * 1000
const MAX_QR_REFRESH_COUNT = 3
const MAX_CONSECUTIVE_POLL_FAILURES = 3
const POLL_RETRY_DELAY_MS = 2_000
const POLL_BACKOFF_DELAY_MS = 30_000
const TYPING_KEEPALIVE_MS = 5_000
const MAX_OUTBOX_ATTEMPTS = 3

const accessLabels: Record<WeixinCapabilityMode, string> = {
  chat_only: "仅聊天（无本地工具）",
  read_only: "只读（查看和搜索工作区）",
  automation: "自动化（需本人确认）",
  super_agent: "完整访问",
}
const modeHelp =
  "/mode 查看工作模式，/mode super 开启 Super Agent，/mode normal 恢复普通模式。"

export type WeixinServiceOptions = WorkspaceOptions &
  Readonly<{
    directory: string
    internalRoots: readonly string[]
    rolloutAssets: RolloutAssets
    mateMode: (sessionId: string, mode?: MateWorkMode) => Promise<MateModeState>
    getThread: (sessionId: string) => AgentThread | undefined
    handlers: Pick<
      ServerHandlers,
      | "createSession"
      | "execSession"
      | "automations"
      | "admitInput"
      | "steerInput"
      | "cancelTurn"
      | "resolvePermission"
    >
    listPendingPermissions: (
      sessionId: string,
    ) => readonly RuntimePermissionRequest[]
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
  external?: true
  subscription: Pick<SessionEventSubscription, "close">
  permissions: Map<string, RuntimePermissionRequest | ExternalPermission>
  progress: ReturnType<typeof createWeixinProgress>
  typingTimer?: ReturnType<typeof setInterval> | undefined
  typingTicket?: string | undefined
  settled: boolean
}

function deterministicRequestId(dedupKey: string): string {
  const digest = createHash("sha256")
    .update(dedupKey)
    .digest("hex")
    .slice(0, 32)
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

function extractStoredTurnOutcome(
  stored: StoredThread,
  turnId: string,
):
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
  private readonly workspace: WeixinWorkspace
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
  private readonly deferredInputs = new Map<string, () => void>()
  private admitting: string | undefined
  private transfer: AbortController | undefined
  private typingTicketCache = new Map<string, string>()

  constructor(options: WeixinServiceOptions) {
    this.options = options
    this.log = options.log ?? (() => {})
    this.store = new WeixinStore(options.directory)
    this.workspace = new WeixinWorkspace(this.store, options)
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

  collaborationScope(id: string, turnId?: string) {
    if (this.closed) return undefined
    const managed = this.store.readBoundSessionCapabilityMode(id)
    const live =
      this.activeTurn?.sessionId === id && this.activeTurn.turnId === turnId
    if (!managed && this.admitting !== id && !live) return undefined
    const state = this.store.readState()
    const targets =
      state.enabled &&
      state.capabilityMode === "super_agent" &&
      state.boundSessionId === id &&
      (this.admitting === id || live)
        ? this.workspace.delegationTargets()
        : []
    return {
      targets,
      remember: (recipient: string) =>
        this.store.rememberRecipient(id, recipient),
      owns: (recipient: string) => this.store.ownsRecipient(id, recipient),
    }
  }

  resolveSessionCapabilityPolicy(
    sessionId: string,
  ): WeixinCapabilityMode | undefined {
    if (this.closed) return undefined
    const recorded = this.store.readBoundSessionCapabilityMode(sessionId)
    if (recorded === undefined) return undefined
    // A change never upgrades an existing conversation, even after a restart.
    const current = this.store.readState().capabilityMode
    if (current === "automation" || recorded === "automation")
      return current === recorded ? recorded : "chat_only"
    if (current === "chat_only" || recorded === "chat_only") return "chat_only"
    return recorded === "super_agent" ? current : recorded
  }

  automationOwner(sessionId?: string) {
    if (this.shuttingDown || this.closed) return
    const state = this.store.readState()
    if (
      !state.enabled ||
      !state.boundSessionId ||
      state.capabilityMode !== "automation" ||
      (sessionId && sessionId !== state.boundSessionId) ||
      this.resolveSessionCapabilityPolicy(state.boundSessionId) !== "automation"
    )
      return
    const credentials = this.store.readCredentials()
    if (
      !credentials ||
      credentials.accountId !== state.accountId ||
      credentials.ownerUserId !== state.ownerUserId
    )
      return
    return JSON.stringify([
      credentials.accountId,
      credentials.ownerUserId,
      credentials.connectedAt,
    ])
  }

  private revokeAutomation() {
    const owner = this.automationOwner()
    if (owner) this.options.handlers.automations?.revoke(owner)
  }

  notifyTask({ source, sourceTurn, target, messageId, text }: TaskNotice) {
    if (this.shuttingDown || this.closed) return
    const state = this.store.readState()
    const inbox = this.store.findInboxByTurn(source, sourceTurn)
    const creds = this.store.readCredentials()
    if (
      !state.enabled ||
      state.capabilityMode !== "super_agent" ||
      state.boundSessionId !== source ||
      !this.store.ownsRecipient(source, target) ||
      !creds ||
      !inbox ||
      inbox.senderId !== creds.ownerUserId ||
      inbox.accountId !== creds.accountId ||
      inbox.createdAt < creds.connectedAt
    )
      return
    const clientId = deterministicRequestId(`${inbox.dedupKey}:${messageId}`)
    if (!this.store.hasOutboxClient(clientId))
      this.store.enqueueOutbox([
        {
          inboxKey: inbox.dedupKey,
          toUserId: creds.ownerUserId,
          contextToken: inbox.contextToken,
          clientId,
          chunkIndex: 0,
          bodyText: text,
        },
      ])
    this.scheduleOutboxDrain(creds)
  }

  async deliverAutomation(owner: string, id: string, summary: string) {
    const c = this.store.readCredentials()
    if (!c || this.automationOwner() !== owner)
      throw new Error("WeChat authorization expired.")
    const contextToken = this.store.latestContext(c.accountId, c.ownerUserId)
    if (!contextToken) throw new Error("No reply context.")
    const chunks = chunkWeixinText(filterWeixinMarkdown(summary))
    for (const [index, body] of chunks.entries()) {
      if (this.automationOwner() !== owner)
        throw new Error("WeChat authorization expired.")
      await this.client.sendMessage({
        baseUrl: c.baseUrl,
        token: c.botToken,
        toUserId: c.ownerUserId,
        text: body,
        contextToken,
        clientId: `${id}-${index}`,
        signal: this.monitorAbort?.signal,
      })
    }
  }

  readState(): WeixinChannelState {
    const creds = this.store.readCredentials()
    const persisted = this.store.readState()
    if (!creds) {
      return {
        ...(this.loginAttempt === undefined
          ? {}
          : { login: this.loginAttempt }),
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
        ...this.workspace.accountSettings(persisted.boundSessionId),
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

  async loginStart(
    params: { verifyPin?: boolean } = {},
  ): Promise<WeixinChannelState> {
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
            error instanceof Error
              ? error.message
              : "Failed to start WeChat login.",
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

  // Binding and policy changes must not race session creation or admission.
  private serializeDispatch<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.dispatchChain.then(operation)
    this.dispatchChain = result.then(
      () => {},
      () => {},
    )
    return result
  }

  private async retireSession(sessionId: string): Promise<void> {
    const active = this.activeTurn
    if (active?.sessionId === sessionId) {
      active.settled = true
      this.finishActiveTurn(active)
      this.store.updateInbox(active.inbox.dedupKey, { status: "interrupted" })
      if (active.external) {
        await this.options.engines
          .cancel({ sessionId, turnId: active.turnId })
          .catch((error) =>
            this.log(`[weixin] cancel failed: ${String(error)}`),
          )
      } else if (!this.store.readBoundSessionCapabilityMode(sessionId)) {
        // A shared desktop thread keeps its actor. Retire only the turn
        // admitted through this pairing.
        await this.options.handlers.cancelTurn({
          sessionId,
          turnId: active.turnId,
        })
      }
    }
    if (
      this.store.readBoundSessionCapabilityMode(sessionId) &&
      !this.options.engines.hasSession(sessionId)
    )
      await this.options.onCapabilityPolicyChanged?.(sessionId)
  }

  updateSettings(
    patch: WeixinRpcParams["weixin/updateSettings"],
  ): Promise<WeixinChannelState> {
    if (
      patch.enabled === false ||
      (patch.capabilityMode &&
        patch.capabilityMode !== this.store.readState().capabilityMode)
    )
      this.transfer?.abort()
    return this.serializeDispatch(() => this.applySettings(patch))
  }

  private async applySettings(
    patch: WeixinRpcParams["weixin/updateSettings"],
  ): Promise<WeixinChannelState> {
    const previous = this.store.readState()
    if (
      patch.policy !== undefined ||
      patch.capabilityMode === "super_agent" ||
      patch.capabilityMode === "automation"
    ) {
      const creds = this.store.readCredentials()
      if (
        !creds ||
        patch.expectedAccountId !== creds.accountId ||
        patch.expectedOwnerUserId !== creds.ownerUserId ||
        previous.accountId !== creds.accountId ||
        previous.ownerUserId !== creds.ownerUserId
      ) {
        throw new ConfigurationError(
          "WeChat account changed. Check the connected account before granting access.",
        )
      }
    }
    const capabilityChanged =
      patch.capabilityMode !== undefined &&
      patch.capabilityMode !== previous.capabilityMode
    if (patch.policy) {
      if ((patch.capabilityMode ?? previous.capabilityMode) !== "super_agent")
        throw new ConfigurationError(
          "Grant WeChat full access before saving its settings.",
        )
      if (!isDeepStrictEqual(patch.policy, this.store.workspace().policy)) {
        if (this.activeTurn)
          throw new ConfigurationError(
            "Wait for the current WeChat task to finish before changing its settings.",
          )
        await this.workspace.setPolicy(
          patch.policy,
          capabilityChanged ? undefined : previous.boundSessionId,
        )
      }
    }
    if (capabilityChanged || patch.enabled === false) this.revokeAutomation()
    const current = this.store.updateSettings({
      ...(patch.enabled === undefined ? {} : { enabled: patch.enabled }),
      ...(patch.capabilityMode === undefined
        ? {}
        : { capabilityMode: patch.capabilityMode }),
      ...(capabilityChanged ? { boundSessionId: null } : {}),
      ...(patch.enabled === true
        ? { pausedUntilMs: null, lastError: null }
        : {}),
    })

    if (
      previous.boundSessionId !== undefined &&
      (current.boundSessionId !== previous.boundSessionId ||
        patch.enabled === false)
    ) {
      await this.retireSession(previous.boundSessionId)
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
    return this.serializeDispatch(async () => {
      const previous = this.store.readState()
      this.revokeAutomation()
      this.store.clearAccount()
      if (previous.boundSessionId)
        await this.retireSession(previous.boundSessionId)
      this.typingTicketCache.clear()
      this.runtimeStatus = "disconnected"
      this.loginAttempt = undefined
      this.emitChanged()
      return this.readState()
    })
  }

  /**
   * Called immediately on first shutdown signal so long-polling aborts and
   * no new WeChat turns can prolong desktop/server shutdown.
   */
  beginShutdown(): void {
    this.shuttingDown = true
    for (const unsubscribe of this.deferredInputs.values()) unsubscribe()
    this.deferredInputs.clear()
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
          if (
            !entered ||
            control.abort.signal.aborted ||
            this.activeLogin !== control
          ) {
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
          if (control.abort.signal.aborted || this.activeLogin !== control)
            return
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
          await this.serializeDispatch(async () => {
            if (control.abort.signal.aborted || this.activeLogin !== control)
              return
            const previous = this.store.readState()
            if (
              previous.boundSessionId &&
              (previous.accountId !== accountId ||
                previous.ownerUserId !== ownerUserId)
            ) {
              await this.retireSession(previous.boundSessionId)
            }
            if (control.abort.signal.aborted || this.activeLogin !== control)
              return
            this.revokeAutomation()
            this.store.saveCredentials({
              accountId,
              ownerUserId,
              botToken,
              baseUrl: resolvedBaseUrl,
            })
          })
          if (control.abort.signal.aborted || this.activeLogin !== control)
            return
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
      if (
        record.accountId !== creds.accountId ||
        record.senderId !== creds.ownerUserId
      ) {
        this.store.updateInbox(record.dedupKey, { status: "interrupted" })
        continue
      }
      if (
        record.sessionId &&
        record.requestId &&
        this.options.engines.hasSession(record.sessionId)
      ) {
        const outcome = readExternalTurn(
          this.options.engines,
          record.sessionId,
          record.requestId,
        )
        if (outcome.state === "steered") {
          this.store.updateInbox(record.dedupKey, { status: "completed" })
        } else if (outcome.state === "started") {
          if (
            !this.activeTurn &&
            this.store.readState().boundSessionId === record.sessionId
          )
            this.trackExternal(
              record,
              creds,
              record.sessionId,
              record.requestId,
              outcome.turnId,
            )
          else
            this.store.updateInbox(record.dedupKey, { status: "interrupted" })
        } else this.finishExternal(record, creds, outcome)
        continue
      }
      if (record.sessionId && record.turnId) {
        const stored = await this.options.threadStore.readThread(
          record.sessionId,
        )
        if (stored) {
          const outcome = extractStoredTurnOutcome(stored, record.turnId)
          if (outcome.state === "completed") {
            this.enqueueTurnReply(
              record,
              creds.ownerUserId,
              outcome.text ?? "(No reply)",
              record.sessionId,
              record.turnId,
            )
            this.store.updateInbox(record.dedupKey, { status: "completed" })
            continue
          }
          if (outcome.state === "failed") {
            this.enqueueFinalReply(
              record,
              creds.ownerUserId,
              "任务失败，请在桌面端查看详情。",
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

      if (
        state.pausedUntilMs !== undefined &&
        state.pausedUntilMs > Date.now()
      ) {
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
        const pollStartedAt = Date.now()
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
        if (
          this.runtimeStatus !== "connected" ||
          state.lastError !== undefined
        ) {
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
          pollStartedAt,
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
    pollStartedAt: number,
  ): NewWeixinInboxEntry[] {
    const accepted: NewWeixinInboxEntry[] = []
    const state = this.store.readState()
    for (const msg of messages) {
      if (msg.message_type !== WeixinMessageType.USER || msg.group_id) continue
      const senderId = msg.from_user_id?.trim() ?? ""
      if (!creds.ownerUserId || senderId !== creds.ownerUserId) {
        this.log(`[weixin] rejected inbound message from unauthorized sender`)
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
      const bodyText = extracted.text
      if (
        !bodyText &&
        !extracted.mediaItems.length &&
        !extracted.missingTranscript
      )
        continue
      // Never parse a persisted body, quote, attachment caption or voice
      // transcript as authorization to control a task or send a local file.
      const onlyItem =
        msg.item_list?.length === 1 ? msg.item_list[0] : undefined
      const directText =
        onlyItem?.type === WeixinMessageItemType.TEXT && !onlyItem.ref_msg
          ? onlyItem.text_item?.text?.trim()
          : undefined
      let command = directText ? weixinCommand(directText) : undefined
      const candidate = onlyItem?.text_item?.text?.trim() ?? bodyText
      if (confirmationPattern.test(candidate))
        command = directText ?? "/invalid-command"
      else if (!directText && weixinCommand(candidate))
        command = "/invalid-command"
      if (extracted.missingTranscript) command = "/missing-transcript"
      if (
        (state.capabilityMode === "super_agent" ||
          state.capabilityMode === "automation") &&
        (state.grantedAtMs === undefined ||
          (msg.create_time_ms ?? pollStartedAt) < state.grantedAtMs)
      ) {
        command = "/before-grant"
      }

      accepted.push({
        dedupKey: `${creds.accountId}:${senderId}:${messageId}`,
        accountId: creds.accountId,
        senderId,
        messageId,
        contextToken,
        bodyText,
        ...(command
          ? { command }
          : extracted.mediaItems.length
            ? { mediaItems: extracted.mediaItems }
            : {}),
        contentHash: contentHashOf(bodyText),
      })
    }
    return accepted
  }

  private scheduleDispatch(
    record: WeixinInboxRecord,
    creds: WeixinCredentials,
    initial = this.store.readState(),
  ): void {
    if (record.command === "/cancel") this.transfer?.abort()
    void this.serializeDispatch(async () => {
      if (this.shuttingDown) return
      const state = this.store.readState()
      if (
        !state.enabled ||
        state.capabilityMode !== initial.capabilityMode ||
        state.grantedAtMs !== initial.grantedAtMs ||
        (record.sessionId && record.sessionId !== state.boundSessionId) ||
        record.accountId !== state.accountId ||
        record.senderId !== state.ownerUserId
      ) {
        this.store.updateInbox(record.dedupKey, { status: "interrupted" })
        return
      }
      try {
        await this.dispatchInboxRecord(record, creds)
      } catch (error) {
        this.log(`[weixin] task unavailable: ${String(error)}`)
        if (!this.shuttingDown)
          this.commandReply(
            record,
            creds,
            "无法确认任务状态，请在桌面端检查当前项目和会话。发送 /new 可另开会话。",
            "failed",
          )
      }
    }).catch((error) => {
      this.log(`[weixin] dispatch error: ${String(error)}`)
    })
  }

  private async dispatchInboxRecord(
    record: WeixinInboxRecord,
    creds: WeixinCredentials,
  ): Promise<void> {
    if (this.shuttingDown || this.closed) return

    if (
      record.command === "/resume" &&
      record.bodyText.startsWith("继续") &&
      this.store.readState().capabilityMode === "super_agent"
    ) {
      if (this.activeTurn)
        return this.commandReply(
          record,
          creds,
          "当前任务还在运行，结束后才能切换。",
          "rejected",
        )
      if (!(await this.workspace.resume(record.bodyText, record.createdAt))) {
        return this.commandReply(
          record,
          creds,
          "未找到唯一匹配的会话。请发送 /session 查看并选择。",
          "rejected",
        )
      }
      this.emitChanged()
    } else if (record.command) {
      if (confirmationPattern.test(record.command)) {
        const plans = this.options.handlers.automations
        const owner = this.automationOwner()
        const reply =
          owner &&
          plans &&
          record.senderId === creds.ownerUserId &&
          record.accountId === creds.accountId
            ? confirmationReply(plans, owner, record.command)
            : "自动化管理未启用。"
        this.store.updateInbox(record.dedupKey, { status: "completed" })
        this.enqueueFinalReply(record, creds.ownerUserId, reply)
        this.scheduleOutboxDrain(creds)
        return
      }
      await this.handleSlashCommand(record, record.command, creds)
      return
    }

    const previousTurn = this.activeTurn
    const sessionId = await this.ensureBoundSession(record)
    const state = this.store.readState()
    const interactive = state.capabilityMode === "super_agent"
    const external = this.options.engines.hasSession(sessionId)
    const foreground =
      interactive &&
      !external &&
      (await this.options.mateMode(sessionId)).mode === "super_agent"
    if (foreground) {
      const thread = this.options.getThread(sessionId)
      if (thread?.activeTurnId) {
        // Keep the durable inbox (including attachment handles) intact until
        // admission. Commands such as /cancel must still pass through.
        const key = record.dedupKey
        if (this.deferredInputs.has(key)) return
        this.store.updateInbox(key, { status: "received", sessionId })
        const unsubscribe = thread.subscribeStatus((status) => {
          if (status === "active" || !this.deferredInputs.delete(key)) return
          unsubscribe()
          this.scheduleDispatch({ ...record, sessionId }, creds, state)
        })
        this.deferredInputs.set(key, unsubscribe)
        return
      }
    }
    const requestId = deterministicRequestId(record.dedupKey)
    this.store.updateInbox(record.dedupKey, {
      status: "dispatching",
      sessionId,
      requestId,
    })

    let prepared: Awaited<ReturnType<typeof prepareWeixinInput>> | undefined
    if (record.mediaItems?.length) {
      try {
        const metadata = external
          ? { rolloutId: sessionId }
          : await this.options.threadStore.readThreadMetadata(sessionId)
        if (!metadata) throw new Error("Missing WeChat session.")
        prepared = await this.withTransfer((signal) =>
          prepareWeixinInput({
            text: record.bodyText,
            items: record.mediaItems ?? [],
            rolloutId: metadata.rolloutId,
            requestId,
            assets: this.options.rolloutAssets,
            client: this.client,
            superAgent: interactive,
            signal,
          }),
        )
      } catch {
        this.store.updateInbox(record.dedupKey, { status: "failed" })
        if (this.shuttingDown) return
        const limit = ATTACHMENT_FILE_SAFETY_BYTES / 1_000_000
        this.enqueueFinalReply(
          record,
          creds.ownerUserId,
          `附件读取失败，本条消息未执行。请重新发送，总大小不超过 ${limit} MB。${interactive ? "" : "当前微信授权仅接收图片和 PDF，其他文件和视频需要完整访问权限。"}`,
        )
        this.scheduleOutboxDrain(creds)
        return
      }
    }
    let accepted = false
    try {
      if (this.shuttingDown) return
      if (!foreground && previousTurn && previousTurn !== this.activeTurn) {
        this.commandReply(
          record,
          creds,
          "原任务已经结束，补充要求未执行。请重新发送。",
          "rejected",
        )
        return
      }
      if (interactive) this.admitting = sessionId
      const request = {
        sessionId,
        requestId,
        content: prepared?.content ?? createUserInput(record.bodyText),
      }
      if (external) {
        const active = this.activeTurn
        const result = await submitExternalTurn(this.options.engines, {
          ...request,
          ...(active && { expectedTurnId: active.turnId }),
        })
        if (result.status === "rejected") {
          const unknown = result.reason === "outcome_unknown"
          accepted = unknown
          this.commandReply(
            record,
            creds,
            unknown
              ? "暂时无法确认消息是否已执行，请在桌面查看，避免重复操作。"
              : result.reason === "session_busy" ||
                  result.reason === "cannot_steer"
                ? "当前会话正在工作，暂时无法接收补充。请稍后再试。"
                : "当前会话无法接收这条消息。请在桌面检查，或用 /new 另开会话。",
            "rejected",
          )
          return
        }
        accepted = true
        if (active) {
          this.commandReply(record, creds, "已把补充要求发给当前任务。")
          return
        }
        this.store.updateInbox(record.dedupKey, {
          status: "admitted",
          turnId: result.turnId,
          sessionId,
          requestId,
        })
        this.trackExternal(record, creds, sessionId, requestId, result.turnId)
        return
      }
      await this.submitInput(
        record,
        creds,
        request,
        interactive,
        foreground,
        () => {
          accepted = true
        },
      )
    } finally {
      this.admitting = undefined
      await prepared?.cleanup(accepted).catch(() => {
        this.log("[weixin] could not release attachment drafts")
      })
    }
  }

  private commandReply(
    record: WeixinInboxRecord,
    creds: WeixinCredentials,
    text: string,
    status: "completed" | "failed" | "rejected" | "interrupted" = "completed",
  ) {
    this.store.updateInbox(record.dedupKey, { status })
    this.enqueueFinalReply(record, creds.ownerUserId, text, true)
    this.scheduleOutboxDrain(creds)
  }

  private finishExternal(
    record: WeixinInboxRecord,
    creds: WeixinCredentials,
    outcome: ExternalTurnState,
  ) {
    if (outcome.state === "completed") {
      this.store.updateInbox(record.dedupKey, { status: "completed" })
      this.enqueueFinalReply(
        record,
        creds.ownerUserId,
        outcome.text || "任务已结束，未收到文字回复。",
      )
      this.scheduleOutboxDrain(creds)
    } else if (outcome.state === "interrupted")
      this.commandReply(record, creds, "任务已中断。", "interrupted")
    else
      this.commandReply(
        record,
        creds,
        outcome.state === "failed"
          ? "任务失败，请在桌面端查看详情。"
          : "任务结果暂时无法确认，请在桌面查看，避免重复执行。",
        "failed",
      )
  }

  private trackExternal(
    record: WeixinInboxRecord,
    creds: WeixinCredentials,
    sessionId: string,
    requestId: string,
    turnId: string,
  ) {
    const tracking: ActiveTurnTracking = {
      external: true,
      inbox: record,
      sessionId,
      turnId,
      permissions: new Map(),
      settled: false,
      progress: createWeixinProgress(turnId, () => {}),
      subscription: watchExternalTurn(
        this.options.engines,
        sessionId,
        requestId,
        (outcome) => {
          if (
            tracking !== this.activeTurn ||
            tracking.settled ||
            this.shuttingDown
          )
            return
          if (outcome.state === "started") {
            const codes = new Set(
              outcome.permissions.map((p) =>
                this.permissionCode(p.permissionRequestId),
              ),
            )
            for (const code of tracking.permissions.keys())
              if (!codes.has(code)) tracking.permissions.delete(code)
            for (const permission of outcome.permissions)
              this.relayPermission(tracking, permission, creds)
            return
          }
          tracking.settled = true
          this.finishActiveTurn(tracking)
          void this.sendCancelTyping(tracking, creds)
          this.finishExternal(record, creds, outcome)
        },
      ),
    }
    this.activeTurn = tracking
    void this.startTypingKeepalive(tracking, creds)
  }

  private async withTransfer<T>(
    operation: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const monitor = this.monitorAbort
    if (!monitor) throw new Error("WeChat monitor stopped.")
    this.transfer = new AbortController()
    try {
      return await operation(
        AbortSignal.any([monitor.signal, this.transfer.signal]),
      )
    } finally {
      this.transfer = undefined
    }
  }

  private async submitInput(
    record: WeixinInboxRecord,
    creds: WeixinCredentials,
    request: { sessionId: string; requestId: string; content: InputContent },
    interactive: boolean,
    foreground: boolean,
    onAccepted: () => void,
  ): Promise<void> {
    const { sessionId, requestId } = request
    // Only steer a task that originated here. Another client may be using
    // the dedicated session from the desktop between two WeChat requests.
    if (
      !foreground &&
      interactive &&
      this.activeTurn?.sessionId === sessionId
    ) {
      const result = await this.options.handlers.steerInput({
        ...request,
        expectedTurnId: this.activeTurn.turnId,
      })
      if (result.ok) onAccepted()
      this.store.updateInbox(record.dedupKey, {
        status: result.ok ? "completed" : "rejected",
      })
      this.enqueueFinalReply(
        record,
        creds.ownerUserId,
        result.ok
          ? "已把补充要求发给当前任务。"
          : "当前任务已无法接收补充要求，请重新发送。",
      )
      this.scheduleOutboxDrain(creds)
      return
    }

    // A desktop session owns its own choice, including after a restart.
    let modelSelection: ModelSelection | undefined
    try {
      const target = this.store.sessionTarget(
        sessionId,
        this.store.workspace().projectId,
      )
      if (interactive && target?.model)
        modelSelection = await this.workspace.nativeSelection(target)
      else if (!interactive || target)
        modelSelection = await this.options.readDefaultModel()
    } catch (error) {
      this.store.updateInbox(record.dedupKey, { status: "failed" })
      this.log(`[weixin] model selection error: ${String(error)}`)
      this.enqueueFinalReply(
        record,
        creds.ownerUserId,
        "无法读取默认模型，请检查 Yakitori 的模型设置。",
      )
      this.scheduleOutboxDrain(creds)
      return
    }
    const input = { ...request, ...(modelSelection && { modelSelection }) }

    // Subscribe BEFORE admitting so we never miss a fast turn completion.
    let tracking: ActiveTurnTracking | undefined
    const early: SessionDelivery[] = []
    const receive = (delivery: SessionDelivery) => {
      if (!tracking) {
        if (
          delivery.kind !== "transient" ||
          delivery.event.type === "item.started"
        )
          early.push(delivery)
        return
      }
      if (tracking.settled) return
      tracking.progress.accept(delivery)
      if (delivery.kind === "reset") {
        const current = tracking
        current.settled = true
        this.finishActiveTurn(current)
        this.store.updateInbox(current.inbox.dedupKey, {
          status: "interrupted",
        })
        return
      }
      if (delivery.kind === "transient" && interactive) {
        const event = delivery.event
        if (!("turnId" in event) || event.turnId !== tracking.turnId) return
        if (event.type === "permission.requested") {
          this.relayPermission(tracking, event, creds)
        } else if (event.type === "permission.resolved") {
          tracking.permissions.delete(
            this.permissionCode(event.permissionRequestId),
          )
        }
        return
      }
      if (delivery.kind !== "durable") return
      for (const envelope of delivery.events) {
        if (
          envelope.type === EventType.TurnCompleted &&
          envelope.data.turnId === tracking.turnId &&
          isKernelEvent(envelope)
        ) {
          const current = tracking
          current.settled = true
          current.progress.finish(envelope.data.outcome.status !== "completed")
          void this.onTrackedTurnCompleted(current, creds)
          return
        }
      }
    }
    const subscription = this.options.eventHub.subscribe(sessionId, receive)

    const result = interactive
      ? await this.options.handlers.admitInput(input, "start_if_idle")
      : await this.options.handlers.execSession?.({
          ...input,
          role: "user",
          approvalMode: "noninteractive-deny",
        })
    if (!result) {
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

    if (!result.ok) {
      subscription.close()
      const reason =
        typeof result.error.details === "object" &&
        result.error.details !== null &&
        "reason" in result.error.details
          ? (result.error.details as { reason?: string }).reason
          : undefined
      if (reason === "session_busy" || reason === "not_idle") {
        this.store.updateInbox(record.dedupKey, { status: "rejected" })
        this.enqueueFinalReply(
          record,
          creds.ownerUserId,
          interactive
            ? "桌面端正在使用这个会话。请等待任务结束，或发送 /new 开启新会话。"
            : "A task is currently running. Please wait for it to finish, or send /cancel.",
        )
        this.scheduleOutboxDrain(creds)
        return
      }
      this.store.updateInbox(record.dedupKey, { status: "failed" })
      this.enqueueFinalReply(
        record,
        creds.ownerUserId,
        "无法启动任务，请在桌面端检查当前会话。",
      )
      this.scheduleOutboxDrain(creds)
      return
    }

    onAccepted()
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
      progress: createWeixinProgress(turnId, (payload) => {
        this.relayProgress(record, creds, sessionId, turnId, payload)
      }),
      permissions: new Map(),
      settled: false,
    }
    this.activeTurn = tracking
    for (const delivery of early) receive(delivery)
    early.length = 0
    if (tracking.settled) return
    if (interactive) {
      // A fast model can request permission before admission returns.
      for (const pending of this.options.listPendingPermissions(sessionId)) {
        if (pending.turnId === turnId)
          this.relayPermission(tracking, pending, creds)
      }
    }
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
        tracking.progress.finish(outcome.state !== "completed")
        await this.onTrackedTurnCompleted(tracking, creds)
      }
    }
  }

  private relayProgress(
    record: WeixinInboxRecord,
    creds: WeixinCredentials,
    sessionId: string,
    turnId: string,
    payload: { item: WeixinMessageItem } | { text: string },
  ): void {
    const monitor = this.monitorAbort
    if (!monitor) return
    // All progress queued within one typing pulse shares its remaining
    // lifetime. A stalled transport cannot delay a final answer per tool.
    const expiresAt = Date.now() + TYPING_KEEPALIVE_MS
    this.outboxChain = this.outboxChain
      .then(async () => {
        const timeoutMs = expiresAt - Date.now()
        if (monitor.signal.aborted || this.closed || timeoutMs <= 0) return
        const state = this.store.readState()
        if (
          !state.enabled ||
          state.boundSessionId !== sessionId ||
          state.accountId !== creds.accountId ||
          state.ownerUserId !== creds.ownerUserId
        )
          return
        await this.client.sendMessage({
          baseUrl: creds.baseUrl,
          token: creds.botToken,
          toUserId: creds.ownerUserId,
          contextToken: record.contextToken,
          clientId: `yakitori-wx-${randomUUID()}`,
          runId: turnId,
          ...payload,
          signal: monitor.signal,
          timeoutMs,
        })
      })
      .catch(() => this.log("[weixin] live progress unavailable"))
  }

  private permissionCode(permissionRequestId: string): string {
    return createHash("sha256")
      .update(permissionRequestId)
      .digest("hex")
      .slice(0, 12)
  }

  private relayPermission(
    tracking: ActiveTurnTracking,
    request: RuntimePermissionRequest | ExternalPermission,
    creds: WeixinCredentials,
  ): void {
    const code = this.permissionCode(request.permissionRequestId)
    if (
      tracking.permissions.has(code) &&
      tracking.permissions.get(code) !== request
    )
      return
    tracking.permissions.set(code, request)
    // Prompts are live only. Never replay a decision request after restart
    // or let it share the deterministic client ID of the final answer.
    this.outboxChain = this.outboxChain
      .then(async () => {
        if (
          tracking !== this.activeTurn ||
          tracking.permissions.get(code) !== request
        )
          return
        const state = this.store.readState()
        if (
          !state.enabled ||
          state.capabilityMode !== "super_agent" ||
          state.boundSessionId !== tracking.sessionId
        )
          return
        await this.client.sendMessage({
          baseUrl: creds.baseUrl,
          token: creds.botToken,
          toUserId: creds.ownerUserId,
          text: weixinPermissionPrompt(code, request).text,
          contextToken: tracking.inbox.contextToken,
          runId: tracking.turnId,
          clientId: `yakitori-wx-${randomUUID()}`,
          signal: this.monitorAbort?.signal,
        })
      })
      .catch((error) => {
        this.log(`[weixin] permission relay failed: ${String(error)}`)
      })
  }

  private async handleSlashCommand(
    record: WeixinInboxRecord,
    commandText: string,
    creds: WeixinCredentials,
  ): Promise<void> {
    const command = commandText.split(/\s+/)[0]?.toLowerCase() ?? ""
    const state = this.store.readState()
    const fullAccess = state.capabilityMode === "super_agent"
    const active = this.activeTurn
    if (
      command === "/before-grant" ||
      command === "/invalid-command" ||
      command === "/missing-transcript"
    ) {
      this.store.updateInbox(record.dedupKey, { status: "rejected" })
      this.enqueueFinalReply(
        record,
        creds.ownerUserId,
        command === "/before-grant"
          ? "这条消息早于当前授权，未执行。请重新发送。"
          : command === "/invalid-command"
            ? "请直接发送一条纯文字命令，不要引用消息或附带语音和附件。"
            : "微信没有提供语音转写，请用文字重新发送。",
      )
      this.scheduleOutboxDrain(creds)
      return
    }
    if (fullAccess && (command === "/project" || command === "/session")) {
      const arg = commandText.slice(command.length).trim()
      if (arg && active)
        return this.commandReply(
          record,
          creds,
          "当前任务还在运行，结束后才能切换。",
          "rejected",
        )
      const result =
        command === "/project"
          ? await this.workspace.projectCommand(arg)
          : await this.workspace.sessionCommand(arg)
      if (arg) this.emitChanged()
      this.commandReply(record, creds, result)
      return
    }
    if (command === "/send") {
      const path = commandText.slice(command.length).trim()
      if (fullAccess && path && state.boundSessionId) {
        // Do not retry an upload across a crash or an ambiguous send result.
        this.store.updateInbox(record.dedupKey, { status: "dispatching" })
        const metadata = await this.workspace.current(state.boundSessionId)
        if (metadata.cwd) {
          const cwd = metadata.cwd
          try {
            await this.withTransfer(async (signal) => {
              const file = await readWeixinFile(
                cwd,
                path,
                this.options.internalRoots,
              )
              const destination = {
                baseUrl: creds.baseUrl,
                token: creds.botToken,
                toUserId: creds.ownerUserId,
                signal,
              }
              signal.throwIfAborted()
              const item = await this.client.uploadMedia({
                ...destination,
                ...file,
              })
              signal.throwIfAborted()
              await this.client.sendMessage({
                ...destination,
                item,
                contextToken: record.contextToken,
                clientId: `yakitori-wx-${deterministicRequestId(record.dedupKey)}`,
              })
            })
            this.store.updateInbox(record.dedupKey, { status: "completed" })
            return
          } catch {
            this.log("[weixin] file delivery could not be confirmed")
          }
        }
      }
      this.store.updateInbox(record.dedupKey, { status: "rejected" })
      this.enqueueFinalReply(
        record,
        creds.ownerUserId,
        !fullAccess
          ? "回传工作区文件需要启用微信完整访问权限。"
          : !state.boundSessionId
            ? "请先发送任务或用 /new 创建会话。"
            : !path
              ? "请发送 /send 工作区相对路径，例如 /send 报告.pdf"
              : `未能确认文件已送达。请检查微信和工作区相对路径，文件应不超过 ${ATTACHMENT_FILE_SAFETY_BYTES / 1_000_000} MB，且不能是隐藏文件或链接。`,
      )
      this.scheduleOutboxDrain(creds)
      return
    }
    if (command === "/allow" || command === "/deny") {
      const match = /^\/(allow|deny)\s+([a-f0-9]{12})$/i.exec(commandText)
      const code = match?.[2]?.toLowerCase() ?? ""
      const permission = active?.permissions.get(code)
      const behavior = command === "/allow" ? "allow" : "deny"
      let message = "没有匹配的授权请求。请发送 /status 查看当前任务。"
      if (
        fullAccess &&
        active &&
        active.sessionId === state.boundSessionId &&
        permission &&
        (behavior === "deny" ||
          weixinPermissionPrompt(code, permission).canApprove)
      ) {
        const ok =
          "external" in permission
            ? await respondExternalPermission(
                this.options.engines,
                permission,
                behavior,
              )
            : (
                await this.options.handlers.resolvePermission({
                  sessionId: active.sessionId,
                  turnId: active.turnId,
                  permissionRequestId: permission.permissionRequestId,
                  behavior,
                })
              ).ok
        if (ok)
          message =
            behavior === "allow" ? "已允许本次操作。" : "已拒绝本次操作。"
      }
      this.store.updateInbox(record.dedupKey, { status: "completed" })
      this.enqueueFinalReply(record, creds.ownerUserId, message)
      this.scheduleOutboxDrain(creds)
      return
    }

    const access = `微信授权 · ${accessLabels[state.capabilityMode]}`
    if (command === "/help") {
      const lines = [
        access,
        "进度 /status 查看当前会话和任务",
        "取消任务 /cancel 停止当前任务",
        "新会话 /new 重新开始",
        "菜单 /help 查看这些命令",
      ]
      if (fullAccess) {
        lines.push(
          "可发文字、图片、文件或视频，任务进行中可以补充要求。",
          "项目 /project 查看可用项目，/project 名称 选择",
          "会话 /session 查看可用会话，/session 编号 继续",
          "也可以直接说「继续昨天的任务」，有多个匹配时会请你选择。",
          "发送文件 报告.pdf 或 /send 报告.pdf 回传工作区文件",
          "收到确认请求后，回复 /allow 编号 或 /deny 编号，仅对该次操作生效。",
          modeHelp,
          "仅限微信创建的原生 Mate 会话。Super Agent 优先委派耗时任务，不改变微信授权或操作审批。",
        )
      } else {
        lines.push("工作模式不可用。微信授权需在桌面端更改。")
      }
      return this.commandReply(record, creds, lines.join("\n"))
    }

    if (command === "/mode" || command === "/status") {
      const arg =
        command === "/mode" ? commandText.slice(command.length).trim() : ""
      if (arg && arg !== "super" && arg !== "normal")
        return this.commandReply(record, creds, modeHelp, "rejected")
      if (arg && active)
        return this.commandReply(
          record,
          creds,
          "当前任务还在运行，结束后才能切换工作模式。",
          "rejected",
        )
      const id = state.boundSessionId
      const current =
        fullAccess && id
          ? await this.workspace.current(id).catch(() => undefined)
          : undefined
      let work: MateModeState | undefined
      let unavailable = "当前会话不支持切换 Mate 工作模式。"
      if (!fullAccess) unavailable = "需要先在桌面端授予微信完整访问权限。"
      else if (!id) unavailable = "请先发消息建立会话，或用 /session 选择会话。"
      else if (current?.external)
        unavailable = "外部引擎会话不支持切换工作模式。"
      else if (this.store.readBoundSessionCapabilityMode(id) !== "super_agent")
        unavailable = "共享桌面会话的工作模式请在桌面端管理。"
      else if (current) {
        try {
          work = await this.options.mateMode(
            id,
            arg === "super"
              ? "super_agent"
              : arg === "normal"
                ? arg
                : undefined,
          )
        } catch (error) {
          if (
            !(error instanceof ApiBoundaryError) ||
            error.code !== ApiErrorCode.Conflict
          )
            throw error
          unavailable = "会话正在运行或当前不可用，请稍后再试。"
        }
      }
      const modeLine = work?.available
        ? `工作模式 · ${work.mode === "super_agent" ? "Super Agent" : "普通"}`
        : `工作模式 · 不可用。${unavailable}`
      const lines = [access, modeLine]
      if (work?.available && work.mateName)
        lines.push(`Mate · ${work.mateName.replace(/\s+/g, " ").trim()}`)
      if (command === "/mode") {
        if (work?.available)
          lines.push(
            arg
              ? "仅对当前会话生效，从下一轮开始。微信授权和操作审批不变。"
              : modeHelp,
          )
        return this.commandReply(
          record,
          creds,
          lines.join("\n"),
          work?.available ? "completed" : "rejected",
        )
      }
      const project = fullAccess
        ? await this.workspace.project().catch(() => undefined)
        : undefined
      if (project) lines.push(`项目 · ${project.name}`)
      if (!id) lines.push("会话 · 尚未创建")
      else if (fullAccess) lines.push(`会话 · ${current?.title ?? "不可用"}`)
      else lines.push("会话 · 已建立")
      lines.push(active ? "任务进行中" : "当前空闲")
      if (active && fullAccess) {
        if (active.permissions.size)
          lines.push(`有 ${active.permissions.size} 项操作等你确认。`)
        lines.push(
          work?.mode === "super_agent"
            ? "新消息会排队等本轮回复结束。发送 /cancel 可停止当前前台任务。"
            : "可直接补充要求，或发送 /cancel 取消任务。",
        )
      }
      this.commandReply(record, creds, lines.join("\n"))
      if (active && fullAccess) {
        for (const permission of active.permissions.values()) {
          this.relayPermission(active, permission, creds)
        }
      }
      return
    }

    if (command === "/cancel") {
      if (!active) {
        this.store.updateInbox(record.dedupKey, { status: "completed" })
        this.enqueueFinalReply(
          record,
          creds.ownerUserId,
          fullAccess
            ? "当前没有正在运行的微信任务。"
            : "No WeChat task is currently running.",
        )
        this.scheduleOutboxDrain(creds)
        return
      }
      const cancelled = active.external
        ? (
            await this.options.engines.cancel({
              sessionId: active.sessionId,
              turnId: active.turnId,
            })
          ).status === "requested"
        : (
            await this.options.handlers.cancelTurn({
              sessionId: active.sessionId,
              turnId: active.turnId,
            })
          ).ok
      this.store.updateInbox(record.dedupKey, { status: "completed" })
      this.enqueueFinalReply(
        record,
        creds.ownerUserId,
        cancelled
          ? fullAccess
            ? "已请求取消当前任务。"
            : "Cancellation requested for the current WeChat task."
          : "未能确认任务已取消，请检查任务状态。",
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
          fullAccess
            ? "当前任务还在运行，请等待任务结束或发送 /cancel。"
            : "Wait for the current task to finish or send /cancel before starting a new session.",
        )
        this.scheduleOutboxDrain(creds)
        return
      }
      if (fullAccess) {
        // Delay the choice until we have the actual input and attachments.
        this.store.updateSettings({ boundSessionId: null })
        this.emitChanged()
        return this.commandReply(record, creds, "下一条消息将开启新会话。")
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
      fullAccess
        ? "未识别的命令。发送「菜单」查看可用操作。"
        : `Unknown command: ${command}. Send /help for available commands.`,
    )
    this.scheduleOutboxDrain(creds)
  }

  private async ensureBoundSession(record: WeixinInboxRecord): Promise<string> {
    const persisted = this.store.readState()
    if (persisted.capabilityMode === "super_agent") {
      if (persisted.boundSessionId) {
        const id = persisted.boundSessionId
        await this.workspace.current(id)
        return id
      }
      const project = await this.workspace.project()
      const cwd = project?.roots[0] ?? this.options.workspace
      for await (const target of this.workspace.routes(record, project)) {
        if (target.engineId === "yakitori")
          return this.createFreshBoundSession(target, project?.id, cwd)
        // Only empty-session creation can fail over. Once input is admitted,
        // the original engine owns the result even if the connection drops.
        const created = await this.options.engines
          .create(
            {
              engineId: target.engineId,
              cwd,
              ...(project && { projectId: project.id }),
              requestId: deterministicRequestId(
                JSON.stringify([record.dedupKey, target]),
              ),
              title: "WeChat",
            },
            target.model
              ? {
                  model: target.model,
                  ...(target.reasoningEffort && {
                    reasoningEffort: target.reasoningEffort,
                  }),
                }
              : undefined,
          )
          .catch((error) => {
            this.log(
              `[weixin] engine could not create an empty session: ${String(error)}`,
            )
            return undefined
          })
        if (!created) continue
        const id = created.session.id
        this.store.recordBoundSession(id, "super_agent")
        this.store.rememberSession(id, project?.id, target)
        this.store.updateSettings({ boundSessionId: id })
        this.emitChanged()
        return id
      }
      throw new ConfigurationError("No configured WeChat target is available.")
    }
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

  private async createFreshBoundSession(
    target?: WeixinTarget,
    projectId?: string,
    cwd?: string,
  ): Promise<string> {
    const reservedId = createSessionId()
    const capabilityMode = this.store.readState().capabilityMode
    // Record ownership BEFORE createSession instantiates the turn processor
    // so the restricted capability policy applies from the very first turn.
    this.store.recordBoundSession(reservedId, capabilityMode)
    const created = await this.options.handlers.createSession(
      {
        title: "WeChat",
        ...(projectId && { projectId }),
        ...(cwd && { workingDirectory: cwd }),
      },
      reservedId,
    )
    if (!created.ok) {
      throw new Error(
        `Could not create WeChat session: ${created.error.message}`,
      )
    }
    const sessionId = created.value.session.id
    this.store.recordBoundSession(sessionId, capabilityMode)
    if (target) this.store.rememberSession(sessionId, projectId, target)
    this.store.updateSettings({ boundSessionId: sessionId })
    this.emitChanged()
    return sessionId
  }

  private async onTrackedTurnCompleted(
    tracking: ActiveTurnTracking,
    creds: WeixinCredentials,
  ): Promise<void> {
    this.finishActiveTurn(tracking)
    void this.sendCancelTyping(tracking, creds)

    const stored = await this.options.threadStore.readThread(tracking.sessionId)
    if (this.closed || this.shuttingDown) return
    const state = this.store.readState()
    if (
      state.accountId !== creds.accountId ||
      state.ownerUserId !== creds.ownerUserId
    )
      return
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
      this.enqueueTurnReply(
        tracking.inbox,
        creds.ownerUserId,
        outcome.text ?? "(No reply)",
        tracking.sessionId,
        tracking.turnId,
      )
    } else if (outcome.state === "failed") {
      this.store.updateInbox(tracking.inbox.dedupKey, { status: "failed" })
      this.enqueueFinalReply(
        tracking.inbox,
        creds.ownerUserId,
        "任务失败，请在桌面端查看详情。",
      )
    } else {
      this.store.updateInbox(tracking.inbox.dedupKey, { status: "interrupted" })
      this.enqueueFinalReply(
        tracking.inbox,
        creds.ownerUserId,
        state.capabilityMode === "super_agent"
          ? "任务已中断。"
          : outcome.state === "interrupted" && outcome.reason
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
      if (tracking.settled || this.shuttingDown || !tracking.typingTicket)
        return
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

  private enqueueTurnReply(
    inbox: WeixinInboxRecord,
    toUserId: string,
    text: string,
    sessionId: string,
    turnId: string,
  ) {
    const owner = this.automationOwner(sessionId)
    const plans = this.options.handlers.automations
    const pending =
      owner && plans ? proposalMessage(plans, owner, turnId) : undefined
    this.enqueueFinalReply(
      inbox,
      toUserId,
      pending ?? text,
      pending !== undefined,
    )
  }

  private enqueueFinalReply(
    inbox: WeixinInboxRecord,
    toUserId: string,
    rawText: string,
    plain = false,
  ): void {
    const filtered = plain
      ? rawText
      : filterWeixinMarkdown(rawText) || rawText.trim() || "(Empty reply)"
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
      if (
        !state.enabled ||
        state.accountId !== creds.accountId ||
        state.ownerUserId !== creds.ownerUserId ||
        item.toUserId !== creds.ownerUserId
      )
        return
      if (
        state.pausedUntilMs !== undefined &&
        state.pausedUntilMs > Date.now()
      ) {
        return
      }
      this.store.markOutboxSending(item.id)
      try {
        await this.client.sendMessage({
          baseUrl: creds.baseUrl,
          token: creds.botToken,
          toUserId: item.toUserId,
          text: item.bodyText,
          runId: item.runId,
          contextToken: item.contextToken,
          clientId: item.clientId,
          signal: this.monitorAbort?.signal,
        })
        this.store.markOutboxSent(item.id)
        this.emitChanged()
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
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
