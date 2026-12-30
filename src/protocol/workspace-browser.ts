export type WorkspaceBrowserState = Readonly<{
  tabId: string
  url: string
  title: string
  loading: boolean
  canGoBack: boolean
  canGoForward: boolean
  error?: string
  openerTabId?: string
  ownerSessionId?: string
  closed?: boolean
}>

export type WorkspaceBrowserSelection = Readonly<{
  tabId: string
  text: string
  url: string
  title: string
  action: "add" | "chat"
}>

export type WorkspaceBrowserContextMenuLabels = Readonly<{
  add: string
  chat: string
  copy: string
  back: string
  forward: string
  reload: string
}>

export type WorkspaceBrowserViewport = Readonly<{
  tabId: string
  visible: boolean
  occluded?: boolean
  x: number
  y: number
  width: number
  height: number
}>

export type WorkspaceBrowserShortcut =
  | "new-browser"
  | "open-files"
  | "new-side-chat"
  | "toggle-workspace"
  | "search-sessions"

export type WorkspaceBrowserShowRequest = Readonly<{
  requestId: string
  tabId: string
  ownerSessionId: string
}>
export type WorkspaceBrowserShowResult = "applied" | "refused" | "failed"

export type WorkspaceBrowserBridge = Readonly<{
  create(input: { tabId: string; url?: string }): Promise<WorkspaceBrowserState>
  navigate(input: { tabId: string; url: string }): Promise<void>
  action(input: {
    tabId: string
    action: "back" | "forward" | "reload" | "stop"
  }): Promise<void>
  viewport(input: WorkspaceBrowserViewport): Promise<string | undefined>
  setContextMenuLabels(labels: WorkspaceBrowserContextMenuLabels): Promise<void>
  close(input: { tabId: string }): Promise<void>
  claimShow(input: { requestId: string }): Promise<boolean>
  completeShow(input: {
    requestId: string
    result: WorkspaceBrowserShowResult
  }): Promise<boolean>
  onShowRequest(
    listener: (request: WorkspaceBrowserShowRequest) => void,
  ): () => void
  onState(listener: (state: WorkspaceBrowserState) => void): () => void
  onSelection(
    listener: (selection: WorkspaceBrowserSelection) => void,
  ): () => void
  onShortcut(listener: (action: WorkspaceBrowserShortcut) => void): () => void
}>
