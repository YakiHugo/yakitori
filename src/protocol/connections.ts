export type ChatGPTConnectionState = Readonly<{
  accounts: readonly Readonly<{
    id: string
    label: string
    email?: string
    providerId: string
    state: "connected" | "identity_only" | "signed_out"
    remoteRevocation?: "confirmed" | "unconfirmed"
  }>[]
  attempt?: Readonly<{
    id: string
    accountId?: string
    state: "waiting" | "succeeded" | "cancelled" | "failed" | "identity_only"
    message?: string
  }>
  welcomeRequired: boolean
}>

export const computerUseServerName = "computer"
export const computerGrantLabel = "Allow and remember this engine"

export type ComputerUseStatus = Readonly<{
  available: boolean
  connected: boolean
  backend: "yakitori-native" | null
  serverName: typeof computerUseServerName
  tools: readonly string[]
  inputOwner?: Readonly<{ sessionId: string; turnId: string }>
  takenOver?: boolean
  permissions?: Readonly<{ accessibility: boolean; screenRecording: boolean }>
  message?: string
}>

export type McpToolSummary = Readonly<{
  name: string
  description?: string
  estimatedTokens?: number
}>

export type McpServerSummary = Readonly<{
  name: string
  transport: "stdio" | "http"
  enabled: boolean
  state: "ready" | "stopped" | "failed" | "idle" | "connecting"
  runningInstances: number
  startupMs?: number
  residentBytes?: number
  protocolVersion?: string
  lastCheck?: Readonly<{ at: number; error?: string; protocolVersion?: string }>
  needsLogin?: boolean
  toolCount: number
  estimatedTokens?: number
  catalog?: readonly McpToolSummary[]
  required: boolean
  authenticated: boolean
  loginState?: "pending" | "failed"
  error?: string
}>
