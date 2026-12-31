import type {
  GitDiffResponse,
  GitStatusResponse,
  WorkspaceFindFilesResponse,
  WorkspaceListResponse,
  WorkspaceReadForEditResponse,
  WorkspaceReadHtmlResponse,
  WorkspaceReadOfficeResponse,
  WorkspaceReadResponse,
  WorkspaceWriteResponse,
} from "./workspace.ts"
export type WorkspaceRpcParams = {
  "workspace/list": { cwd: string; path?: string }
  "workspace/read": {
    cwd: string
    path: string
    offset?: number
    limit?: number
  }
  "workspace/readNotebook": { cwd: string; path: string }
  "workspace/readHtml": { cwd: string; path: string }
  "workspace/readOffice": { cwd: string; path: string }
  "workspace/readForEdit": { cwd: string; path: string }
  "workspace/write": {
    cwd: string
    path: string
    content: string
    expectedSha256: string
  }
  "workspace/findFiles": { cwd: string; query: string; limit?: number }
  "git/status": { cwd: string }
  "git/diff": { cwd: string; path: string; staged: boolean }
  "git/stage": { cwd: string; path: string }
  "git/unstage": { cwd: string; path: string }
}

export type WorkspaceRpcResponses = {
  "workspace/list": WorkspaceListResponse
  "workspace/read": WorkspaceReadResponse
  "workspace/readNotebook": Readonly<{ content: string }>
  "workspace/readHtml": WorkspaceReadHtmlResponse
  "workspace/readOffice": WorkspaceReadOfficeResponse
  "workspace/readForEdit": WorkspaceReadForEditResponse
  "workspace/write": WorkspaceWriteResponse
  "workspace/findFiles": WorkspaceFindFilesResponse
  "git/status": GitStatusResponse
  "git/diff": GitDiffResponse
  "git/stage": Record<string, never>
  "git/unstage": Record<string, never>
}
