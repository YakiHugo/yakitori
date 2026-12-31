export type AssetResource =
  | Readonly<{
      kind: "workspace-image" | "workspace-media" | "workspace-pdf"
      cwd: string
      path: string
    }>
  | Readonly<{
      kind: "conversation-image"
      path: string
      cwd?: string | undefined
      sessionId?: string | undefined
    }>

export type AssetCreateUrlParams = Readonly<{
  resource: AssetResource
}>

export type AssetCreateUrlResponse = Readonly<{
  url: string
  expiresAt: number
  mimeType: string
  revision: string
  width?: number | undefined
  height?: number | undefined
}>

export type AssetRpcParams = Readonly<{
  "assets/createUrl": AssetCreateUrlParams
}>

export type AssetRpcResponses = Readonly<{
  "assets/createUrl": AssetCreateUrlResponse
}>
