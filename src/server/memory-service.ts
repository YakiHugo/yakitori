import { randomUUID } from "node:crypto"
import { basename, join, resolve } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import {
  isDefaultEphemeralMemoryPath,
  MemoryStoreConflictError,
  MemoryStoreNotFoundError,
  MemoryStoreValidationError,
  resolveProjectMemoryKey,
  sha256Hex,
} from "../core/memory-files.ts"
import {
  type MemoryOutboxFlushResult,
  SqliteMemoryStore,
} from "../core/sqlite-memory-store.ts"
import {
  MEMORY_CONTEXT_MAX_BYTES,
  type MemoryDirectoryInfo,
  type MemoryEntry,
  type MemoryScope,
} from "../protocol/memory.ts"
import type {
  MemoryArchiveParams,
  CodexMemoryExport,
  MemoryCreateParams,
  MemoryEntryMutationResponse,
  MemoryForgetParams,
  MemoryForgetResponse,
  MemoryImportCommit,
  MemoryImportParams,
  MemoryImportPreview,
  MemoryListParams,
  MemoryListResponse,
  MemorySessionModeGetParams,
  MemorySessionModeResponse,
  MemorySessionModeSetParams,
  MemorySyncParams,
  MemorySyncResponse,
  MemoryUpdateParams,
} from "../protocol/rpc-memory.ts"
import { memoryChangedMethod } from "../protocol/rpc-wire.ts"
import {
  isMemoryVerificationRequired,
  type MemoryCapabilities,
  type MemoryContextSnapshot,
  MemoryRuntimeError,
  type MemoryRuntimePort,
  type MemorySearchHit,
} from "../runtime/extensions/memory.ts"
import {
  resolveContainingProjectId,
  resolveProjectConfigRoot,
} from "./session-workspace.ts"
import { importBlocker, parseMemoryImport } from "./memory-transfer.ts"
import {listCodexMemoryFiles,publishCodexMemoryNote} from "./codex-memory-files.ts"
import {codexMemoryNote,sensitiveMemory} from "../shared/memory-transfer.ts"
import type { ProjectStore } from "./sqlite-project-store.ts"
import type { UserConfigStore } from "./user-config.ts"

const MS_PER_DAY = 86_400_000
const GENERATION_PATTERN = /^r(\d+):([0-9a-f]{64})$/

export type MemoryServiceOptions = Readonly<{
  database: DatabaseSync
  rootDir: string
  projectStore: ProjectStore
  userConfig: UserConfigStore
  getActiveMateId: () => string
  broadcastNotification?: (method: string, params: unknown) => void
  isEphemeralPath?: (canonicalPath: string) => boolean
  now?: () => number
}>

export type CreateMemoryRuntimePortInput = Readonly<{
  threadId: string
  parentThreadId?: string
  mateId: string
  workingDirectory?: string
  projectId?: string
  isSideChat: boolean
  isSubagent: boolean
  isRestrictedChannel: boolean
}>

type ResolvedWorkspaceMemory = Readonly<{
  projectKey?: string
  projectName?: string
  ephemeralWorkspace: boolean
}>

export class MemoryService {
  readonly #database: DatabaseSync
  readonly #store: SqliteMemoryStore
  readonly #rootDir: string
  readonly #projectStore: ProjectStore
  readonly #userConfig: UserConfigStore
  readonly #getActiveMateId: () => string
  readonly #broadcastNotification:
    | ((method: string, params: unknown) => void)
    | undefined
  readonly #isEphemeralPath: (canonicalPath: string) => boolean
  readonly #now: () => number

  constructor(options: MemoryServiceOptions) {
    this.#database = options.database
    this.#now = options.now ?? (() => Date.now())
    this.#store = new SqliteMemoryStore(options.database, { now: this.#now })
    this.#rootDir = options.rootDir
    this.#projectStore = options.projectStore
    this.#userConfig = options.userConfig
    this.#getActiveMateId = options.getActiveMateId
    this.#broadcastNotification = options.broadcastNotification
    this.#isEphemeralPath =
      options.isEphemeralPath ?? isDefaultEphemeralMemoryPath
  }

  get activeMateId(): string {
    return this.#getActiveMateId()
  }

  memoryRootFor(mateId = this.#getActiveMateId()): string {
    if (
      mateId.trim() === "" ||
      mateId === "." ||
      mateId === ".." ||
      mateId.includes("/") ||
      mateId.includes("\\") ||
      mateId.includes("\0")
    ) {
      throw new MemoryStoreValidationError(`Invalid mateId '${mateId}'.`)
    }
    return join(this.#rootDir, "mates", mateId, "memory")
  }

  recoverPendingOutbox(
    mateId = this.#getActiveMateId(),
  ): MemoryOutboxFlushResult {
    return this.#store.recoverPendingOutbox(mateId, this.memoryRootFor(mateId))
  }

  async isEnabled(): Promise<boolean> {
    return (await this.#userConfig.readConfiguration()).memory?.enabled !== false
  }

  async list(params: MemoryListParams = {}): Promise<MemoryListResponse> {
    const mateId = this.#getActiveMateId()
    const memoryRoot = this.memoryRootFor(mateId)
    const [enabled, workspace] = await Promise.all([
      this.isEnabled(),
      this.#resolveWorkspace(params.cwd, params.projectId),
    ])
    const trimmedQuery = params.query?.trim()
    const entries =
      trimmedQuery !== undefined && trimmedQuery.length > 0
        ? this.#store.searchEntries({
            mateId,
            ...(params.scope === undefined ? {} : { scope: params.scope }),
            ...(workspace.projectKey === undefined
              ? {}
              : { projectKey: workspace.projectKey }),
            ...(params.status === undefined ? {} : { status: params.status }),
            query: trimmedQuery,
            ...(params.limit === undefined ? {} : { limit: params.limit }),
          })
        : this.#store.listEntries({
            mateId,
            ...(params.scope === undefined ? {} : { scope: params.scope }),
            ...(workspace.projectKey === undefined
              ? {}
              : { projectKey: workspace.projectKey }),
            ...(params.status === undefined ? {} : { status: params.status }),
            ...(params.limit === undefined ? {} : { limit: params.limit }),
          })
    const stats = this.#store.getStats(mateId, workspace.projectKey)
    const directory = buildDirectoryInfo(memoryRoot, workspace)
    const tombstones =
      params.includeTombstones === true
        ? this.#store.listTombstones(mateId, params.limit)
        : undefined
    return {
      enabled,
      entries,
      stats,
      directory,
      ...(tombstones === undefined ? {} : { tombstones }),
    }
  }

  async exportToCodex(params: CodexMemoryExport) {
    const {layout,root,scope,selected} = params
    const directories = await listCodexMemoryFiles()
    if (!directories.some(dir => dir.layout === layout && dir.root === root))
      throw new MemoryStoreConflictError("Codex directory changed. Preview again.")
    const result = await this.list({...params, scope,status:"active"})
    const entries = new Map(result.entries.map(entry => [entry.id,entry]))
    const chosen = selected.map(({id,revision}) => {
      const entry = entries.get(id)
      if (!entry || entry.revision !== revision || entry.mateId !== this.activeMateId ||
          sensitiveMemory(`${entry.title}\n${entry.body}`))
        throw new MemoryStoreConflictError("Memory changed or contains private details. Preview again.")
      entries.delete(id)
      return entry
    })
    const note = codexMemoryNote(chosen)
    const timestamp = new Date(this.#now()).toISOString().slice(0,19).replaceAll(":","-")
    const filename = `${timestamp}-yakitori-${randomUUID()}.md`
    return { path: await publishCodexMemoryNote(layout, filename,
      `${note}\n<!-- yakitori-export ${sha256Hex(note)} -->\n`) }
  }

  async #reviewImport(params: MemoryImportParams) {
    const mateId = this.activeMateId
    const workspace = await this.#resolveWorkspace(params.cwd, params.projectId)
    if (params.scope === "project" && !workspace.projectKey)
      throw new MemoryStoreValidationError("Open a persistent project to import project memory.")
    const target = { mateId, scope: params.scope,
      ...(params.scope === "project" && workspace.projectKey ? {projectKey: workspace.projectKey} : {}) }
    const candidates = await parseMemoryImport(params)
    if (!candidates.length) throw new MemoryStoreValidationError("No memories found.")
    const states = this.#store.reviewImports(target, candidates)
    const items = candidates.map((candidate, index): MemoryImportPreview => {
      const state = importBlocker(candidate, target.projectKey) ?? states[index] ?? "duplicate"
      const key = sha256Hex(JSON.stringify([target, params.platform, candidate, index]))
      const {title, body, kind, pinned} = candidate
      return { key, state, kind, pinned,
        ...(state === "sensitive" ? {title: "", body: ""} : {title, body}) }
    })
    return { target, items, candidates }
  }

  async previewImport(params: MemoryImportParams) {
    const { items } = await this.#reviewImport(params)
    return { items }
  }

  async commitImport(params: MemoryImportCommit) {
    // Bind confirmation to the parsed content, Mate and resolved project, even
    // if another client changed the active workspace after preview.
    const { target, items, candidates } = await this.#reviewImport(params)
    const selection = new Set(params.selected)
    const chosen = candidates.filter((_, i) => {
      const item = items[i]
      return item?.state === "ready" && selection.has(item.key)
    })
    if (chosen.length !== params.selected.length || this.activeMateId !== target.mateId)
      throw new MemoryStoreConflictError("Memory changed. Preview the import again.")
    const revisionId = this.#store.importEntries(target, params.platform, chosen, this.memoryRootFor(target.mateId))
    this.#notifyChanged({ ...target, action: "import" })
    return { revisionId, count: chosen.length }
  }

  undoImport(revisionId: string) {
    const mateId = this.activeMateId
    const count = this.#store.undoImport(mateId, revisionId, this.memoryRootFor(mateId))
    this.#notifyChanged({ mateId, action: "undoImport" })
    return { count }
  }

  async create(
    params: MemoryCreateParams,
  ): Promise<MemoryEntryMutationResponse> {
    const mateId = this.#getActiveMateId()
    const memoryRoot = this.memoryRootFor(mateId)
    const workspace = await this.#resolveWorkspace(params.cwd, params.projectId)
    if (params.scope === "project") {
      if (workspace.ephemeralWorkspace) {
        throw new MemoryStoreValidationError(
          "Project memory is unavailable in ephemeral workspaces.",
        )
      }
      if (workspace.projectKey === undefined) {
        throw new MemoryStoreValidationError(
          "Project memory requires a workspace directory or project.",
        )
      }
    }
    const entry = this.#store.createEntry({
      mateId,
      scope: params.scope,
      ...(params.scope === "project" && workspace.projectKey !== undefined
        ? { projectKey: workspace.projectKey }
        : {}),
      kind: params.kind,
      title: params.title,
      body: params.body,
      origin: "user",
      status: "active",
      ...(params.pinned === undefined ? {} : { pinned: params.pinned }),
      memoryRoot,
    })
    const stats = this.#store.getStats(mateId, workspace.projectKey)
    this.#notifyChanged({
      mateId,
      action: "create",
      entryId: entry.id,
      scope: entry.scope,
      ...(entry.projectKey === undefined
        ? {}
        : { projectKey: entry.projectKey }),
    })
    return { entry, stats }
  }

  async update(
    params: MemoryUpdateParams,
  ): Promise<MemoryEntryMutationResponse> {
    const mateId = this.#getActiveMateId()
    const memoryRoot = this.memoryRootFor(mateId)
    const workspace = await this.#resolveWorkspace(params.cwd, params.projectId)
    const entry = this.#store.updateEntry({
      mateId,
      id: params.id,
      ...(params.expectedRevision === undefined
        ? {}
        : { expectedRevision: params.expectedRevision }),
      ...(params.title === undefined ? {} : { title: params.title }),
      ...(params.body === undefined ? {} : { body: params.body }),
      ...(params.kind === undefined ? {} : { kind: params.kind }),
      ...(params.pinned === undefined ? {} : { pinned: params.pinned }),
      ...(params.status === undefined ? {} : { status: params.status }),
      memoryRoot,
    })
    const stats = this.#store.getStats(
      mateId,
      workspace.projectKey ?? entry.projectKey,
    )
    this.#notifyChanged({
      mateId,
      action: "update",
      entryId: entry.id,
      scope: entry.scope,
      ...(entry.projectKey === undefined
        ? {}
        : { projectKey: entry.projectKey }),
    })
    return { entry, stats }
  }

  async archive(
    params: MemoryArchiveParams,
  ): Promise<MemoryEntryMutationResponse> {
    const mateId = this.#getActiveMateId()
    const memoryRoot = this.memoryRootFor(mateId)
    const workspace = await this.#resolveWorkspace(params.cwd, params.projectId)
    const entry = this.#store.archiveEntry({
      mateId,
      id: params.id,
      ...(params.expectedRevision === undefined
        ? {}
        : { expectedRevision: params.expectedRevision }),
      memoryRoot,
    })
    const stats = this.#store.getStats(
      mateId,
      workspace.projectKey ?? entry.projectKey,
    )
    this.#notifyChanged({
      mateId,
      action: "archive",
      entryId: entry.id,
      scope: entry.scope,
      ...(entry.projectKey === undefined
        ? {}
        : { projectKey: entry.projectKey }),
    })
    return { entry, stats }
  }

  async restore(
    params: MemoryArchiveParams,
  ): Promise<MemoryEntryMutationResponse> {
    const mateId = this.#getActiveMateId()
    const memoryRoot = this.memoryRootFor(mateId)
    const workspace = await this.#resolveWorkspace(params.cwd, params.projectId)
    const entry = this.#store.restoreEntry({
      mateId,
      id: params.id,
      ...(params.expectedRevision === undefined
        ? {}
        : { expectedRevision: params.expectedRevision }),
      memoryRoot,
    })
    const stats = this.#store.getStats(
      mateId,
      workspace.projectKey ?? entry.projectKey,
    )
    this.#notifyChanged({
      mateId,
      action: "restore",
      entryId: entry.id,
      scope: entry.scope,
      ...(entry.projectKey === undefined
        ? {}
        : { projectKey: entry.projectKey }),
    })
    return { entry, stats }
  }

  async forget(params: MemoryForgetParams): Promise<MemoryForgetResponse> {
    const mateId = this.#getActiveMateId()
    const memoryRoot = this.memoryRootFor(mateId)
    const workspace = await this.#resolveWorkspace(params.cwd, params.projectId)
    const tombstone = this.#store.forgetEntry({
      mateId,
      id: params.id,
      ...(params.expectedRevision === undefined
        ? {}
        : { expectedRevision: params.expectedRevision }),
      ...(params.reason === undefined ? {} : { reason: params.reason }),
      memoryRoot,
    })
    const stats = this.#store.getStats(mateId, workspace.projectKey)
    this.#notifyChanged({
      mateId,
      action: "forget",
      entryId: tombstone.entryId,
    })
    return {
      forgotten: true,
      entryId: tombstone.entryId,
      stats,
    }
  }

  async sync(params: MemorySyncParams = {}): Promise<MemorySyncResponse> {
    const mateId = this.#getActiveMateId()
    const memoryRoot = this.memoryRootFor(mateId)
    const workspace = await this.#resolveWorkspace(params.cwd, params.projectId)
    const result = this.#store.syncFromDisk(
      mateId,
      memoryRoot,
      workspace.projectKey,
    )
    const stats = this.#store.getStats(mateId, workspace.projectKey)
    if (result.synced > 0) {
      this.#notifyChanged({
        mateId,
        action: "sync",
        synced: result.synced,
      })
    }
    return {
      synced: result.synced,
      userModifiedDetected: result.userModifiedDetected,
      stats,
    }
  }

  getSessionMode(
    params: MemorySessionModeGetParams,
  ): MemorySessionModeResponse {
    const mode = this.#store.getThreadMemoryMode(params.threadId)
    return { threadId: params.threadId, mode }
  }

  setSessionMode(
    params: MemorySessionModeSetParams,
  ): MemorySessionModeResponse {
    const mode = this.#store.setThreadMemoryMode(params.threadId, params.mode)
    this.#notifyChanged({
      action: "sessionMode",
      threadId: params.threadId,
      mode,
    })
    return { threadId: params.threadId, mode }
  }

  onThreadDiscarded(threadId: string): void {
    this.#store.deleteThreadMemoryMode(threadId)
  }

  onThreadDeleted(threadId: string): void {
    this.#store.deleteThreadMemoryMode(threadId)
  }

  async createRuntimePort(
    input: CreateMemoryRuntimePortInput,
  ): Promise<MemoryRuntimePort> {
    const mateId = input.mateId
    const memoryRoot = this.memoryRootFor(mateId)
    const workspace = await this.#resolveWorkspace(
      input.workingDirectory,
      input.projectId,
    )
    const projectKey = workspace.projectKey

    const getCapabilities = async (): Promise<MemoryCapabilities> => {
      if (!(await this.isEnabled())) {
        return { canRead: false, canWrite: false }
      }
      const ownMode = this.#store.getThreadMemoryMode(input.threadId)
      if (ownMode === "disabled" || ownMode === "excluded") {
        return { canRead: false, canWrite: false }
      }
      if (input.parentThreadId !== undefined) {
        const parentMode = this.#store.getThreadMemoryMode(input.parentThreadId)
        if (parentMode === "disabled" || parentMode === "excluded") {
          return { canRead: false, canWrite: false }
        }
      }
      if (input.isSideChat || input.isSubagent || input.isRestrictedChannel) {
        return { canRead: true, canWrite: false }
      }
      return { canRead: true, canWrite: true }
    }

    const resolveInScopeEntry = (idOrPath: string): MemoryEntry | undefined => {
      const byId = this.#store.getEntry(mateId, idOrPath)
      if (byId !== undefined) {
        if (byId.scope === "global") return byId
        if (projectKey !== undefined && byId.projectKey === projectKey) {
          return byId
        }
        return undefined
      }
      const entries = this.#store.listEntries({
        mateId,
        scope: "all",
        ...(projectKey === undefined ? {} : { projectKey }),
      })
      return entries.find((entry) => entry.relativePath === idOrPath)
    }

    return {
      mateId,
      ...(projectKey === undefined ? {} : { projectKey }),
      getCapabilities,
      getPolicyRevision: async () => {
        const enabled = await this.isEnabled()
        const ownMode = this.#store.getThreadMemoryMode(input.threadId)
        const parentMode =
          input.parentThreadId === undefined
            ? ""
            : this.#store.getThreadMemoryMode(input.parentThreadId)
        const storeRevision = this.#store.getPolicyRevision(mateId, projectKey)
        return sha256Hex(
          `${enabled ? "1" : "0"}|${ownMode}|${parentMode}|${storeRevision}`,
        )
      },
      loadIndexSnapshot: async (): Promise<
        MemoryContextSnapshot | undefined
      > => {
        const capabilities = await getCapabilities()
        if (!capabilities.canRead) return undefined
        const rendered = this.#store.getRenderedIndexes(mateId, projectKey)
        const rawGlobal =
          rendered.global.includedCount > 0 ? rendered.global.text : undefined
        const rawProject =
          rendered.project !== undefined && rendered.project.includedCount > 0
            ? rendered.project.text
            : undefined
        const { globalIndex, projectIndex } = capCombinedIndexTexts(
          rawGlobal,
          rawProject,
          MEMORY_CONTEXT_MAX_BYTES,
        )
        const revocationEpoch = this.#revocationEpoch(mateId)
        const contentHash = sha256Hex(
          `${mateId}\0${projectKey ?? ""}\0${globalIndex ?? ""}\0${projectIndex ?? ""}`,
        )
        const generation = `r${revocationEpoch}:${contentHash}`
        return {
          schemaVersion: 1,
          mateId,
          ...(projectKey === undefined ? {} : { projectKey }),
          generation,
          ...(globalIndex === undefined ? {} : { globalIndex }),
          ...(projectIndex === undefined ? {} : { projectIndex }),
        }
      },
      isGenerationValid: async (generation: string): Promise<boolean> => {
        const capabilities = await getCapabilities()
        if (!capabilities.canRead) return false
        const match = GENERATION_PATTERN.exec(generation)
        if (match === null) return false
        const issuedEpoch = Number(match[1])
        return issuedEpoch === this.#revocationEpoch(mateId)
      },
      search: async (queryInput): Promise<readonly MemorySearchHit[]> => {
        const capabilities = await getCapabilities()
        if (!capabilities.canRead) {
          throw new MemoryRuntimeError(
            "memory_read_disabled",
            "Mate memory reading is disabled for this thread.",
          )
        }
        return wrapRuntimeStoreError(() =>
          this.#store
            .searchEntries({
              mateId,
              ...(projectKey === undefined ? {} : { projectKey }),
              ...(queryInput.scope === undefined
                ? {}
                : { scope: queryInput.scope }),
              status: "active",
              query: queryInput.query,
              ...(queryInput.limit === undefined
                ? {}
                : { limit: queryInput.limit }),
            })
            .map(entryToSearchHit),
        )
      },
      read: async (idOrPath: string) => {
        const capabilities = await getCapabilities()
        if (!capabilities.canRead) {
          throw new MemoryRuntimeError(
            "memory_read_disabled",
            "Mate memory reading is disabled for this thread.",
          )
        }
        return wrapRuntimeStoreError(() => {
          const matched = resolveInScopeEntry(idOrPath)
          if (matched === undefined) return undefined
          const entry = this.#store.readEntry({ mateId, id: matched.id })
          if (entry === undefined) return undefined
          const ageDays = Math.max(
            0,
            Math.floor((this.#now() - entry.updatedAtMs) / MS_PER_DAY),
          )
          return {
            entry,
            ageDays,
            verificationRequired: isMemoryVerificationRequired(
              entry.kind,
              ageDays,
            ),
          }
        })
      },
      remember: async (rememberInput) => {
        const capabilities = await getCapabilities()
        if (!capabilities.canWrite) {
          throw new MemoryRuntimeError(
            "memory_write_disabled",
            "Mate memory writing is disabled for this thread.",
          )
        }
        const effectiveScope: MemoryScope =
          rememberInput.scope ??
          (projectKey !== undefined ? "project" : "global")
        if (effectiveScope === "project" && projectKey === undefined) {
          throw new MemoryRuntimeError(
            "memory_project_unavailable",
            "Project memory is unavailable in this workspace.",
          )
        }
        const entry = wrapRuntimeStoreError(() =>
          this.#store.createEntry({
            mateId,
            scope: effectiveScope,
            ...(effectiveScope === "project" && projectKey !== undefined
              ? { projectKey }
              : {}),
            kind: rememberInput.kind,
            title: rememberInput.title,
            body: rememberInput.body,
            origin: "extracted",
            status: "active",
            sourceThreadId: rememberInput.threadId ?? input.threadId,
            memoryRoot,
          }),
        )
        this.#notifyChanged({
          mateId,
          action: "create",
          entryId: entry.id,
          scope: entry.scope,
          ...(entry.projectKey === undefined
            ? {}
            : { projectKey: entry.projectKey }),
        })
        return entry
      },
      forget: async (forgetInput) => {
        const capabilities = await getCapabilities()
        if (!capabilities.canWrite) {
          throw new MemoryRuntimeError(
            "memory_write_disabled",
            "Mate memory writing is disabled for this thread.",
          )
        }
        const target = resolveInScopeEntry(forgetInput.idOrPath)
        if (target === undefined) {
          throw new MemoryRuntimeError(
            "memory_not_found",
            `Memory entry not found: ${forgetInput.idOrPath}`,
          )
        }
        wrapRuntimeStoreError(() => {
          this.#store.forgetEntry({
            mateId,
            id: target.id,
            ...(forgetInput.expectedRevision === undefined
              ? {}
              : { expectedRevision: forgetInput.expectedRevision }),
            ...(forgetInput.reason === undefined
              ? {}
              : { reason: forgetInput.reason }),
            memoryRoot,
          })
        })
        this.#notifyChanged({
          mateId,
          action: "forget",
          entryId: target.id,
        })
        return { entryId: target.id, title: target.title }
      },
    }
  }

  #revocationEpoch(mateId: string): number {
    const row = this.#database
      .prepare(
        "SELECT COUNT(*) AS count FROM memory_tombstones WHERE mate_id = ?",
      )
      .get(mateId) as Readonly<{ count: number }> | undefined
    return row?.count ?? 0
  }

  #notifyChanged(payload: Readonly<Record<string, unknown>>): void {
    this.#broadcastNotification?.(memoryChangedMethod, payload)
  }

  async #resolveWorkspace(
    cwd: string | undefined,
    projectId: string | undefined,
  ): Promise<ResolvedWorkspaceMemory> {
    const cleanCwd = cwd?.trim()
    const cleanProjectId = projectId?.trim()

    if (cleanCwd !== undefined && cleanCwd !== "") {
      const effectiveProjectId =
        cleanProjectId && cleanProjectId.length > 0
          ? cleanProjectId
          : await resolveContainingProjectId(this.#projectStore, cleanCwd)
      let projectRoot: string
      try {
        projectRoot = await resolveProjectConfigRoot(
          this.#projectStore,
          cleanCwd,
          effectiveProjectId,
        )
      } catch (error) {
        if (!isFilesystemMissingError(error)) throw error
        const storedProject =
          effectiveProjectId === undefined
            ? undefined
            : await this.#projectStore.readProject(effectiveProjectId)
        projectRoot = storedProject?.roots[0] ?? resolve(cleanCwd)
      }
      const storedProject =
        effectiveProjectId === undefined
          ? undefined
          : await this.#projectStore.readProject(effectiveProjectId)
      const projectName = storedProject?.name ?? basename(projectRoot)
      const keyResult = resolveProjectMemoryKey({
        ...(effectiveProjectId === undefined
          ? {}
          : { projectId: effectiveProjectId }),
        projectRoot,
        isEphemeralPath: this.#isEphemeralPath,
      })
      if (keyResult.ephemeral) {
        return {
          ephemeralWorkspace: true,
          ...(projectName ? { projectName } : {}),
        }
      }
      return {
        projectKey: keyResult.projectKey,
        ephemeralWorkspace: false,
        ...(projectName ? { projectName } : {}),
      }
    }

    if (cleanProjectId !== undefined && cleanProjectId !== "") {
      const project = await this.#projectStore.readProject(cleanProjectId)
      const root = project?.roots[0]
      if (project === undefined || root === undefined) {
        return { ephemeralWorkspace: false }
      }
      const keyResult = resolveProjectMemoryKey({
        projectId: project.id,
        projectRoot: root,
        isEphemeralPath: this.#isEphemeralPath,
      })
      if (keyResult.ephemeral) {
        return {
          ephemeralWorkspace: true,
          projectName: project.name,
        }
      }
      return {
        projectKey: keyResult.projectKey,
        ephemeralWorkspace: false,
        projectName: project.name,
      }
    }

    return { ephemeralWorkspace: false }
  }
}

function buildDirectoryInfo(
  memoryRoot: string,
  workspace: ResolvedWorkspaceMemory,
): MemoryDirectoryInfo {
  return {
    memoryRoot,
    ...(workspace.projectKey === undefined
      ? {}
      : { projectKey: workspace.projectKey }),
    ...(workspace.projectName === undefined
      ? {}
      : { projectName: workspace.projectName }),
    ...(workspace.ephemeralWorkspace ? { ephemeralWorkspace: true } : {}),
  }
}

function entryToSearchHit(entry: MemoryEntry): MemorySearchHit {
  return {
    id: entry.id,
    scope: entry.scope,
    kind: entry.kind,
    title: entry.title,
    summary: entry.summary,
    relativePath: entry.relativePath,
    origin: entry.origin,
    userModified: entry.userModified,
    pinned: entry.pinned,
    updatedAtMs: entry.updatedAtMs,
  }
}

function capCombinedIndexTexts(
  globalIndex: string | undefined,
  projectIndex: string | undefined,
  maxBytes: number,
): Readonly<{ globalIndex?: string; projectIndex?: string }> {
  const globalBytes =
    globalIndex === undefined ? 0 : Buffer.byteLength(globalIndex, "utf8")
  const projectBytes =
    projectIndex === undefined ? 0 : Buffer.byteLength(projectIndex, "utf8")
  if (globalBytes + projectBytes <= maxBytes) {
    return {
      ...(globalIndex === undefined ? {} : { globalIndex }),
      ...(projectIndex === undefined ? {} : { projectIndex }),
    }
  }
  const cappedGlobal =
    globalIndex === undefined
      ? undefined
      : truncateUtf8Bytes(globalIndex, maxBytes)
  const remaining = Math.max(
    0,
    maxBytes -
      (cappedGlobal === undefined ? 0 : Buffer.byteLength(cappedGlobal, "utf8")),
  )
  const cappedProject =
    projectIndex === undefined || remaining === 0
      ? undefined
      : truncateUtf8Bytes(projectIndex, remaining)
  return {
    ...(cappedGlobal === undefined || cappedGlobal.length === 0
      ? {}
      : { globalIndex: cappedGlobal }),
    ...(cappedProject === undefined || cappedProject.length === 0
      ? {}
      : { projectIndex: cappedProject }),
  }
}

function truncateUtf8Bytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text
  let out = ""
  let bytes = 0
  for (const ch of text) {
    const size = Buffer.byteLength(ch, "utf8")
    if (bytes + size > maxBytes) break
    out += ch
    bytes += size
  }
  return out
}

function wrapRuntimeStoreError<T>(fn: () => T): T {
  try {
    return fn()
  } catch (error) {
    if (error instanceof MemoryStoreValidationError) {
      throw new MemoryRuntimeError("memory_validation_error", error.message)
    }
    if (error instanceof MemoryStoreConflictError) {
      throw new MemoryRuntimeError("memory_conflict", error.message)
    }
    if (error instanceof MemoryStoreNotFoundError) {
      throw new MemoryRuntimeError("memory_not_found", error.message)
    }
    throw error
  }
}

function isFilesystemMissingError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error.code === "ENOENT" ||
      error.code === "ENOTDIR" ||
      error.code === "EACCES" ||
      error.code === "EPERM")
  )
}
