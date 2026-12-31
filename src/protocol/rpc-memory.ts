import type {
  MemoryDirectoryInfo,
  MemoryEntry,
  MemoryForgetReason,
  MemoryIndexStats,
  MemoryKind,
  MemoryScope,
  MemoryStatus,
  MemoryTombstone,
  ThreadMemoryMode,
} from "./memory.ts"

export type MemoryListParams = Readonly<{
  scope?: "all" | MemoryScope
  status?: MemoryStatus
  cwd?: string
  projectId?: string
  query?: string
  limit?: number
  includeTombstones?: boolean
}>

export type MemoryListResponse = Readonly<{
  enabled: boolean
  entries: readonly MemoryEntry[]
  stats: MemoryIndexStats
  directory: MemoryDirectoryInfo
  tombstones?: readonly MemoryTombstone[]
}>

export type MemoryCreateParams = Readonly<{
  scope: MemoryScope
  cwd?: string
  projectId?: string
  kind: MemoryKind
  title: string
  body: string
  pinned?: boolean
}>

export type MemoryEntryMutationResponse = Readonly<{
  entry: MemoryEntry
  stats: MemoryIndexStats
}>

export type MemoryUpdateParams = Readonly<{
  id: string
  expectedRevision?: number
  cwd?: string
  projectId?: string
  title?: string
  body?: string
  kind?: MemoryKind
  pinned?: boolean
  status?: MemoryStatus
}>

export type MemoryArchiveParams = Readonly<{
  id: string
  expectedRevision?: number
  cwd?: string
  projectId?: string
}>

export type MemoryForgetParams = Readonly<{
  id: string
  expectedRevision?: number
  reason?: MemoryForgetReason
  cwd?: string
  projectId?: string
}>

export type MemoryForgetResponse = Readonly<{
  forgotten: true
  entryId: string
  stats: MemoryIndexStats
}>

export type MemorySyncParams = Readonly<{
  cwd?: string
  projectId?: string
}>

export type MemorySyncResponse = Readonly<{
  synced: number
  userModifiedDetected: number
  stats: MemoryIndexStats
}>

export type MemorySessionModeGetParams = Readonly<{
  threadId: string
}>

export type MemorySessionModeSetParams = Readonly<{
  threadId: string
  mode: ThreadMemoryMode
}>

export type MemorySessionModeResponse = Readonly<{
  threadId: string
  mode: ThreadMemoryMode
}>

export type MemoryTransferPlatform = "chatgpt" | "gemini" | "yakitori" | "codex"

export type CodexMemoryLayout = "memories" | "memories_v2"
export type CodexMemoryDirectory = Readonly<{
  layout: CodexMemoryLayout
  root: string
  files: readonly string[]
}>
export type CodexMemoryExport = MemorySyncParams &
  Readonly<{
    layout: CodexMemoryLayout
    root: string
    scope: MemoryScope
    selected: readonly Readonly<{ id: string; revision: number }>[]
  }>

export type MemoryImportParams = MemorySyncParams &
  Readonly<{ scope: MemoryScope }> &
  (
    | Readonly<{
        platform: Exclude<MemoryTransferPlatform, "codex">
        text: string
      }>
    | Readonly<{ platform: "codex"; layout: CodexMemoryLayout; file: string }>
  )

export type MemoryImportPreview = Readonly<{
  key: string
  title: string
  body: string
  kind: MemoryKind
  pinned: boolean
  state: "ready" | "duplicate" | "forgotten" | "sensitive" | "oversized"
}>

export type MemoryImportCommit = MemoryImportParams &
  Readonly<{ selected: readonly string[] }>

export type MemoryRpcParams = Readonly<{
  "memory/codex/list": Record<string, never>
  "memory/codex/export": CodexMemoryExport
  "memory/import/preview": MemoryImportParams
  "memory/import/commit": MemoryImportCommit
  "memory/import/undo": Readonly<{ revisionId: string }>
  "memory/list": MemoryListParams
  "memory/create": MemoryCreateParams
  "memory/update": MemoryUpdateParams
  "memory/archive": MemoryArchiveParams
  "memory/restore": MemoryArchiveParams
  "memory/forget": MemoryForgetParams
  "memory/sync": MemorySyncParams
  "memory/sessionMode/get": MemorySessionModeGetParams
  "memory/sessionMode/set": MemorySessionModeSetParams
}>

export type MemoryRpcResponses = Readonly<{
  "memory/codex/list": Readonly<{
    directories: readonly CodexMemoryDirectory[]
  }>
  "memory/codex/export": Readonly<{ path: string }>
  "memory/import/preview": Readonly<{ items: readonly MemoryImportPreview[] }>
  "memory/import/commit": Readonly<{ revisionId: string; count: number }>
  "memory/import/undo": Readonly<{ count: number }>
  "memory/list": MemoryListResponse
  "memory/create": MemoryEntryMutationResponse
  "memory/update": MemoryEntryMutationResponse
  "memory/archive": MemoryEntryMutationResponse
  "memory/restore": MemoryEntryMutationResponse
  "memory/forget": MemoryForgetResponse
  "memory/sync": MemorySyncResponse
  "memory/sessionMode/get": MemorySessionModeResponse
  "memory/sessionMode/set": MemorySessionModeResponse
}>
