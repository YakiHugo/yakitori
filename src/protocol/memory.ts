export const memoryScopes = ["global", "project"] as const
export type MemoryScope = (typeof memoryScopes)[number]

export const memoryKinds = [
  "profile",
  "preference",
  "feedback",
  "project",
  "reference",
  "procedure",
] as const
export type MemoryKind = (typeof memoryKinds)[number]

export const memoryOrigins = [
  "user",
  "imported",
  "extracted",
  "consolidated",
] as const
export type MemoryOrigin = (typeof memoryOrigins)[number]

export const memoryStatuses = ["active", "observation", "archived"] as const
export type MemoryStatus = (typeof memoryStatuses)[number]

export const threadMemoryModes = ["enabled", "disabled", "excluded"] as const
export type ThreadMemoryMode = (typeof threadMemoryModes)[number]

export const memoryForgetReasons = [
  "user_forget",
  "superseded",
  "source_deleted",
  "privacy",
] as const
export type MemoryForgetReason = (typeof memoryForgetReasons)[number]

export const memoryImportPlatforms = [
  "chatgpt",
  "gemini",
  "codex",
  "claude_code",
  "yakitori",
  "markdown",
] as const
export type MemoryImportPlatform = (typeof memoryImportPlatforms)[number]

export type MemoryImportSource = Readonly<{
  platform: MemoryImportPlatform
  importedAtMs: number
  externalIdentity?: string
}>

export type MemoryEntry = Readonly<{
  id: string
  mateId: string
  scope: MemoryScope
  projectKey?: string
  relativePath: string
  kind: MemoryKind
  title: string
  summary: string
  body: string
  origin: MemoryOrigin
  userModified: boolean
  status: MemoryStatus
  pinned: boolean
  revision: number
  importSource?: MemoryImportSource
  sourceThreadId?: string
  externalIdentity?: string
  contentFingerprint: string
  readCount: number
  lastReadAtMs?: number
  createdAtMs: number
  updatedAtMs: number
}>

export type MemoryTombstone = Readonly<{
  id: string
  mateId: string
  entryId: string
  externalIdentity?: string
  contentFingerprint: string
  reason: MemoryForgetReason
  createdAtMs: number
}>

export type MemoryIndexStats = Readonly<{
  globalBytes: number
  globalMaxBytes: number
  projectBytes: number
  projectMaxBytes: number
  activeCount: number
  globalCount: number
  projectCount: number
  observationCount: number
  archivedCount: number
  forgottenCount: number
}>

export type MemoryDirectoryInfo = Readonly<{
  memoryRoot: string
  projectKey?: string
  projectName?: string
  ephemeralWorkspace?: boolean
}>

export type MemoryConfiguration = Readonly<{
  enabled?: boolean
}>

export const MEMORY_ENTRY_MAX_BYTES = 4096
export const MEMORY_INDEX_MAX_BYTES = 8192
export const MEMORY_INDEX_MAX_LINES = 150
export const MEMORY_CONTEXT_MAX_BYTES = 16384
