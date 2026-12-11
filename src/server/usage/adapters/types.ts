import type { UsageRecordSession } from "../records.ts"

export type ExternalSourceId =
  | "claude-code"
  | "codex"
  | "opencode"
  | "antigravity"
  | "gemini-cli"

export type UsageFile = {
  path: string
  // SQLite WALs participate in the signature of their owning database.
  sqlite?: true
  metadataOnly?: true
}

export type ExternalUsageAdapter = {
  id: ExternalSourceId
  label: string
  dataPaths: string[]
  // Bump when previously imported files need to be interpreted again.
  parserVersion?: number
  discover(signal: AbortSignal): Promise<UsageFile[]>
  parse(
    file: UsageFile,
    signal: AbortSignal,
    scratchDir: string,
  ): Promise<UsageRecordSession[]>
}
