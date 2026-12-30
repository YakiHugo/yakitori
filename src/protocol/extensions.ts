export const HookEvent = {
  PreToolUse: "PreToolUse",
  PermissionRequest: "PermissionRequest",
  PostToolUse: "PostToolUse",
  PreCompact: "PreCompact",
  PostCompact: "PostCompact",
  SessionStart: "SessionStart",
  SessionEnd: "SessionEnd",
  UserPromptSubmit: "UserPromptSubmit",
  SubagentStart: "SubagentStart",
  SubagentStop: "SubagentStop",
  Stop: "Stop",
  Interrupt: "Interrupt",
} as const

export type HookEvent = (typeof HookEvent)[keyof typeof HookEvent]

export type HookTrustStatus = "trusted" | "untrusted" | "modified"

export type ExtensionScopeParams = Readonly<{
  sessionId?: string
  projectId?: string
  root?: string
}>

export type ExtensionSkillMcpDependency = Readonly<{
  name: string
  url?: string
  status: "available" | "disabled" | "missing"
}>

export type ExtensionSkillSummary = Readonly<{
  name: string
  description: string
  path: string
  scope: "user" | "repo"
  enabled: boolean
  allowImplicitInvocation: boolean
  mcpDependencies: readonly ExtensionSkillMcpDependency[]
}>

export type ExtensionDiagnostic = Readonly<{
  path: string
  message: string
}>

export type ExtensionSkillsListResponse = Readonly<{
  skills: readonly ExtensionSkillSummary[]
  diagnostics: readonly ExtensionDiagnostic[]
  extraPaths: readonly string[]
  userConfigVersion: string
  userConfigPath: string
}>

export type ExtensionHookSummary = Readonly<{
  key: string
  event: HookEvent
  matcher?: string
  command: string
  timeoutMs: number
  async: boolean
  source: "user" | "project"
  sourcePath: string
  groupIndex: number
  handlerIndex: number
  enabled: boolean
  currentHash: string
  trustStatus: HookTrustStatus
  projectUntrusted?: boolean
}>

export type ExtensionHooksListResponse = Readonly<{
  hooks: readonly ExtensionHookSummary[]
  warnings: readonly string[]
  userConfigVersion: string
  userConfigPath: string
}>

export type ExtensionHookInput = Readonly<{
  event: HookEvent
  matcher?: string
  command: string
  timeoutMs?: number
  async?: boolean
}>

export type ExtensionsRpcParams = Readonly<{
  "extensions/skills/list": ExtensionScopeParams
  "extensions/skills/read": ExtensionScopeParams &
    Readonly<{ path: string; offset?: number; limit?: number }>
  "extensions/skills/toggle": ExtensionScopeParams &
    Readonly<{ path: string; enabled: boolean; expectedUserVersion: string }>
  "extensions/skills/paths/write": ExtensionScopeParams &
    Readonly<{ paths: readonly string[]; expectedUserVersion: string }>
  "extensions/hooks/list": ExtensionScopeParams
  "extensions/hooks/state/write": ExtensionScopeParams &
    Readonly<{
      key: string
      expectedHash?: string
      trusted?: boolean
      enabled?: boolean
      expectedUserVersion: string
    }>
  "extensions/hooks/save": ExtensionScopeParams &
    Readonly<{
      previousKey?: string
      hook: ExtensionHookInput
      expectedUserVersion: string
    }>
  "extensions/hooks/remove": ExtensionScopeParams &
    Readonly<{
      key: string
      expectedUserVersion: string
    }>
}>

export type ExtensionsRpcResponses = Readonly<{
  "extensions/skills/list": ExtensionSkillsListResponse
  "extensions/skills/read": Readonly<{
    path: string
    content: string
    totalLines: number
    startLine: number
    endLine: number
    truncated: boolean
  }>
  "extensions/skills/toggle": ExtensionSkillsListResponse
  "extensions/skills/paths/write": ExtensionSkillsListResponse
  "extensions/hooks/list": ExtensionHooksListResponse
  "extensions/hooks/state/write": ExtensionHooksListResponse
  "extensions/hooks/save": ExtensionHooksListResponse
  "extensions/hooks/remove": ExtensionHooksListResponse
}>
