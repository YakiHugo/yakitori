import type { DatabaseSync } from "node:sqlite"
import { PersistContext } from "../core/thread-store.ts"
import { createSessionId } from "../kernel/ids.ts"
import type {
  ApprovalPolicy,
  JsonValue,
  ModelSelection,
} from "../kernel/index.ts"
import { fingerprintOperation } from "../kernel/operation.ts"
import {
  type AcpConfigControl,
  type ApprovalIntent,
  applyAcpConfig,
  approvalIntentForModeOption,
  approvalIntentRank,
  isAcpEffortControl,
  isAcpModelControl,
  resolveApprovalIntentFromControls,
} from "../protocol/acp-config.ts"
import type { EngineDescriptor } from "../protocol/engine.ts"
import type { WorkbenchSession } from "../protocol/workbench.ts"
import {
  type CreateThreadRequest,
  createThreadCollaboration,
  type ListThreadsInput,
  type ThreadCollaboration,
  ThreadCollaborationError,
  validateThreadMessage,
} from "../runtime/thread-collaboration.ts"
import { ConfigurationError } from "./config-errors.ts"
import { type EngineRegistry, EngineRegistryError } from "./engine-registry.ts"
import { AcpRpcError } from "./engines/acp/stdio.ts"
import { EngineSessionStateError } from "./engines/engine.ts"
import {
  readProjectApprovalIntent,
  resolveApprovalProjectId,
} from "./external-session-schema.ts"
import {
  externalRequestResult,
  readExternalThread,
  sendExternalMessage,
} from "./external-thread-messages.ts"
import { type createModelRouter, ModelRouteError } from "./model-router.ts"
import { createMateTasks, type TaskNotice } from "./mate-tasks.ts"
import type { ServerHandlers } from "./session-handler-contract.ts"
import { isUserSession } from "./session-navigation.ts"
import type { ThreadDefaultsConfiguration } from "./user-config.ts"

type ModelRouter = ReturnType<typeof createModelRouter>

// Native delegates are independent roots. Their reservation predates even
// the first turn processor, when target_id may not have been filled yet.
export function isDelegatedSession(
  database: DatabaseSync,
  sessionId: string,
): boolean {
  return (
    database
      .prepare("SELECT 1 FROM thread_creation_requests WHERE reserved_id=?")
      .get(sessionId) !== undefined
  )
}

function configuredDefaultEffort(
  defaults: ThreadDefaultsConfiguration | undefined,
  engineId: string,
  modelId: string,
): string | undefined {
  const engine =
    defaults && Object.hasOwn(defaults, engineId)
      ? defaults[engineId]
      : undefined
  return engine && Object.hasOwn(engine, modelId)
    ? engine[modelId]?.reasoningEffort
    : undefined
}

function describeEngine(
  engine: EngineDescriptor,
  router: ModelRouter,
  defaults?: ThreadDefaultsConfiguration,
) {
  const { id, label, available, catalog } = engine
  if (engine.kind === "native")
    return {
      id,
      label,
      available,
      models: router
        .nativeModels()
        .map(({ id: modelId, efforts, defaultEffort }) => ({
          id: modelId,
          efforts,
          defaultEffort:
            configuredDefaultEffort(defaults, id, modelId) ?? defaultEffort,
        })),
    }
  const model = catalog?.controls.find(isAcpModelControl)
  return {
    id,
    label,
    available,
    requiresSignIn: engine.requiresSignIn === true,
    catalog: catalog?.status ?? "not_loaded",
    models:
      catalog && model
        ? model.options.map(({ value, label }) => {
            const observed = Object.hasOwn(catalog.modelOptions, value)
            const effortControl = observed
              ? catalog.modelOptions[value]?.find(isAcpEffortControl)
              : undefined
            return {
              id: value,
              label,
              efforts: observed
                ? (effortControl?.options.map((option) => option.value) ?? [])
                : null,
              defaultEffort:
                configuredDefaultEffort(defaults, id, value) ??
                effortControl?.value ??
                null,
            }
          })
        : [],
  }
}

async function listThreads(
  handlers: ServerHandlers,
  request: ListThreadsInput,
) {
  const archived = request.archived ?? false
  const summary = (session: WorkbenchSession) => ({
    threadId: session.id,
    engine: "engineId" in session ? session.engineId : "yakitori",
    archived,
    active: session.active === true,
    updatedAt: session.updatedAt,
    ...(session.title && { title: session.title }),
    ...(session.workingDirectory && {
      workingDirectory: session.workingDirectory,
    }),
  })
  const input = { ...request, limit: request.limit ?? 20, archived }
  const result = request.searchTerm
    ? await handlers.searchWorkbench(input)
    : await handlers.listWorkbench(input)
  if (!result.ok)
    throw new ThreadCollaborationError("invalid_input", result.error.message)
  const page = result.value
  return {
    threads:
      "sessions" in page
        ? page.sessions.map(summary)
        : page.data.map(({ session, ...match }) => ({
            ...summary(session),
            ...match,
          })),
    truncated: page.nextCursor !== undefined,
    ...(page.nextCursor && { nextCursor: page.nextCursor }),
    ...("unavailableSessionCount" in page && {
      unavailableThreadCount: page.unavailableSessionCount,
    }),
  }
}

async function engineOperation<T>(run: () => Promise<T>) {
  try {
    return await run()
  } catch (error) {
    if (
      error instanceof EngineRegistryError ||
      error instanceof EngineSessionStateError ||
      error instanceof ModelRouteError
    )
      throw new ThreadCollaborationError("engine_unavailable", error.message)
    if (error instanceof ConfigurationError)
      throw new ThreadCollaborationError("invalid_configuration", error.message)
    if (error instanceof AcpRpcError)
      throw new ThreadCollaborationError(
        "engine_rejected",
        `External engine rejected the operation (${error.code}).`,
      )
    throw error
  }
}

export function createSessionCollaboration(
  input: Parameters<typeof createThreadCollaboration>[0] & {
    engines: EngineRegistry
    database: DatabaseSync
    router: ModelRouter
    getHandlers(): ServerHandlers
    notifyCreated(id: string): void
    notifyTask(notice: TaskNotice): void
    onMateChange(): void
    onTaskError(error: unknown): void
    readThreadDefaults?(
      workspace: Readonly<{ cwd?: string; projectId?: string }>,
    ): Promise<ThreadDefaultsConfiguration | undefined>
    approvalPolicy?: ApprovalPolicy
    collaborationScope?(
      id: string,
      turnId?: string,
    ):
      | Readonly<{
          targets: readonly Readonly<{
            engineId: string
            model?: string
            reasoningEffort?: string
          }>[]
          remember(id: string): void
          owns(id: string): boolean
        }>
      | undefined
  },
): ThreadCollaboration & {
  recover(): void
  close(): Promise<void>
  mateTasks: Pick<ReturnType<typeof createMateTasks>, "runningCounts" | "page">
} {
  const { engines, database, router, store } = input
  const native = createThreadCollaboration({
    ...input,
    external: {
      hasSession: (id) => engines.hasSession(id),
      isSideSession: (id) => engines.read(id).session.placement === "side",
      send: (source, request) => sendExternalMessage(engines, source, request),
      subscribe: (id, changed) => engines.subscribe(id, changed),
      result: (source, request) =>
        externalRequestResult(engines.read(request.threadId), source, request),
    },
  })
  // The recipient owns admission and completion. This index only maps a
  // source-scoped creation key to one recipient, even across engine changes.
  database.exec(`CREATE TABLE IF NOT EXISTS thread_creation_requests (
    key TEXT PRIMARY KEY, fingerprint TEXT NOT NULL,
    reserved_id TEXT NOT NULL, target_id TEXT
  ) STRICT;
  CREATE INDEX IF NOT EXISTS thread_creation_reserved
    ON thread_creation_requests(reserved_id)`)
  const pending = new Map<string, Promise<JsonValue>>()
  const tasks = createMateTasks({
    ...input,
    collaboration: native,
    notify: input.notifyTask,
    changed: input.onMateChange,
    onError: input.onTaskError,
  })

  async function readSourceWorkspace(source: string) {
    if (engines.hasSession(source)) {
      const { session } = engines.read(source)
      return { cwd: session.cwd, projectId: session.projectId }
    }
    const thread = await store.readThread(source)
    return {
      cwd: thread?.metadata.workingDirectory,
      projectId: thread?.metadata.projectId,
    }
  }

  function sourceApprovalIntent(
    source: string,
    cwd: string | undefined,
    projectId: string | undefined,
  ): ApprovalIntent | undefined {
    const resolvedProjectId = resolveApprovalProjectId(database, cwd, projectId)
    const cached = resolvedProjectId
      ? readProjectApprovalIntent(database, resolvedProjectId)
      : undefined
    if (engines.hasSession(source)) {
      const snapshot = engines.read(source)
      if (snapshot.session.selectedPermissionMode !== undefined) {
        const selected = approvalIntentForModeOption(
          snapshot.session.selectedPermissionMode,
        )
        if (selected !== undefined) return selected
      }
      let controls: readonly AcpConfigControl[] = []
      for (const { event } of snapshot.events) {
        if (event.type === "session.update")
          controls = applyAcpConfig(controls, event.update)
      }
      return resolveApprovalIntentFromControls(controls) ?? cached
    }
    if (!cached) return undefined
    const ceiling: ApprovalIntent =
      input.approvalPolicy === "auto_file_tools"
        ? "auto-accept-edits"
        : "full-access"
    return approvalIntentRank(cached) <= approvalIntentRank(ceiling)
      ? cached
      : ceiling
  }

  async function sourceWorkspace(source: string, turnId?: string) {
    if (engines.hasSession(source)) {
      const { session, requests } = engines.read(source)
      if (
        session.placement !== "side" &&
        !requests.some(
          (r) =>
            r.turnId === turnId && r.requestId.startsWith("thread-message:"),
        )
      )
        return {
          cwd: session.cwd,
          projectId: session.projectId,
          approvalIntent: sourceApprovalIntent(
            source,
            session.cwd,
            session.projectId,
          ),
        }
    } else {
      const thread = await store.readThread(source)
      if (
        thread &&
        isUserSession(thread.metadata) &&
        thread.metadata.placement !== "side" &&
        !thread.rollout.some(
          ({ item }) =>
            item.type === "thread_message_admitted" &&
            item.targetTurnId === turnId,
        )
      )
        return {
          cwd: thread.metadata.workingDirectory,
          projectId: thread.metadata.projectId,
          owner:
            thread.metadata.mateId && thread.metadata.mateRevisionId
              ? {
                  mateId: thread.metadata.mateId,
                  mateRevisionId: thread.metadata.mateRevisionId,
                }
              : undefined,
          approvalIntent: sourceApprovalIntent(
            source,
            thread.metadata.workingDirectory,
            thread.metadata.projectId,
          ),
        }
    }
    throw new ThreadCollaborationError(
      "invalid_source",
      "Creation requires a main session and cannot recurse from an agent-delivered turn.",
    )
  }

  return {
    recover: tasks.recover,
    mateTasks: tasks,
    close: tasks.close,
    bind(source, turnId, mode) {
      const local = native.bind(source, turnId, mode)
      const foreground = mode === "super_agent" && turnId !== undefined
      // Keep only contiguous read offsets for the current foreground turn.
      // A terminal receipt alone is insufficient evidence for acceptance.
      const reads = new Map<string, number | "complete">()
      const readKey = (thread: string, turn: string, item: string) =>
        JSON.stringify([thread, turn, item])
      const scope = () => input.collaborationScope?.(source, turnId)
      const forbidden = () =>
        new ThreadCollaborationError(
          "invalid_source",
          "This operation is outside the conversation's delegation settings.",
        )
      function canAccess(id: string) {
        const access = scope()
        return !access || (access.targets.length > 0 && access.owns(id))
      }
      function requireRecipient(id: string) {
        if (!canAccess(id)) throw forbidden()
      }
      async function create(
        request: CreateThreadRequest,
        key: string,
        signal?: AbortSignal,
      ) {
        const { engine, model, title, requestId, message } = request
        const access = scope()
        const target = access?.targets.find(
          (t) => t.engineId === engine && (!t.model || t.model === model),
        )
        if (
          access &&
          (!target ||
            (target.reasoningEffort &&
              request.reasoningEffort &&
              request.reasoningEffort !== target.reasoningEffort))
        )
          throw forbidden()
        const { cwd, projectId, approvalIntent, owner } = await sourceWorkspace(
          source,
          turnId,
        )
        if (!cwd)
          throw new ThreadCollaborationError(
            "invalid_source",
            "Missing working directory.",
          )
        const defaults = await input.readThreadDefaults?.({
          cwd,
          ...(projectId ? { projectId } : {}),
        })
        const reasoningEffort =
          target?.reasoningEffort ??
          request.reasoningEffort ??
          configuredDefaultEffort(defaults, engine, model)
        const params = {
          ...(projectId && { projectId }),
          ...(title && { title }),
        }
        let modelSelection: ModelSelection | undefined
        if (engine === "yakitori") {
          const choice = router.nativeModels().find((row) => row.id === model)
          if (
            !choice ||
            (reasoningEffort && !choice.efforts.includes(reasoningEffort))
          )
            throw new ThreadCollaborationError(
              "unsupported_selection",
              "Unknown model or effort. Check list_models.",
            )
          modelSelection = {
            ...choice.selection,
            ...(reasoningEffort && { effort: reasoningEffort }),
          }
          router.route(modelSelection)
        }
        signal?.throwIfAborted()
        const row = database
          .prepare(
            "SELECT reserved_id, target_id FROM thread_creation_requests WHERE key=?",
          )
          .get(key)
        if (!row) throw new Error("Missing session creation reservation.")
        let threadId = row.target_id
        if (typeof threadId !== "string") {
          if (modelSelection) {
            threadId = String(row.reserved_id)
            if (!(await store.readThread(threadId))) {
              const result = await input
                .getHandlers()
                .createSession(
                  { ...params, workingDirectory: cwd },
                  threadId,
                  owner,
                )
              if (!result.ok)
                throw new ThreadCollaborationError(
                  "creation_failed",
                  result.error.message,
                )
            }
            await store.persistThread(threadId, PersistContext.TurnStart)
            await store.flushThread(threadId)
          } else {
            const target = await engines.create(
              {
                ...params,
                engineId: engine,
                cwd,
                requestId: `thread:${key}`,
              },
              { model, ...(reasoningEffort && { reasoningEffort }) },
              approvalIntent,
            )
            threadId = target.session.id
          }
          database
            .prepare(
              "UPDATE thread_creation_requests SET target_id=? WHERE key=?",
            )
            .run(threadId, key)
          input.notifyCreated(threadId)
        }
        signal?.throwIfAborted()
        if (access) {
          if (
            !scope()?.targets.some(
              (t) => t.engineId === engine && (!t.model || t.model === model),
            )
          )
            throw forbidden()
          access.remember(threadId)
        }
        const task = foreground
          ? tasks.reserve(
              source,
              turnId,
              threadId,
              requestId,
              title ?? requestId,
            )
          : undefined
        try {
          const receipt = await local.send({
            threadId,
            message,
            requestId,
            ...(task && { guard: {} }),
            ...(modelSelection && { modelSelection }),
          })
          return {
            ...receipt,
            ...(task && { taskId: `T${task.id}` }),
            engine,
            model,
            ...(reasoningEffort && { reasoningEffort }),
          }
        } finally {
          // A lost acknowledgement can still have a durable receipt.
          if (task) tasks.track(task)
        }
      }
      return {
        ...(foreground && {
          task: (command) =>
            engineOperation(() =>
              tasks.control(
                source,
                command,
                canAccess,
                (thread, turn, item) =>
                  reads.get(readKey(thread, turn, item)) === "complete",
              ),
            ),
        }),
        models: (id) =>
          engineOperation(async () => {
            const access = scope()
            const entries = engines
              .engines()
              .filter((e) => (id ? id === e.id : !e.preferredEngineId))
              .filter(
                (e) =>
                  !access || access.targets.some((t) => t.engineId === e.id),
              )
            if (!entries.length)
              throw new ThreadCollaborationError(
                "unknown_engine",
                "Unknown engine. Call list_models without an engine first.",
              )
            if (!id || id === "yakitori") await router.refresh()
            const workspace = await readSourceWorkspace(source)
            const defaults = await input.readThreadDefaults?.({
              ...(workspace.cwd ? { cwd: workspace.cwd } : {}),
              ...(workspace.projectId
                ? { projectId: workspace.projectId }
                : {}),
            })
            return {
              engines: await Promise.all(
                entries.map(async (engine) => {
                  const description = describeEngine(
                    id &&
                      engine.available &&
                      engine.kind !== "native" &&
                      !engine.requiresSignIn
                      ? await engines.refreshCatalog(id, false, {
                          inspectEfforts: true,
                        })
                      : engine,
                    router,
                    defaults,
                  )
                  if (!access) return description
                  return {
                    ...description,
                    models: description.models.filter((model) =>
                      access.targets.some(
                        (t) =>
                          t.engineId === engine.id &&
                          (!t.model || t.model === model.id),
                      ),
                    ),
                  }
                }),
              ),
            }
          }),
        async create(request, signal) {
          validateThreadMessage(request)
          const key = fingerprintOperation([source, request.requestId])
          const fingerprint = fingerprintOperation(request)
          database
            .prepare(`INSERT INTO thread_creation_requests(key, fingerprint, reserved_id)
            VALUES(?,?,?) ON CONFLICT(key) DO NOTHING`)
            .run(key, fingerprint, createSessionId())
          if (
            database
              .prepare(
                "SELECT fingerprint FROM thread_creation_requests WHERE key=?",
              )
              .get(key)?.fingerprint !== fingerprint
          )
            throw new ThreadCollaborationError(
              "request_conflict",
              "Use a new request_id for a different creation request.",
            )
          const active = pending.get(key)
          if (active) return active
          const result = engineOperation(() =>
            create(request, key, signal),
          ).finally(() => pending.delete(key))
          pending.set(key, result)
          return result
        },
        async list(request = {}) {
          // Only explicit user navigation can enumerate the workbench.
          if (scope()) throw forbidden()
          return listThreads(input.getHandlers(), request)
        },
        async read(request) {
          requireRecipient(request.threadId)
          const page = engines.hasSession(request.threadId)
            ? readExternalThread(engines.read(request.threadId), request)
            : await local.read(request)
          if (foreground && "items" in page && page.items) {
            for (const item of page.items) {
              if (item.role !== "assistant") continue
              const key = readKey(request.threadId, item.turnId, item.itemId)
              if ((reads.get(key) ?? 0) === item.offset)
                reads.set(
                  key,
                  item.complete ? "complete" : item.offset + item.text.length,
                )
            }
          }
          return page
        },
        send: (request) =>
          engineOperation(async () => {
            requireRecipient(request.threadId)
            const guard = foreground
              ? await tasks.guard(source, request.threadId)
              : undefined
            requireRecipient(request.threadId)
            return local.send({ ...request, ...(guard && { guard }) })
          }),
        async wait(requests, timeout, signal) {
          for (const request of requests) requireRecipient(request.threadId)
          return local.wait(requests, timeout, signal)
        },
      }
    },
  }
}
