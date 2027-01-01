import { randomUUID } from "node:crypto"
import { coversDeletion, type DeleteScope } from "../protocol/session-delete.ts"
import type {
  EngineConfigChoice,
  EngineInheritedContext,
  EngineQueueAction,
  EngineQueuedInput,
  EngineQueueOperation,
  EngineSendResult,
  EngineSessionChange,
  EngineSessionQueue,
  EngineSessionSummary,
} from "../protocol/engine.ts"
import {
  externalChangeCursor,
  externalSessionActivity,
  recordExternalChange,
  updateExternalActivity,
  readExternalChanges,
} from "./external-session-changes.ts"
import { sidePromptPrefix } from "../shared/acp-side-chat.ts"
import {
  externalSideActivities,
  externalSidebarAtSql,
} from "./external-session-catalog.ts"
import {
  externalSideContext,
  openExternalParentHistory,
} from "./external-side-context.ts"
import { normalizeSessionTitle } from "./session-title.ts"
import type { ApiSideChatSummary } from "../protocol/application.ts"
import type {
  SessionAttentionNotification,
  SessionCompletedNotification,
} from "../protocol/rpc-methods.ts"
import { ExternalSessionNotifications } from "./external-session-notifications.ts"
import {
  initializeExternalSessionTables,
  resolveApprovalProjectId,
  saveProjectApprovalIntent,
} from "./external-session-schema.ts"
import {
  ExternalSessionCreation,
  type ExternalSessionCreate,
} from "./external-session-creation.ts"
import {
  EngineConfigUnavailableError,
  EngineNotReadyError,
  EngineSessionStateError,
  EngineTimeoutError,
} from "./engines/engine.ts"
import {
  type ApprovalIntent,
  approvalIntentForModeOption,
  clientBypassMode,
  isAcpModelControl,
  isAcpEffortControl,
  isAcpModeControl,
  resolveApprovalIntentChoice,
} from "../protocol/acp-config.ts"
import { AcpRpcError } from "./engines/acp/stdio.ts"
import type { DatabaseSync } from "node:sqlite"
import { isDeepStrictEqual } from "node:util"
import type {
  PreparedAttachments,
  RolloutAssets,
} from "../core/rollout-assets.ts"
import { connectStateStore } from "../kernel/sqlite.ts"
import type { UserAttachment } from "../protocol/asset-types.ts"
import type { InputContent } from "../protocol/user-input.ts"
import type {
  EngineAdapter,
  EngineBinding,
  EngineEvent,
  EngineInput,
  EnginePermissionResponse,
} from "./engines/engine.ts"

export type ExternalAppSession = Readonly<{
  id: string
  title?: string
  projectId?: string
  selectedModel?: string
  selectedPermissionMode?: string
  archivePending?: true
  binding: EngineBinding
  placement?: "side"
  parentSessionId?: string
  inheritedContext?: EngineInheritedContext
  latestCompletionSeq?: number
  sideActivity?: ApiSideChatSummary
  createdAt: number
  updatedAt: number
}>
export type ObservedEngineEvent = Readonly<{
  seq: number
  createdAt: number
  event: EngineEvent
}>
export type ExternalRequest = Readonly<{
  requestId: string
  input: EngineInput
  status:
    | "queued"
    | "pending"
    | "accepted"
    | "rejected"
    | "terminal"
    | "unknown"
  turnId?: string
  queueId?: string
  reason?: string
  acknowledged?: true
}>

// Queue edits and captured attachments can change what we send. Only the
// original admission owns retry identity, and it stays out of the public view.
type StoredRequest = ExternalRequest & Readonly<{ originalInput?: EngineInput }>
type PendingRequest = StoredRequest & Readonly<{ status: "pending" }>
type AdmissionMode =
  | "auto"
  | "queue"
  | Readonly<{ expectedTurnId: string | undefined }>

function publicReceipt(request: StoredRequest): ExternalRequest {
  if (!request.originalInput) return request
  const { originalInput: _, ...receipt } = request
  return receipt
}

export type ExternalSessionRead = Readonly<{
  session: ExternalAppSession
  cursor: number
  events: readonly ObservedEngineEvent[]
  requests: readonly ExternalRequest[]
  history: "observed"
  queue?: EngineSessionQueue
}>
type HistoryBinding = Readonly<{
  id: string
  cwd: string | null
  placement: string | null
}>

type ExternalSideChat = Readonly<{
  parentSessionId: string
  inheritedContext: EngineInheritedContext
  forkSource: () => string | undefined
}>

type PrepareEngineAttachments = (
  sessionId: string,
  requestId: string,
  attachments: readonly UserAttachment[],
) => Promise<PreparedAttachments>

// This is an app display/index store for external engines, never their context
// database. Native Yakitori sessions continue to use their canonical rollout.
export class ExternalSessionService {
  readonly #changed:
    | ((sessionId: string, listChanged?: true) => void)
    | undefined
  readonly #notifications: ExternalSessionNotifications | undefined
  readonly #removed: ((binding: EngineBinding) => void) | undefined
  readonly #archived: ((id: string) => void) | undefined
  readonly #publish: ((change: EngineSessionChange) => void) | undefined
  readonly #engine: EngineAdapter
  readonly #closeDatabase: () => void
  readonly #database: DatabaseSync
  readonly #prepareAttachments: PrepareEngineAttachments | undefined
  readonly #openAttachment: RolloutAssets["openRead"] | undefined
  readonly #bound = new Map<string, Promise<EngineBinding>>()
  readonly #unsubscribe = new Map<string, () => void>()
  readonly #listeners = new Map<
    string,
    Set<(event: ObservedEngineEvent) => void>
  >()
  readonly #openingHistory = new Map<
    string,
    { cwd: string; operation: Promise<ExternalAppSession> }
  >()
  readonly #sending = new Map<
    string,
    { input: EngineInput; result: Promise<EngineSendResult> }
  >()
  readonly #queueReady = new Set<string>()
  readonly #forkingParents = new Set<string>()
  readonly #operations = new Set<Promise<unknown>>()
  readonly #operationsBySession = new Map<string, Set<Promise<unknown>>>()
  readonly #deleting = new Map<string, Promise<boolean>>()
  readonly #creations: ExternalSessionCreation<ExternalAppSession>
  readonly #discardAssets: ((id: string) => Promise<void>) | undefined
  #closing = false
  #closed = false
  #closeTask: Promise<void> | undefined

  constructor(options: {
    engine: EngineAdapter
    database: DatabaseSync | string
    publish?: (change: EngineSessionChange) => void
    changed?: (sessionId: string, listChanged?: true) => void
    removed?: (binding: EngineBinding) => void
    archived?: (id: string) => void
    completed?: (event: SessionCompletedNotification) => void
    attention?: (event: SessionAttentionNotification) => void
    prepareAttachments?: PrepareEngineAttachments
    openAttachment?: RolloutAssets["openRead"]
    discardAssets?: (id: string) => Promise<void>
  }) {
    this.#removed = options.removed
    this.#archived = options.archived
    if (options.completed || options.attention)
      this.#notifications = new ExternalSessionNotifications(
        options.engine.id,
        options.completed,
        options.attention,
      )
    this.#publish = options.publish
    this.#changed = options.changed
    this.#engine = options.engine
    this.#prepareAttachments = options.prepareAttachments
    this.#openAttachment = options.openAttachment
    const { database, close } = connectStateStore(
      options.database,
      initializeExternalSessionTables,
    )
    this.#database = database
    this.#creations = new ExternalSessionCreation(database, options.engine.id)
    this.#discardAssets = options.discardAssets
    this.#closeDatabase = close
    try {
      // A process restart is not evidence that the external engine stopped. Keep
      // unfinished submissions explicitly unknown rather than automatically retry.
      for (const session of this.list()) {
        this.#pauseQueue(session.id)
        for (const request of this.#requests(session.id)) {
          if (request.status !== "pending" && request.status !== "accepted")
            continue
          this.#saveRequest(session.id, { ...request, status: "unknown" })
          if (request.turnId !== undefined)
            this.#append(session.id, {
              type: "turn.status",
              turnId: request.turnId,
              status: "disconnected",
              message: "Application restarted before observing completion.",
            })
        }
      }
      // End any background observation that survived a crash before EOF.
      const backgrounds = this.#database
        .prepare(
          "SELECT id FROM external_sessions WHERE engine_id = ? AND json_extract(data, '$.observingBackground') = 1",
        )
        .all(this.#engine.id)
      for (const row of backgrounds)
        this.#append(String(row.id), { type: "observation.ended" })
      for (const session of this.list())
        if (session.archivePending) this.#finishArchive(session.id)
    } catch (error) {
      this.#closeDatabase()
      throw error
    }
  }

  cursor(id: string): number {
    return externalChangeCursor(this.#database, id)
  }
  changes(id: string, afterSeq: number) {
    return readExternalChanges(this.#database, id, afterSeq)
  }
  summary(id: string): EngineSessionSummary {
    const { binding, ...metadata } = this.#require(id)
    const sidebar = this.#database
      .prepare(
        `SELECT ${externalSidebarAtSql} AS sidebar_at FROM external_sessions e WHERE e.id=?`,
      )
      .get(id)
    const title = this.#presentation(id)?.title
    const sideChats = metadata.placement
      ? []
      : externalSideActivities(this.#database, binding.engineId, id)
    return {
      ...metadata,
      sidebarAt: Number(sidebar?.sidebar_at ?? metadata.createdAt),
      ...(sideChats.length ? { sideChats } : {}),
      ...(typeof title === "string" ? { title } : {}),
      engineId: binding.engineId,
      cwd: binding.cwd,
      revision: this.cursor(id),
      activity: externalSessionActivity(this.#database, id),
    }
  }
  catalogChanged(id: string): void {
    if (this.#presentation(id)?.archived === 1) this.#pauseQueue(id)
    const change = this.#recordCatalogChange(id)
    this.#publish?.(change)
  }

  requestArchive(id: string): void {
    this.#checkAccepting(id)
    if (this.#presentation(id)?.archived === 1) return
    this.#database
      .prepare(
        "UPDATE external_sessions SET data=json_set(data,'$.archivePending',json('true')) WHERE id=?",
      )
      .run(id)
    this.#pauseQueue(id)
    if (!this.#finishArchive(id)) this.catalogChanged(id)
  }

  #finishArchive(id: string): boolean {
    const session = this.#session(id)
    if (!session?.archivePending) return false
    this.#database.exec("BEGIN IMMEDIATE")
    try {
      const activity = externalSessionActivity(this.#database, id)
      if (
        activity.activeTurnId ||
        this.#requests(id).some(
          ({ status }) => status === "pending" || status === "accepted",
        )
      )
        return false
      // Preserve the title and section placement of the sidebar entry.
      this.#database
        .prepare(`
        INSERT INTO sidebar_entries(thread_id,archived) VALUES (?,1)
        ON CONFLICT(thread_id) DO UPDATE SET archived=1
      `)
        .run(id)
      this.#database
        .prepare(
          "UPDATE external_sessions SET data=json_remove(data,'$.archivePending') WHERE id=?",
        )
        .run(id)
      this.#database.exec("COMMIT")
    } finally {
      if (this.#database.isTransaction) this.#database.exec("ROLLBACK")
    }
    this.catalogChanged(id)
    this.#archived?.(id)
    return true
  }

  #recordCatalogChange(id: string): EngineSessionChange {
    return recordExternalChange(
      this.#database,
      id,
      undefined,
      undefined,
      this.summary(id),
    )
  }

  create(input: ExternalSessionCreate): Promise<ExternalAppSession> {
    return this.#run(() =>
      this.#creations.create(
        "",
        input.requestId,
        JSON.stringify([
          input.cwd,
          input.projectId,
          input.title,
          ...(input.selection ? [input.selection] : []),
          ...(input.approvalIntent ? [input.approvalIntent] : []),
        ]),
        (id) => this.#session(id),
        (id, recordIntent) => this.#create(id, input, { recordIntent }),
      ),
    )
  }

  forkAtTurn(parentSessionId: string, requestId: string, throughSeq: number) {
    return this.#run(
      () =>
        this.#creations.create(
          parentSessionId,
          requestId,
          JSON.stringify(["fork", throughSeq]),
          (id) => this.#session(id),
          (id, recordIntent) =>
            this.#forkAtTurn(
              id,
              this.#require(parentSessionId),
              throughSeq,
              recordIntent,
            ),
        ),
      parentSessionId,
    )
  }

  async #forkAtTurn(
    id: string,
    parent: ExternalAppSession,
    throughSeq: number,
    recordIntent: () => void,
    side?: { config?: readonly EngineConfigChoice[] },
  ) {
    const fork = this.#engine.forkAtTurn
    const parentId = parent.id
    if (!fork || !this.#engine.capabilities.forkAtTurn)
      throw new EngineSessionStateError(
        "This engine cannot fork from a historical turn.",
      )
    const row = this.#database
      .prepare("SELECT data FROM external_events WHERE session_id=? AND seq=?")
      .get(parentId, throughSeq)
    const event =
      row && (JSON.parse(String(row.data)) as ObservedEngineEvent).event
    if (event?.type !== "turn.status" || event.status !== "completed")
      throw new EngineSessionStateError("Choose a completed turn to fork.")
    if (
      this.#forkingParents.has(parentId) ||
      externalSessionActivity(this.#database, parentId).status !== "idle" ||
      this.#requests(parentId).some(
        (request) =>
          request.status === "pending" ||
          request.status === "accepted" ||
          request.status === "queued" ||
          (request.status === "unknown" && !request.acknowledged),
      )
    )
      throw new EngineSessionStateError(
        "Wait for the parent conversation to settle before forking.",
      )
    this.#forkingParents.add(parentId)
    try {
      return await this.#create(
        id,
        {
          cwd: parent.binding.cwd,
          ...(parent.projectId && { projectId: parent.projectId }),
          ...side,
        },
        {
          fork: () =>
            fork.call(this.#engine, {
              appSessionId: id,
              parent: parent.binding,
              throughTurnId: event.turnId,
              side: !!side,
              recordIntent: () => {
                this.#checkAccepting(parentId)
                recordIntent()
              },
            }),
          ...(side && {
            side: {
              parentSessionId: parentId,
              inheritedContext: {
                sourceSessionId: parentId,
                throughSeq,
                summary: "",
                nativeFork: true,
              },
              forkSource: () => undefined,
            },
          }),
        },
      )
    } finally {
      this.#forkingParents.delete(parentId)
      this.#scheduleQueue(parentId)
    }
  }

  createSideChat(
    parentSessionId: string,
    requestId: string,
    throughSeq?: number,
    config?: readonly EngineConfigChoice[],
  ): Promise<ExternalAppSession> {
    return this.#run(async () => {
      const parent = this.#require(parentSessionId)
      if (parent.placement === "side")
        throw new EngineSessionStateError(
          "A side chat requires a main parent session.",
        )
      return this.#creations.create(
        parentSessionId,
        requestId,
        JSON.stringify(throughSeq ?? null),
        (id) => this.#session(id, true),
        async (id, recordIntent) => {
          const snapshot = this.read(parentSessionId)
          if (!snapshot) throw new Error("External parent session disappeared.")
          if (
            throughSeq !== undefined &&
            throughSeq > (snapshot.events.at(-1)?.seq ?? 0)
          )
            throw new EngineSessionStateError(
              "Invalid external parent history boundary.",
            )
          if (this.#engine.capabilities.forkAtTurn) {
            // A draft may have captured a config update after the last turn.
            // Never move its cutoff forward to the current head on submit.
            const boundary = snapshot.events.findLast(
              ({ event, seq }) =>
                (throughSeq === undefined || seq <= throughSeq) &&
                (event.type === "turn.status" ||
                  event.type === "input.submitted" ||
                  event.type === "message.delta"),
            )
            if (boundary)
              return this.#forkAtTurn(
                id,
                parent,
                boundary.seq,
                recordIntent,
                config ? { config } : {},
              )
          }
          const { inheritedContext, canFork } = await externalSideContext(
            {
              ...snapshot,
              session: this.summary(parentSessionId),
            },
            throughSeq,
            this.#openAttachment,
          )
          let ownsFork = false
          try {
            return await this.#create(
              id,
              {
                cwd: parent.binding.cwd,
                ...(config === undefined ? {} : { config }),
                ...(parent.projectId === undefined
                  ? {}
                  : { projectId: parent.projectId }),
              },
              {
                recordIntent,
                side: {
                  parentSessionId,
                  inheritedContext,
                  forkSource: () => {
                    if (!canFork) return undefined
                    const head = this.#database
                      .prepare(
                        "SELECT MAX(seq) AS seq FROM external_events WHERE session_id=?",
                      )
                      .get(parentSessionId)
                    // ACP forks the current head. Recheck when the child
                    // connection is ready and hold new parent prompts.
                    if (
                      this.#forkingParents.has(parentSessionId) ||
                      Number(head?.seq ?? 0) !== inheritedContext.throughSeq ||
                      externalSessionActivity(this.#database, parentSessionId)
                        .status !== "idle" ||
                      this.#requests(parentSessionId).some(
                        ({ status }) =>
                          status === "pending" ||
                          status === "accepted" ||
                          status === "unknown",
                      )
                    )
                      return undefined
                    this.#forkingParents.add(parentSessionId)
                    ownsFork = true
                    return parent.binding.engineSessionId
                  },
                },
              },
            )
          } finally {
            if (ownsFork) this.#forkingParents.delete(parentSessionId)
          }
        },
      )
    }, parentSessionId)
  }

  historyBindings(engineSessionId: string): readonly HistoryBinding[] {
    return this.#database
      .prepare(
        "SELECT id,cwd,placement FROM external_sessions WHERE engine_id=? AND engine_session_id=? LIMIT 2",
      )
      .all(this.#engine.id, engineSessionId) as HistoryBinding[]
  }

  #existingHistory(
    engineSessionId: string,
    cwd: string,
  ): ExternalAppSession | undefined {
    const rows = this.historyBindings(engineSessionId)
    if (rows.length > 1)
      throw new EngineSessionStateError(
        "Multiple local conversations already use this engine history.",
      )
    const row = rows[0]
    if (!row) return undefined
    if (row.placement !== null)
      throw new EngineSessionStateError(
        "Open this side conversation from its parent.",
      )
    if (row.cwd !== cwd)
      throw new EngineSessionStateError(
        "The local binding uses a different working directory from this engine history.",
      )
    this.#checkAccepting(row.id)
    return this.#require(row.id)
  }

  openHistory(input: {
    engineSessionId: string
    cwd: string
    title?: string
  }): Promise<ExternalAppSession> {
    return this.#run(async () => {
      const local = this.#existingHistory(input.engineSessionId, input.cwd)
      if (local) return local
      const pending = this.#openingHistory.get(input.engineSessionId)
      if (pending) {
        if (pending.cwd !== input.cwd)
          throw new EngineSessionStateError(
            "This history is already opening in a different working directory.",
          )
        return pending.operation
      }
      const acquiring = this.#create(`session_${randomUUID()}`, input, {
        engineSessionId: input.engineSessionId,
      })
      this.#openingHistory.set(input.engineSessionId, {
        cwd: input.cwd,
        operation: acquiring,
      })
      try {
        return await acquiring
      } finally {
        this.#openingHistory.delete(input.engineSessionId)
      }
    })
  }

  async #create(
    id: string,
    input: ExternalSessionCreate,
    options: {
      engineSessionId?: string
      fork?: () => Promise<EngineBinding>
      recordIntent?: () => void
      side?: ExternalSideChat
    },
  ): Promise<ExternalAppSession> {
    const { engineSessionId, recordIntent, side } = options
    const target = {
      appSessionId: id,
      cwd: input.cwd,
      ...(input.projectId ? { projectId: input.projectId } : {}),
    }
    let binding: EngineBinding | undefined
    try {
      binding = options.fork
        ? await options.fork()
        : engineSessionId === undefined
          ? await this.#engine.bind({
              ...target,
              ...(input.config?.length || input.selection || input.approvalIntent
                ? { expectConfig: true }
                : {}),
              ...(side
                ? {
                    forkSource: side.forkSource,
                    openParentHistory: (nativeFork) =>
                      this.#parentHistory(
                        id,
                        nativeFork
                          ? { ...side.inheritedContext, nativeFork: true }
                          : side.inheritedContext,
                      ),
                  }
                : {}),
              ...(recordIntent
                ? {
                    recordIntent: () => {
                      this.#checkAccepting(side?.parentSessionId)
                      recordIntent()
                    },
                  }
                : {}),
            })
          : await this.#engine.attachSession?.({ ...target, engineSessionId })
    } catch (error) {
      if (
        error instanceof EngineNotReadyError ||
        error instanceof EngineTimeoutError
      )
        this.#creations.clearRejectedIntent(id)
      throw error
    }
    if (!binding)
      throw new EngineSessionStateError(
        "This engine cannot open historical sessions.",
      )
    let unsubscribe: (() => void) | undefined
    let state: "loading" | "committed" | "released" = "loading"
    try {
      const inheritedContext =
        side &&
        (binding.forked
          ? { ...side.inheritedContext, nativeFork: true as const }
          : side.inheritedContext)
      if (
        binding.engineId !== this.#engine.id ||
        binding.protocol !== this.#engine.protocol ||
        (options.fork && !binding.forked) ||
        binding.appSessionId !== id ||
        binding.cwd !== input.cwd ||
        (engineSessionId !== undefined &&
          binding.engineSessionId !== engineSessionId)
      )
        throw new Error("Engine returned an invalid session binding.")
      this.#checkAccepting()
      const controls = this.#engine.configControls?.(binding) ?? []
      const modelId = controls.find(isAcpModelControl)?.id ?? "model"
      let selectedModel: string | undefined
      let selectedPermissionMode: string | undefined
      let cachedApprovalIntent: ApprovalIntent | undefined
      const choices = input.config ?? []
      // A model change can replace the effort control, including its ID.
      // Never let an agent supply a config ID or select a permission mode.
      const selection = input.selection
      const selectedControl = (model: boolean, value: string) => {
        const current = this.#engine.configControls?.(binding) ?? []
        const control = current.find(
          model ? isAcpModelControl : isAcpEffortControl,
        )
        if (
          !control ||
          isAcpModeControl(control) ||
          isAcpModelControl(control) !== model ||
          current.find(({ id }) => id === control.id) !== control
        )
          throw new EngineConfigUnavailableError(
            model ? "model" : "reasoning_effort",
            value,
          )
        return { configId: control.id, value, explicit: true }
      }
      const apply = async ({
        configId,
        value,
        explicit,
      }: EngineConfigChoice) => {
        let accepted = false
        try {
          accepted =
            (await this.#engine.configure?.(
              binding,
              configId,
              value,
              (field, selected) => {
                if (field === "selectedPermissionMode")
                  selectedPermissionMode = selected
              },
            )) === true
        } catch (error) {
          if (!(error instanceof AcpRpcError) || error.code === -32000)
            throw error
        }
        if (accepted) {
          if (configId === modelId) selectedModel = value
        } else if (explicit) {
          throw new EngineConfigUnavailableError(configId, value)
        }
        return accepted
      }
      if (selection) {
        await apply(selectedControl(true, selection.model))
        if (selection.reasoningEffort !== undefined)
          await apply(selectedControl(false, selection.reasoningEffort))
        const current = this.#engine.configControls?.(binding) ?? []
        if (current.find(isAcpModelControl)?.value !== selection.model)
          throw new EngineConfigUnavailableError("model", selection.model)
        if (
          selection.reasoningEffort !== undefined &&
          current.find(isAcpEffortControl)?.value !== selection.reasoningEffort
        )
          throw new EngineConfigUnavailableError(
            "reasoning_effort",
            selection.reasoningEffort,
          )
      } else {
        for (const choice of [
          ...choices.filter((choice) => choice.configId === modelId),
          ...choices.filter((choice) => choice.configId !== modelId),
        ]) {
          const control = (this.#engine.configControls?.(binding) ?? []).find(
            (item) => item.id === choice.configId,
          )
          const accepted = await apply(choice)
          if (accepted && control && isAcpModeControl(control)) {
            const intent = approvalIntentForModeOption(choice.value)
            if (intent) cachedApprovalIntent = intent
          }
        }
      }
      // Apply host-resolved approval intent without overwriting the user's
      // cached project preference when stepping down to a narrower engine.
      if (input.approvalIntent !== undefined) {
        const current = this.#engine.configControls?.(binding) ?? []
        const targetChoice = resolveApprovalIntentChoice(
          current,
          input.approvalIntent,
          {
            includeClientBypass:
              this.#engine.supportsClientBypass?.(binding) === true,
          },
        )
        if (targetChoice) {
          await apply({
            configId: targetChoice.control.id,
            value: targetChoice.value,
            explicit: true,
          })
          const confirmed =
            targetChoice.value === clientBypassMode
              ? selectedPermissionMode === clientBypassMode
              : (this.#engine.configControls?.(binding) ?? []).find(
                  (item) => item.id === targetChoice.control.id,
                )?.value === targetChoice.value
          if (!confirmed)
            throw new EngineConfigUnavailableError(
              targetChoice.control.id,
              targetChoice.value,
            )
        }
      }
      this.#checkAccepting()
      let catalog: EngineSessionChange
      let parent: EngineSessionChange | undefined
      this.#database.exec("BEGIN IMMEDIATE")
      try {
        // Recheck ownership after loading. Another database connection may
        // have committed this remote id while the engine was answering.
        if (
          options.fork &&
          this.historyBindings(binding.engineSessionId).length > 0
        )
          throw new EngineSessionStateError(
            "The fork did not create an independent session.",
          )
        if (engineSessionId !== undefined) {
          const local = this.#existingHistory(engineSessionId, input.cwd)
          if (local) return local
        }
        const now = Date.now()
        const session: ExternalAppSession & { engineTitle?: string } = {
          id,
          binding,
          createdAt: now,
          updatedAt: now,
          ...(selectedModel === undefined ? {} : { selectedModel }),
          ...(selectedPermissionMode === undefined
            ? {}
            : { selectedPermissionMode }),
          ...(side
            ? {
                placement: "side",
                parentSessionId: side.parentSessionId,
                sideActivity: {
                  id,
                  rolloutId: id,
                  updatedAt: new Date(now).toISOString(),
                  running: false,
                },
              }
            : {}),
          ...(input.projectId === undefined
            ? {}
            : { projectId: input.projectId }),
          ...(input.title === undefined
            ? {}
            : engineSessionId === undefined
              ? { title: input.title }
              : { engineTitle: input.title }),
        }
        this.#database
          .prepare(
            "INSERT INTO external_sessions (id,engine_id,data) VALUES(?,?,?)",
          )
          .run(id, this.#engine.id, JSON.stringify(session))
        if (cachedApprovalIntent !== undefined) {
          const approvalProjectId = resolveApprovalProjectId(
            this.#database,
            input.cwd,
            input.projectId,
          )
          if (approvalProjectId)
            saveProjectApprovalIntent(
              this.#database,
              approvalProjectId,
              cachedApprovalIntent,
            )
        }
        if (inheritedContext)
          this.#database
            .prepare("INSERT INTO external_side_contexts VALUES(?,?)")
            .run(id, JSON.stringify(inheritedContext))
        // subscribe drains load's buffered history synchronously. The first
        // visible directory row and the replay it advertises commit together.
        unsubscribe = this.#engine.subscribe(binding, (event) => {
          if (state === "committed") this.#append(id, event)
          else if (state === "loading") this.#writeEvent(id, event)
        })
        catalog = recordExternalChange(
          this.#database,
          id,
          undefined,
          undefined,
          this.summary(id),
        )
        if (side) parent = this.#recordCatalogChange(side.parentSessionId)
        this.#database.exec("COMMIT")
        state = "committed"
      } finally {
        if (this.#database.isTransaction) this.#database.exec("ROLLBACK")
      }
      this.#unsubscribe.set(id, unsubscribe)
      this.#publish?.(catalog)
      if (parent) this.#publish?.(parent)
      this.#changed?.(id, true)
      if (side) this.#changed?.(side.parentSessionId, true)
      const saved = this.#require(id)
      return side
        ? {
            ...saved,
            inheritedContext: inheritedContext ?? side.inheritedContext,
          }
        : saved
    } catch (error) {
      if (state === "loading" && error instanceof EngineConfigUnavailableError) {
        state = "released"
        await this.#engine.releaseBinding?.(binding, true)
        this.#creations.clearRejectedIntent(id)
      } else if (state === "loading" && error instanceof EngineTimeoutError) {
        state = "released"
        await this.#engine.releaseBinding?.(binding)
        this.#creations.clearRejectedIntent(id)
      }
      throw error
    } finally {
      if (state === "loading") {
        state = "released"
        unsubscribe?.()
        await this.#engine.releaseBinding?.(binding)
      }
    }
  }

  list(parentSessionId?: string): ExternalAppSession[] {
    this.#checkOpen()
    const select = "SELECT data FROM external_sessions WHERE engine_id=?"
    const order = " ORDER BY updated_at DESC,id DESC"
    const rows =
      parentSessionId === undefined
        ? this.#database.prepare(select + order).all(this.#engine.id)
        : this.#database
            .prepare(
              select +
                " AND json_extract(data,'$.parentSessionId')=? AND placement='side'" +
                order,
            )
            .all(this.#engine.id, parentSessionId)
    return rows.map((row) => storedSession(String(row.data)))
  }

  read(
    id: string,
    throughSeq = Number.MAX_SAFE_INTEGER,
  ): ExternalSessionRead | undefined {
    this.#checkOpen()
    const session = this.#session(id, true)
    if (session === undefined) return undefined
    const events = this.#database
      .prepare(
        "SELECT data FROM external_events WHERE session_id = ? AND seq <= ? ORDER BY seq",
      )
      .all(id, throughSeq)
      .map((row) => JSON.parse(String(row.data)) as ObservedEngineEvent)
    return {
      session,
      cursor: this.cursor(id),
      events,
      requests: this.#requests(id).map(publicReceipt),
      history: "observed",
      ...this.#queueSnapshot(id),
    }
  }

  #inheritedContext(id: string): EngineInheritedContext | undefined {
    const row = this.#database
      .prepare("SELECT data FROM external_side_contexts WHERE session_id=?")
      .get(id)
    return row && (JSON.parse(String(row.data)) as EngineInheritedContext)
  }

  #parentHistory(id: string, context: EngineInheritedContext | undefined) {
    if (!context) return undefined
    const parentId = context.sourceSessionId
    return openExternalParentHistory(
      context,
      () => {
        if (
          this.#closing ||
          this.#closed ||
          this.#deleting.has(id) ||
          this.#deleting.has(parentId) ||
          !this.#session(id)
        )
          return undefined
        const snapshot = this.read(parentId, context.throughSeq)
        return snapshot && { ...snapshot, session: this.summary(parentId) }
      },
      this.#openAttachment,
    )
  }

  hasSession(id: string): boolean {
    this.#checkOpen()
    return this.#session(id) !== undefined
  }

  send(
    id: string,
    input: EngineInput,
    mode: AdmissionMode = "auto",
    creationRequestId?: string,
  ): Promise<EngineSendResult> {
    return this.#run(async () => {
      if (
        creationRequestId !== undefined &&
        !this.#creations.ownsMainSession(creationRequestId, id)
      )
        return { status: "rejected", reason: "first_input_conflict" }
      const key = `${id}\0${input.requestId}`
      const pending = this.#sending.get(key)
      if (pending)
        return isDeepStrictEqual(pending.input, input)
          ? pending.result
          : { status: "rejected", reason: "request_conflict" }
      const result = this.#admit(
        id,
        input,
        mode,
        creationRequestId !== undefined,
      )
      this.#sending.set(key, { input, result })
      try {
        return await result
      } finally {
        this.#sending.delete(key)
        this.#finishArchive(id)
        if (
          !this.#queueReady.has(id) &&
          !externalSessionActivity(this.#database, id).activeTurnId &&
          !this.#requests(id).some(({ status }) => status === "pending")
        )
          this.#pauseQueue(id)
        this.#scheduleQueue(id)
      }
    }, id)
  }

  warm(id: string): void {
    const { binding, archivePending } = this.#require(id)
    if (
      this.#closing ||
      archivePending ||
      this.#deleting.has(id) ||
      this.#presentation(id)?.archived === 1 ||
      this.#engine.isConnected?.(binding)
    )
      return
    void this.#run(() => this.#bind(id), id).catch(() => {
      // A speculative reconnect does not admit input. Send reports its own bind failure.
    })
  }

  async #admit(
    id: string,
    input: EngineInput,
    mode: AdmissionMode,
    firstInput: boolean,
  ): Promise<EngineSendResult> {
    const session = this.#require(id)
    const row = this.#database
      .prepare(
        "SELECT data FROM external_requests WHERE session_id=? AND request_id=?",
      )
      .get(id, input.requestId)
    const existing = row
      ? (JSON.parse(String(row.data)) as StoredRequest)
      : undefined
    if (existing !== undefined) {
      if (!isDeepStrictEqual(existing.originalInput ?? existing.input, input))
        return { status: "rejected", reason: "request_conflict" }
      if (existing.status === "queued" && existing.queueId)
        return { status: "queued", queueId: existing.queueId }
      if (
        (existing.status === "accepted" || existing.status === "terminal") &&
        existing.turnId !== undefined
      )
        return { status: "accepted", turnId: existing.turnId, replayed: true }
      return {
        status: "rejected",
        reason:
          existing.status === "rejected"
            ? (existing.reason ?? "rejected")
            : "outcome_unknown",
      }
    }
    if (this.#forkingParents.has(id))
      return {
        status: "rejected",
        reason: "An external side chat is being created.",
      }
    if (session.archivePending)
      return {
        status: "rejected",
        reason: "This conversation is waiting to be archived.",
      }
    const running =
      externalSessionActivity(this.#database, id).activeTurnId !== undefined
    // Check after replay and before recording admission, without yielding.
    // Another client may have sent input since the create snapshot was read.
    const requests = this.#requests(id)
    if (firstInput && (running || requests.length))
      return { status: "rejected", reason: "first_input_conflict" }
    const starting = requests.some(({ status }) => status === "pending")
    const canSteer = () =>
      this.#engine.canSteer?.(session.binding) ??
      this.#engine.capabilities.steer
    let guard: Parameters<EngineAdapter["send"]>[2]
    if (typeof mode === "object") {
      // Guarded sends can't queue behind or steer another client's work.
      if (
        starting ||
        requests.some(
          (request) =>
            request.status === "queued" ||
            (request.status === "unknown" && !request.acknowledged) ||
            (request.status === "accepted" &&
              request.turnId !== mode.expectedTurnId),
        )
      )
        return { status: "rejected", reason: "session_busy" }
      // Binding and attachment preparation can outlive the targeted turn.
      guard = () => {
        const activity = externalSessionActivity(this.#database, id)
        if (
          activity.activeTurnId !== mode.expectedTurnId ||
          (mode.expectedTurnId === undefined &&
            (activity.status !== "idle" ||
              this.#engine.hasPendingInteractions?.(session.binding)))
        )
          return { status: "rejected", reason: "session_busy" }
        if (mode.expectedTurnId !== undefined && !canSteer())
          return { status: "rejected", reason: "cannot_steer" }
      }
      const rejection = guard()
      if (rejection) return rejection
    } else if (mode === "queue" || starting || (running && !canSteer()))
      return this.#enqueue(id, input, running || starting)
    // Persist the intent before crossing the process boundary. Any exception
    // after this fence leaves an unknown outcome which cannot be blindly sent.
    const pending: PendingRequest = {
      requestId: input.requestId,
      input,
      status: "pending",
    }
    if (!this.#saveRequest(id, pending))
      return {
        status: "rejected",
        reason: "Restore this conversation before sending a message.",
      }
    this.#queueReady.delete(id)
    return this.#send(id, pending, undefined, guard)
  }

  #readQueue(id: string): EngineSessionQueue | undefined {
    const row = this.#database
      .prepare("SELECT data FROM external_input_queues WHERE session_id=?")
      .get(id)
    return row && (JSON.parse(String(row.data)) as EngineSessionQueue)
  }

  #queueSnapshot(id: string) {
    const queue = this.#readQueue(id)
    return queue ? { queue } : {}
  }

  #writeQueue(
    id: string,
    queue: EngineSessionQueue,
    operation: EngineQueueOperation,
    receipt?: StoredRequest,
  ): EngineSessionChange {
    const { items, ...state } = queue
    if (items.length)
      this.#database
        .prepare(`
        INSERT INTO external_input_queues VALUES (?,?)
        ON CONFLICT(session_id) DO UPDATE SET data=excluded.data
      `)
        .run(id, JSON.stringify(queue))
    else
      this.#database
        .prepare("DELETE FROM external_input_queues WHERE session_id=?")
        .run(id)
    if (receipt) this.#writeRequest(id, receipt)
    return recordExternalChange(
      this.#database,
      id,
      undefined,
      receipt ? [publicReceipt(receipt)] : undefined,
      undefined,
      { ...state, ...operation },
    )
  }

  #saveQueue(
    id: string,
    queue: EngineSessionQueue,
    operation: EngineQueueOperation,
    receipt?: StoredRequest,
  ) {
    this.#database.exec("BEGIN IMMEDIATE")
    let change: EngineSessionChange
    try {
      change = this.#writeQueue(id, queue, operation, receipt)
      this.#database.exec("COMMIT")
    } finally {
      if (this.#database.isTransaction) this.#database.exec("ROLLBACK")
    }
    this.#publish?.(change)
    if (!this.#publish) this.#changed?.(id)
  }

  async #captureQueueContent(id: string, content: InputContent | undefined) {
    if (!content?.attachments.length) return
    const prepared = await this.#prepareAttachments?.(
      id,
      `queue_assets_${randomUUID()}`,
      content.attachments,
    )
    if (!prepared)
      throw new EngineSessionStateError("Engine attachments are unavailable.")
    return prepared
  }

  async #enqueue(
    id: string,
    input: EngineInput,
    followsTurn: boolean,
  ): Promise<EngineSendResult> {
    const queueId = `queue_${randomUUID()}`
    const prepared = await this.#captureQueueContent(id, input.content)
    let saved = false
    try {
      this.#checkAccepting(id)
      if (
        this.#presentation(id)?.archived === 1 ||
        this.#require(id).archivePending
      )
        return {
          status: "rejected",
          reason: "Restore this conversation before sending a message.",
        }
      const queue = this.#readQueue(id)
      const content =
        prepared && input.content
          ? { ...input.content, attachments: prepared.attachments }
          : input.content
      const item = {
        id: queueId,
        requestId: input.requestId,
        text: input.text,
        createdAt: Date.now(),
        ...(content === undefined ? {} : { content }),
      }
      const active =
        externalSessionActivity(this.#database, id).activeTurnId !==
          undefined ||
        this.#requests(id).some(({ status }) => status === "pending")
      this.#saveQueue(
        id,
        {
          items: [...(queue?.items ?? []), item],
          paused:
            queue?.paused ??
            !(followsTurn && (active || this.#queueReady.has(id))),
          ...(queue?.failure ? { failure: queue.failure } : {}),
        },
        { op: "upsert", item, index: queue?.items.length ?? 0 },
        { input, requestId: input.requestId, queueId, status: "queued" },
      )
      saved = true
      return { status: "queued", queueId }
    } finally {
      if (!saved) await prepared?.rollback()
    }
  }

  queue(id: string, action: EngineQueueAction): Promise<boolean> {
    return this.#run(async () => {
      const queue = this.#readQueue(id)
      if (!queue) return false
      if (action.action === "reorder") {
        const order = new Map(action.queueIds.map((id, index) => [id, index]))
        if (
          order.size !== queue.items.length ||
          action.queueIds.length !== order.size ||
          queue.items.some(({ id }) => !order.has(id))
        )
          return false
        this.#saveQueue(
          id,
          {
            ...queue,
            items: queue.items.toSorted(
              (a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0),
            ),
          },
          { op: "reorder", queueIds: action.queueIds },
        )
        return true
      }
      const item = queue.items.find(({ id }) => id === action.queueId)
      if (!item) return false
      if (action.action === "start")
        return this.#startQueuedInput(id, queue, item)
      if (action.action === "cancel") {
        const receipt = this.#queuedReceipt(id, item)
        const { failure, ...remaining } = queue
        this.#saveQueue(
          id,
          {
            ...remaining,
            items: queue.items.filter(({ id }) => id !== item.id),
            ...(failure && failure.queueId !== item.id ? { failure } : {}),
          },
          { op: "remove", queueId: item.id },
          { ...receipt, status: "rejected", reason: "queue_cancelled" },
        )
        return true
      }
      if (action.action !== "update") return false
      const prepared = isDeepStrictEqual(
        item.content?.attachments,
        action.content?.attachments,
      )
        ? undefined
        : await this.#captureQueueContent(id, action.content)
      let saved = false
      try {
        this.#checkAccepting(id)
        const current = this.#readQueue(id)
        if (!current) return false
        const index = current.items.findIndex((entry) => entry.id === item.id)
        if (index < 0) return false
        const { content: _content, ...metadata } = item
        const content =
          prepared && action.content
            ? { ...action.content, attachments: prepared.attachments }
            : action.content
        const updated = {
          ...metadata,
          text: action.text,
          ...(content === undefined ? {} : { content }),
        }
        const { failure, ...remaining } = current
        this.#saveQueue(
          id,
          {
            ...remaining,
            ...(failure && failure.queueId !== item.id ? { failure } : {}),
            items: current.items.with(index, updated),
          },
          { op: "upsert", item: updated, index },
        )
        saved = true
        return true
      } finally {
        if (!saved) await prepared?.rollback()
      }
    }, id)
  }

  #queuedReceipt(id: string, item: EngineQueuedInput): ExternalRequest {
    const receipt = this.#requests(id).find(
      ({ requestId }) => requestId === item.requestId,
    )
    if (receipt?.status !== "queued")
      throw new Error("Queued input has no admission receipt.")
    return receipt
  }

  async #startQueuedInput(
    id: string,
    queue: EngineSessionQueue,
    item: EngineQueuedInput,
  ): Promise<boolean> {
    const { binding, archivePending } = this.#require(id)
    const activity = externalSessionActivity(this.#database, id)
    if (
      this.#forkingParents.has(id) ||
      archivePending ||
      this.#presentation(id)?.archived === 1 ||
      activity.activeTurnId ||
      activity.pendingApprovalCount ||
      this.#engine.hasPendingInteractions?.(binding) ||
      this.#requests(id).some(({ status }) => status === "pending")
    )
      return false
    const receipt = this.#queuedReceipt(id, item)
    const input = {
      requestId: receipt.requestId,
      text: item.text,
      ...(item.content === undefined ? {} : { content: item.content }),
    }
    const pending: PendingRequest = {
      requestId: receipt.requestId,
      input,
      status: "pending",
      ...(isDeepStrictEqual(input, receipt.input)
        ? {}
        : { originalInput: receipt.input }),
    }
    // Retire the queue item and persist its send intent in the same transaction.
    // A crash beyond this point leaves a receipt to reconcile without replaying.
    this.#saveQueue(
      id,
      { items: queue.items.filter(({ id }) => id !== item.id), paused: false },
      { op: "remove", queueId: item.id },
      pending,
    )
    try {
      const result = await this.#send(id, pending, {
        item,
        receipt,
        index: queue.items.indexOf(item),
        paused: queue.paused,
      })
      if (result.status === "accepted") {
        this.#scheduleQueue(id)
        return true
      }
      if (
        result.status === "rejected" &&
        result.reason === "pending_interaction"
      )
        this.#scheduleQueue(id)
      else this.#pauseQueue(id)
      return false
    } catch (error) {
      this.#pauseQueue(id)
      throw error
    } finally {
      this.#finishArchive(id)
    }
  }

  #pauseQueue(id: string) {
    this.#queueReady.delete(id)
    const queue = this.#readQueue(id)
    if (queue?.items.length && !queue.paused)
      this.#saveQueue(id, { ...queue, paused: true }, { op: "state" })
  }

  #scheduleQueue(id: string) {
    if (!this.#queueReady.has(id)) return
    // Notifications buffered after the response may contain a permission or
    // elicitation. Give the transport a chance to deliver them first.
    setImmediate(() => this.#advanceQueue(id))
  }

  #advanceQueue(id: string) {
    if (
      this.#closing ||
      this.#closed ||
      this.#deleting.has(id) ||
      !this.#queueReady.has(id)
    )
      return
    const queue = this.#readQueue(id)
    const item = queue?.items[0]
    if (!queue || !item || queue.paused) return
    if (this.#engine.isConnected?.(this.#require(id).binding) === false) {
      this.#pauseQueue(id)
      return
    }
    void this.#run(() => this.#startQueuedInput(id, queue, item), id).catch(
      (error: unknown) => {
        if (!(error instanceof Error)) throw error
        console.error(
          "Could not dispatch queued external input.",
          error.message,
        )
      },
    )
  }

  async #send(
    id: string,
    pending: PendingRequest,
    queued?: {
      item: EngineQueuedInput
      receipt: ExternalRequest
      index: number
      paused: boolean
    },
    guard?: Parameters<EngineAdapter["send"]>[2],
  ): Promise<EngineSendResult> {
    const { input } = pending
    let prepared: PreparedAttachments | undefined
    let dispatched = false
    const reject = (reason: string): EngineSendResult => {
      if (queued) {
        const deferred = reason === "pending_interaction"
        if (!deferred) this.#queueReady.delete(id)
        const current = this.#readQueue(id)
        const items = [...(current?.items ?? [])]
        const index = Math.min(queued.index, items.length)
        items.splice(index, 0, queued.item)
        this.#saveQueue(
          id,
          {
            items,
            paused:
              !deferred ||
              queued.paused ||
              current?.paused === true ||
              !this.#queueReady.has(id),
            ...(!deferred
              ? { failure: { queueId: queued.item.id, reason } }
              : {}),
          },
          { op: "upsert", item: queued.item, index },
          queued.receipt,
        )
      } else this.#saveRequest(id, { ...pending, status: "rejected", reason })
      return { status: "rejected", reason }
    }
    try {
      const binding = await this.#bind(id)
      this.#checkAccepting(id)
      let content = input.content
      if (!queued && content !== undefined && content.attachments.length > 0) {
        try {
          prepared = await this.#prepareAttachments?.(
            id,
            input.requestId,
            content.attachments,
          )
          if (prepared === undefined)
            throw new Error("Engine attachments are unavailable.")
        } catch (error) {
          const reason =
            error instanceof Error
              ? error.message
              : "Could not prepare engine attachments."
          return reject(reason)
        }
        content = { ...content, attachments: prepared.attachments }
      }
      this.#checkAccepting(id)
      let prefix: string | undefined
      if (this.#require(id).placement === "side") {
        const first = !this.#requests(id).some(
          (request) =>
            request.requestId !== input.requestId &&
            request.status !== "rejected" &&
            request.status !== "queued",
        )
        prefix = sidePromptPrefix(
          input.requestId,
          first ? this.#inheritedContext(id) : undefined,
          this.#engine.hasParentHistoryTool?.(binding),
        )
      }
      dispatched = true
      const result = await this.#engine.send(
        binding,
        {
          ...input,
          ...(content === undefined ? {} : { content }),
          ...(prefix === undefined ? {} : { sidePromptPrefix: prefix }),
        },
        queued
          ? () => {
              if (
                this.#engine.hasPendingInteractions?.(binding) ||
                externalSessionActivity(this.#database, id).pendingApprovalCount
              )
                return { status: "rejected", reason: "pending_interaction" }
              // Keep the completion's dispatch eligibility while preparing the
              // prompt so an interrupted dispatch can wait for the interaction.
              this.#queueReady.delete(id)
            }
          : guard,
      )
      if (result.status === "rejected") {
        await prepared?.rollback()
        return reject(result.reason)
      }
      const latest = this.#database
        .prepare(
          "SELECT json_extract(data, '$.event') AS event FROM external_events WHERE session_id=? AND json_valid(data) AND json_extract(data, '$.event.type')='turn.status' AND json_extract(data, '$.event.turnId')=? ORDER BY seq DESC LIMIT 1",
        )
        .get(id, result.turnId)
      const observed = latest
        ? (JSON.parse(String(latest.event)) as EngineEvent)
        : undefined
      const status =
        observed?.type === "turn.status" && observed.status === "disconnected"
          ? "unknown"
          : observed?.type === "turn.status" &&
              ["completed", "failed", "cancelled"].includes(observed.status)
            ? "terminal"
            : "accepted"
      const retiredUnknowns =
        status === "accepted" || status === "terminal"
          ? this.#requests(id)
              .filter(
                (request) =>
                  request.requestId !== pending.requestId &&
                  request.status === "unknown" &&
                  request.turnId !== undefined &&
                  !request.acknowledged,
              )
              .map(
                (request): StoredRequest => ({ ...request, acknowledged: true }),
              )
          : []
      this.#saveRequest(
        id,
        {
          ...pending,
          status,
          turnId: result.turnId,
        },
        retiredUnknowns,
      )
      this.#append(id, {
        type: "input.submitted",
        requestId: input.requestId,
        turnId: result.turnId,
        text: input.text,
        ...(result.steered ? { steered: true } : {}),
        ...(content === undefined ? {} : { content }),
      })
      return result
    } catch (error) {
      const reason =
        error instanceof Error ? error.message : "Engine send failed."
      if (!dispatched) {
        await prepared?.rollback()
        reject(reason)
      } else
        this.#saveRequest(id, {
          ...pending,
          status: "unknown",
          reason,
        })
      throw error
    }
  }

  acknowledgeRequest(id: string, requestId: string): boolean {
    this.#require(id)
    this.#database.exec("BEGIN IMMEDIATE")
    let change: EngineSessionChange | undefined
    try {
      const row = this.#database
        .prepare(
          "SELECT data FROM external_requests WHERE session_id=? AND request_id=?",
        )
        .get(id, requestId)
      if (!row) return false
      const existing = JSON.parse(String(row.data)) as StoredRequest
      if (existing.status !== "unknown" || existing.acknowledged) return false
      const updated: StoredRequest = { ...existing, acknowledged: true }
      this.#writeRequest(id, updated)
      change = recordExternalChange(this.#database, id, undefined, [
        publicReceipt(updated),
      ])
      this.#database.exec("COMMIT")
    } finally {
      if (this.#database.isTransaction) this.#database.exec("ROLLBACK")
    }
    if (change) this.#publish?.(change)
    return true
  }

  cancel(id: string, turnId: string) {
    return this.#run(async () => {
      const binding = await this.#bind(id)
      this.#checkAccepting(id)
      return this.#engine.cancel(binding, turnId)
    }, id)
  }

  configure(id: string, configId: string, value: string): Promise<boolean> {
    return this.#run(async () => {
      const binding = await this.#bind(id)
      this.#checkAccepting(id)
      const control = this.#engine
        .configControls?.(binding)
        ?.find((option) => option.id === configId)
      const accepted =
        (await this.#engine.configure?.(
          binding,
          configId,
          value,
          (field, selected) => this.#saveSelection(id, field, selected),
        )) ?? false
      if (accepted && control && isAcpModeControl(control)) {
        const intent = approvalIntentForModeOption(value)
        if (intent) {
          const session = this.#session(id)
          const projectId = resolveApprovalProjectId(
            this.#database,
            session?.binding.cwd,
            session?.projectId,
          )
          if (projectId)
            saveProjectApprovalIntent(this.#database, projectId, intent)
        }
      }
      return accepted
    }, id)
  }

  #saveSelection(
    id: string,
    field: "selectedModel" | "selectedPermissionMode",
    value: string,
  ): void {
    const path = `$.${field}`
    let change: EngineSessionChange | undefined
    this.#database.exec("BEGIN IMMEDIATE")
    try {
      const update = this.#database
        .prepare(
          "UPDATE external_sessions SET data=json_set(data,?,?) WHERE id=? AND json_extract(data,?) IS NOT ?",
        )
        .run(path, value, id, path, value)
      if (update.changes) change = this.#recordCatalogChange(id)
      this.#database.exec("COMMIT")
    } finally {
      if (this.#database.isTransaction) this.#database.exec("ROLLBACK")
    }
    if (change) this.#publish?.(change)
  }

  respondPermission(
    id: string,
    response: EnginePermissionResponse,
  ): Promise<boolean> {
    return this.#run(() => this.#respondPermission(id, response), id)
  }

  async #respondPermission(
    id: string,
    response: EnginePermissionResponse,
  ): Promise<boolean> {
    const binding = await this.#bind(id)
    this.#checkAccepting(id)
    const resolved = await this.#engine.respondPermission(binding, response)
    if (resolved)
      this.#append(id, {
        type: "permission.resolved",
        requestId: response.requestId,
        optionId: response.optionId,
        ...(response.turnId === undefined ? {} : { turnId: response.turnId }),
      })
    return resolved
  }

  subscribe(
    id: string,
    listener: (event: ObservedEngineEvent) => void,
  ): () => void {
    this.#checkAccepting()
    this.#require(id)
    const listeners = this.#listeners.get(id) ?? new Set()
    listeners.add(listener)
    this.#listeners.set(id, listeners)
    return () => {
      listeners.delete(listener)
      if (listeners.size === 0) this.#listeners.delete(id)
    }
  }

  promote(id: string): ExternalAppSession {
    this.#checkAccepting(id)
    const session = this.#require(id)
    const parentId = session.parentSessionId
    if (session.placement !== "side" || !parentId)
      throw new EngineSessionStateError("Session is not an attached side chat.")
    let child: EngineSessionChange
    let parent: EngineSessionChange
    this.#database.exec("BEGIN IMMEDIATE")
    try {
      // The frozen context still identifies the injected prompt on ACP replay.
      this.#database
        .prepare(`UPDATE external_sessions
        SET data=json_remove(data,'$.placement','$.parentSessionId','$.sideActivity')
        WHERE id=?`)
        .run(id)
      child = this.#recordCatalogChange(id)
      parent = this.#recordCatalogChange(parentId)
      this.#database.exec("COMMIT")
    } finally {
      if (this.#database.isTransaction) this.#database.exec("ROLLBACK")
    }
    this.#publish?.(child)
    this.#publish?.(parent)
    this.#changed?.(id, true)
    this.#changed?.(parentId, true)
    return this.#require(id)
  }

  delete(id: string, scope?: DeleteScope): Promise<boolean> {
    const pending = this.#deleting.get(id)
    if (pending) return pending
    this.#checkAccepting(id)
    const task = this.#run(async () => {
      const session = this.#session(id)
      if (!session) return false
      // Register the family fence before any disposal can notify listeners.
      await Promise.resolve()
      // A side chat already past session/new may still publish a child.
      await Promise.allSettled(this.#operationsBySession.get(id) ?? [])
      const children = this.list(id)
      if (children.some((child) => this.#deleting.has(child.id)))
        throw new EngineSessionStateError(
          "Side chat deletion is already in progress.",
        )
      await Promise.all(
        children.map((child) =>
          Promise.allSettled(this.#operationsBySession.get(child.id) ?? []),
        ),
      )
      const targets = [...children, session]
      if (
        scope &&
        !coversDeletion(scope, {
          ...(session.parentSessionId
            ? { parentSessionId: session.parentSessionId }
            : {}),
          sideChatIds: children.map((child) => child.id),
          runningIds: targets
            .filter((target) => {
              const activity = externalSessionActivity(
                this.#database,
                target.id,
              )
              return (
                activity.activeTurnId ||
                activity.pendingApprovalCount ||
                this.#requests(target.id).some(
                  (request) => request.status === "pending",
                )
              )
            })
            .map((target) => target.id),
        })
      )
        throw new EngineSessionStateError(
          "Conversation activity or side chats changed. Review and retry deletion.",
        )
      const stopped = await Promise.allSettled(
        targets.map((target) => this.#stopForDeletion(target)),
      )
      for (const result of stopped)
        if (result.status === "rejected") throw result.reason
      await Promise.all(
        targets.map((target) => this.#engine.releaseBinding?.(target.binding)),
      )

      let parent: EngineSessionChange | undefined
      this.#database.exec("BEGIN IMMEDIATE")
      try {
        const tombstone = this.#database.prepare(
          "UPDATE external_creations SET params=NULL WHERE session_id=?",
        )
        const removeRequests = this.#database.prepare(
          "DELETE FROM external_requests WHERE session_id=?",
        )
        const removeEvents = this.#database.prepare(
          "DELETE FROM external_events WHERE session_id=?",
        )
        const removeSession = this.#database.prepare(
          "DELETE FROM external_sessions WHERE id=?",
        )
        for (const target of targets) {
          tombstone.run(target.id)
          removeRequests.run(target.id)
          removeEvents.run(target.id)
          removeSession.run(target.id)
        }
        if (session.parentSessionId)
          parent = this.#recordCatalogChange(session.parentSessionId)
        this.#database.exec("COMMIT")
      } finally {
        if (this.#database.isTransaction) this.#database.exec("ROLLBACK")
      }
      for (const target of targets) {
        this.#unsubscribe.get(target.id)?.()
        this.#unsubscribe.delete(target.id)
        this.#listeners.delete(target.id)
        this.#notifications?.forget(target.id)
        this.#queueReady.delete(target.id)
        this.#removed?.(target.binding)
        this.#changed?.(target.id, true)
      }
      if (parent) this.#publish?.(parent)
      if (session.parentSessionId)
        this.#changed?.(session.parentSessionId, true)
      await Promise.all(
        targets.map((target) => this.#discardAssets?.(target.id)),
      )
      return true
    }).finally(() => this.#deleting.delete(id))
    this.#deleting.set(id, task)
    return task
  }

  async #stopForDeletion(session: ExternalAppSession): Promise<void> {
    // A stalled peer must not hold the catalog mutation fence indefinitely.
    const waitForStopMs = 30_000
    const requests = this.#requests(session.id)
    if (
      requests.some(
        (request) =>
          request.status === "unknown" || request.status === "pending",
      )
    ) {
      if (await this.#engine.tryCloseSession?.(session.binding, waitForStopMs))
        return
      throw new EngineSessionStateError(
        "Cannot confirm the external engine stopped. The engine must support session/close to delete this uncertain session.",
      )
    }
    for (const request of requests) {
      if (request.status !== "accepted" || !request.turnId) continue
      const terminal = Promise.withResolvers<string>()
      const unsubscribe = this.subscribe(session.id, ({ event }) => {
        if (
          event.type === "turn.status" &&
          event.turnId === request.turnId &&
          event.status !== "running" &&
          event.status !== "accepted"
        )
          terminal.resolve(event.status)
      })
      const timer = setTimeout(() => terminal.resolve("timeout"), waitForStopMs)
      try {
        const result = await this.#engine.cancel(
          session.binding,
          request.turnId,
        )
        if (
          result.status === "not_running" &&
          this.#requests(session.id).find(
            (entry) => entry.requestId === request.requestId,
          )?.status !== "terminal"
        )
          throw new EngineSessionStateError(
            "External engine did not confirm that the active turn stopped.",
          )
        if (result.status === "requested") {
          const outcome = await terminal.promise
          if (outcome === "disconnected" || outcome === "timeout")
            throw new EngineSessionStateError(
              "External engine did not confirm cancellation. Its observed history has been retained.",
            )
        }
      } finally {
        clearTimeout(timer)
        unsubscribe()
      }
    }
  }

  close(): Promise<void> {
    if (this.#closed) return Promise.resolve()
    this.#closing = true
    this.#closeTask ??= this.#close()
    return this.#closeTask
  }

  async #close(): Promise<void> {
    // Keep the journal writable while shutdown events and in-flight operations
    // settle. The admission fence prevents their awaits from reconnecting.
    // Adapter close must settle active requests before the journal is closed.
    try {
      await this.#engine.close()
    } finally {
      await Promise.allSettled(this.#operations)
      for (const [id, unsubscribe] of this.#unsubscribe) {
        unsubscribe()
        this.#notifications?.forget(id)
      }
      this.#listeners.clear()
      this.#closeDatabase()
      this.#closed = true
    }
  }

  async #bind(id: string): Promise<EngineBinding> {
    const session = this.#require(id)
    const existing = this.#bound.get(id)
    if (existing !== undefined) return existing
    const pending = (async () => {
      const readParentHistory = this.#parentHistory(
        id,
        this.#inheritedContext(id),
      )
      const binding = await this.#engine.bind({
        ...(session.projectId ? { projectId: session.projectId } : {}),
        ...(session.selectedModel
          ? { selectedModel: session.selectedModel }
          : {}),
        ...(session.selectedPermissionMode
          ? { selectedPermissionMode: session.selectedPermissionMode }
          : {}),
        appSessionId: id,
        engineSessionId: session.binding.engineSessionId,
        cwd: session.binding.cwd,
        ...(readParentHistory
          ? { openParentHistory: () => readParentHistory }
          : {}),
      })
      if (
        binding.engineSessionId !== session.binding.engineSessionId ||
        binding.engineId !== session.binding.engineId ||
        binding.appSessionId !== id ||
        binding.cwd !== session.binding.cwd
      )
        throw new Error(
          "Engine reconnect changed the immutable session binding.",
        )
      try {
        this.#checkAccepting(id)
      } catch (error) {
        // An in-flight reconnect may have completed after delete released the
        // earlier process. Release the newly established connection as well.
        await this.#engine.releaseBinding?.(binding)
        throw error
      }
      this.#listen(binding)
      return binding
    })()
    this.#bound.set(id, pending)
    try {
      return await pending
    } finally {
      this.#bound.delete(id)
    }
  }

  #listen(binding: EngineBinding): void {
    this.#unsubscribe.get(binding.appSessionId)?.()
    // Adapters can drain imported history synchronously on reconnect.
    let live = false
    this.#unsubscribe.set(
      binding.appSessionId,
      this.#engine.subscribe(binding, (event) => {
        this.#append(binding.appSessionId, event, live)
      }),
    )
    live = true
  }

  #append(id: string, event: ObservedEngineEvent["event"], live = true): void {
    this.#database.exec("BEGIN IMMEDIATE")
    let change: EngineSessionChange
    let parent: EngineSessionChange | undefined
    let queueChange: EngineSessionChange | undefined
    let queueOutcome: "ready" | "paused" | undefined
    try {
      if (
        event.type === "turn.status" &&
        event.status !== "accepted" &&
        event.status !== "running"
      ) {
        const wasActive =
          externalSessionActivity(this.#database, id).activeTurnId ===
          event.turnId
        if (wasActive || event.status === "disconnected")
          queueOutcome =
            wasActive && event.status === "completed" ? "ready" : "paused"
      }
      const written = this.#writeEvent(id, event)
      change = written.change
      if (written.parentId) parent = this.#recordCatalogChange(written.parentId)
      if (queueOutcome === "paused") {
        const queue = this.#readQueue(id)
        if (queue?.items.length && !queue.paused)
          queueChange = this.#writeQueue(
            id,
            { ...queue, paused: true },
            { op: "state" },
          )
      }
      this.#database.exec("COMMIT")
    } finally {
      if (this.#database.isTransaction) this.#database.exec("ROLLBACK")
    }
    this.#publish?.(change)
    if (!this.#publish) this.#changed?.(id, change.session ? true : undefined)
    if (parent) {
      this.#publish?.(parent)
      if (!this.#publish) this.#changed?.(parent.sessionId, true)
    }
    if (live) this.#notifications?.observe(change)
    if (change.event)
      for (const listener of this.#listeners.get(id) ?? [])
        listener(change.event)
    if (queueChange) this.#publish?.(queueChange)
    if (
      queueOutcome ||
      event.type === "permission.resolved" ||
      event.type === "interaction.settled" ||
      event.type === "observation.ended"
    )
      if (this.#finishArchive(id)) return
    if (queueOutcome === "ready") this.#queueReady.add(id)
    if (queueOutcome === "paused") this.#queueReady.delete(id)
    if (
      queueOutcome === "ready" ||
      event.type === "permission.resolved" ||
      event.type === "interaction.settled"
    ) {
      this.#scheduleQueue(id)
    }
  }

  #writeEvent(
    id: string,
    event: ObservedEngineEvent["event"],
  ): { change: EngineSessionChange; parentId?: string } {
    const reportedTitle =
      event.type === "session.update" &&
      event.update.sessionUpdate === "session_info_update"
        ? event.update.title
        : undefined
    const session =
      reportedTitle !== undefined ||
      event.type === "turn.status" ||
      event.type === "input.submitted"
        ? this.#require(id)
        : undefined
    const previousTitle = session?.title
    const side = session?.sideActivity
    const authoredTitle =
      (side
        ? !side.title
        : session?.binding.protocol && !previousTitle) &&
      event.type === "input.submitted"
        ? normalizeSessionTitle(
            event.text ||
              event.content?.references?.[0]?.text ||
              event.content?.attachments[0]?.name,
          )
        : undefined
    const titlePatch =
      typeof reportedTitle === "string" || reportedTitle === null
        ? side
          ? (normalizeSessionTitle(reportedTitle) ?? null)
          : reportedTitle
        : authoredTitle && session?.binding.forked && !side
          ? `⑂ ${authoredTitle}`
          : authoredTitle
    const receipts: ExternalRequest[] = []
    const head = this.#database
      .prepare(
        "SELECT event_seq FROM external_session_heads WHERE session_id=?",
      )
      .get(id)
    const observed: ObservedEngineEvent = {
      seq: Number(head?.event_seq ?? 0) + 1,
      createdAt: Date.now(),
      event,
    }

    this.#database
      .prepare(
        "INSERT INTO external_events (session_id, seq, data) VALUES (?, ?, ?)",
      )
      .run(id, observed.seq, JSON.stringify(observed))
    if (event.type === "turn.status") {
      const status =
        event.status === "disconnected"
          ? "unknown"
          : ["completed", "failed", "cancelled"].includes(event.status)
            ? "terminal"
            : undefined
      if (status !== undefined) {
        const matching = this.#database
          .prepare(
            "SELECT data FROM external_requests WHERE session_id=? AND json_valid(data) AND json_extract(data,'$.turnId')=?",
          )
          .all(id, event.turnId)
        for (const row of matching) {
          const request = JSON.parse(String(row.data)) as StoredRequest
          const updated: StoredRequest = { ...request, status }
          this.#writeRequest(id, updated)
          receipts.push(publicReceipt(updated))
        }
      }
    }
    const completed =
      event.type === "turn.status" && event.status === "completed"
    const terminal =
      event.type === "turn.status" &&
      event.status !== "accepted" &&
      event.status !== "running"
    const sideChanged =
      side !== undefined &&
      (event.type === "turn.status" ||
        (titlePatch !== undefined && (titlePatch ?? undefined) !== side.title))
    this.#database
      .prepare(
        "UPDATE external_sessions SET data = json_patch(data, ?) WHERE id = ?",
      )
      .run(
        JSON.stringify({
          updatedAt: observed.createdAt,
          engineTitle: titlePatch,
          latestCompletionSeq: completed ? observed.seq : undefined,
          sideActivity: sideChanged
            ? {
                title: titlePatch,
                updatedAt: new Date(observed.createdAt).toISOString(),
                ...(event.type === "turn.status" ? { running: !terminal } : {}),
                ...(completed ? { latestCompletionSeq: observed.seq } : {}),
                ...(event.type === "turn.status" && event.status === "failed"
                  ? { latestFailureSeq: observed.seq }
                  : {}),
                ...(terminal
                  ? {
                      lastTurnStatus: completed
                        ? "completed"
                        : event.status === "failed"
                          ? "failed"
                          : "interrupted",
                    }
                  : {}),
              }
            : undefined,
          observingBackground:
            event.type === "turn.background"
              ? true
              : event.type === "observation.ended"
                ? null
                : undefined,
        }),
        id,
      )
    const activityChanged = updateExternalActivity(this.#database, id, event)
    const titleChanged =
      titlePatch !== undefined && this.#require(id).title !== previousTitle
    return {
      change: recordExternalChange(
        this.#database,
        id,
        observed,
        receipts,
        activityChanged ||
          titleChanged ||
          completed ||
          sideChanged ||
          event.type === "input.submitted"
          ? this.summary(id)
          : undefined,
      ),
      ...(sideChanged && session?.parentSessionId
        ? { parentId: session.parentSessionId }
        : {}),
    }
  }

  #requests(id: string): StoredRequest[] {
    return this.#database
      .prepare(
        "SELECT data FROM external_requests WHERE session_id = ? ORDER BY rowid",
      )
      .all(id)
      .map((row) => JSON.parse(String(row.data)) as StoredRequest)
  }

  #presentation(id: string) {
    if (
      !this.#database
        .prepare("SELECT 1 FROM sqlite_schema WHERE name='sidebar_entries'")
        .get()
    )
      return undefined
    return this.#database
      .prepare("SELECT title,archived FROM sidebar_entries WHERE thread_id=?")
      .get(id)
  }

  #saveRequest(
    id: string,
    request: StoredRequest,
    extra: readonly StoredRequest[] = [],
  ): boolean {
    this.#database.exec("BEGIN IMMEDIATE")
    let change: EngineSessionChange
    try {
      // The pending intent and the sidebar's archive guard serialize on this
      // database. Receipt replays never pass through new admission.
      if (
        request.status === "pending" &&
        this.#presentation(id)?.archived === 1
      )
        return false
      this.#writeRequest(id, request)
      for (const item of extra) this.#writeRequest(id, item)
      change = recordExternalChange(this.#database, id, undefined, [
        publicReceipt(request),
        ...extra.map(publicReceipt),
      ])
      this.#database.exec("COMMIT")
    } finally {
      if (this.#database.isTransaction) this.#database.exec("ROLLBACK")
    }
    this.#publish?.(change)
    return true
  }

  #writeRequest(id: string, request: StoredRequest): void {
    this.#database
      .prepare(
        "INSERT INTO external_requests (session_id, request_id, data) VALUES (?, ?, ?) ON CONFLICT(session_id, request_id) DO UPDATE SET data = excluded.data",
      )
      .run(id, request.requestId, JSON.stringify(request))
  }

  #session(id: string, includeContext = false): ExternalAppSession | undefined {
    const row = this.#database
      .prepare(
        "SELECT data FROM external_sessions WHERE id = ? AND engine_id = ?",
      )
      .get(id, this.#engine.id)
    if (!row) return undefined
    const session = storedSession(String(row.data))
    const inheritedContext = includeContext
      ? this.#inheritedContext(id)
      : undefined
    return inheritedContext ? { ...session, inheritedContext } : session
  }

  #require(id: string): ExternalAppSession {
    this.#checkOpen()
    const session = this.#session(id)
    if (session === undefined)
      throw new Error(`External app session ${id} was not found.`)
    return session
  }

  async #run<T>(operation: () => Promise<T>, id?: string): Promise<T> {
    this.#checkAccepting(id)
    const task = operation()
    const pending = id
      ? (this.#operationsBySession.get(id) ?? new Set<Promise<unknown>>())
      : undefined
    if (pending && id) {
      pending.add(task)
      this.#operationsBySession.set(id, pending)
    }
    this.#operations.add(task)
    try {
      return await task
    } finally {
      this.#operations.delete(task)
      pending?.delete(task)
      if (id && !pending?.size) this.#operationsBySession.delete(id)
    }
  }

  #checkAccepting(id?: string): void {
    if (id && this.#deleting.size > 0) {
      const parentId = this.#session(id)?.parentSessionId
      if (this.#deleting.has(id) || (parentId && this.#deleting.has(parentId)))
        throw new EngineSessionStateError("External session is being deleted.")
    }
    if (this.#closing || this.#closed)
      throw new Error("External session service is closed.")
  }

  #checkOpen(): void {
    if (this.#closed) throw new Error("External session service is closed.")
  }
}

function storedSession(data: string): ExternalAppSession {
  const {
    engineTitle,
    observingBackground: _observingBackground,
    ...session
  } = JSON.parse(data) as ExternalAppSession & {
    observingBackground?: true
    engineTitle?: string
  }
  // A locally assigned title takes precedence over the engine's suggested title.
  return session.title === undefined && engineTitle !== undefined
    ? { ...session, title: engineTitle }
    : session
}

export function createExternalSessionService(
  options: ConstructorParameters<typeof ExternalSessionService>[0],
): ExternalSessionService {
  return new ExternalSessionService(options)
}

export function listStoredExternalEngineIds(
  database: DatabaseSync,
): readonly string[] {
  return database
    .prepare(
      "SELECT DISTINCT engine_id FROM external_sessions ORDER BY engine_id",
    )
    .all()
    .map((row) => String(row.engine_id))
}
