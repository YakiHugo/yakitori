export type WorkspaceListResponse = {
  cwd: string
  path: string
  entries: {
    name: string
    path: string
    kind: "file" | "directory" | "symlink" | "other"
  }[]
  truncated: boolean
}

export type WorkspaceReadResponse = {
  path: string
  content: string
  offset: number
  nextOffset?: number
  truncated: boolean
  binary: boolean
}

export type WorkspaceReadMediaResponse = Readonly<{
  path: string
  mimeType: string
  base64: string
}>

export type WorkspaceReadHtmlResponse = Readonly<{
  content: string
  /** Only for rendering. Copy and edit always use the original file. */
  withLocalAssets?: string
}>

export type WorkspaceReadForEditResponse = Readonly<{
  path: string
  content: string
  sha256: string
}>

export type WorkspaceWriteResponse = Readonly<{
  path: string
  sha256: string
}>

export type WorkspaceFindFilesResponse = Readonly<{
  paths: string[]
  truncated: boolean
}>

export type WorkspaceGitStats = {
  additions: number
  deletions: number
  // Git does not provide line counts for binary diffs; both counts are zero.
  binary: boolean
}

export type WorkspaceGitEntry = {
  path: string
  originalPath?: string
  indexStatus: string
  worktreeStatus: string
  // Only tracked diffs have statistics; untracked files leave these undefined.
  stagedStats?: WorkspaceGitStats
  unstagedStats?: WorkspaceGitStats
}

export type GitStatusResponse = {
  repository: boolean
  root?: string
  branch?: string
  entries: WorkspaceGitEntry[]
}

export type WorkspaceGitInfo = Readonly<{
  sha?: string
  branch?: string
  originUrl?: string
}>

export type GitDiffResponse = {
  path: string
  text: string
  truncated: boolean
}

export type OfficeTextStyle = Readonly<{
  bold?: boolean
  italic?: boolean
  underline?: boolean
  strike?: boolean
  color?: string
  sizePt?: number
}>

export type OfficeParagraph = {
  text: string
  heading?: 1 | 2 | 3 | 4 | 5 | 6
  // Offsets into text keep plain runs implicit and images in reading order.
  runs?: (
    | ({ start: number; end: number } & OfficeTextStyle)
    | { start: number; image: number; width?: number; alt?: string }
  )[]
}

// Shared static WebP data (base64), with null for omitted parts.
type OfficeImages = (string | null)[]

export type WorkspaceReadOfficeResponse =
  | {
      path: string
      kind: "docx"
      images?: OfficeImages
      blocks: (
        | ({ kind: "paragraph" } & OfficeParagraph)
        | { kind: "table"; rows: (string | OfficeParagraph[])[][] }
      )[]
      truncated: boolean
    }
  | {
      path: string
      kind: "xlsx"
      sheets: { name: string; rows: string[][] }[]
      truncated: boolean
    }
  | {
      path: string
      kind: "pptx"
      images?: OfficeImages
      slides: {
        number: number
        paragraphs: string[]
        notes: string[]
        images?: number[]
      }[]
      truncated: boolean
    }
