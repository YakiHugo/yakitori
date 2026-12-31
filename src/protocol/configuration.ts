import type { ApiUserModelPreference } from "./application.ts"
import type { AcpEngineSettings } from "./engine.ts"
import type { MemoryConfiguration } from "./memory.ts"
import type { Preferences } from "./preferences.ts"
import type { ProviderConfiguration } from "./providers.ts"
import type { UsageSourceId } from "./usage.ts"

// Native engine settings remain opaque to clients; application settings have
// their shared wire types without exposing native services or validators.
export type AgentConfiguration = Readonly<{ exposeModelOverrides?: boolean }>

export const webSearchProviders = [
  "exa",
  "parallel",
  "tavily",
  "claude",
] as const
export type WebSearchProviderId = (typeof webSearchProviders)[number]
export type WebSearchConfiguration = Readonly<{
  providers: readonly WebSearchProviderId[]
  useEnvironmentKeys?: boolean
}>

// Models supported by Yakitori's X search integration.
export const xSearchModels = ["grok-4.7", "grok-4.6"] as const
export const defaultXSearchModel = xSearchModels[0]
export type XSearchConfiguration = Readonly<{
  enabled: boolean
  accountId?: string
  model?: string
}>

export type ApplicationConfiguration = Readonly<{
  preferences?: Preferences
  memory?: MemoryConfiguration
  usage?: Readonly<{ disabledSources?: readonly UsageSourceId[] }>
  agents?: AgentConfiguration
  plugins?: Readonly<{
    webSearch?: WebSearchConfiguration
    xSearch?: XSearchConfiguration
  }>
  engines?: Readonly<Record<string, AcpEngineSettings>>
  modelProviders?: Readonly<
    Record<string, ProviderConfiguration & { credentialRef?: string }>
  >
  preference?: ApiUserModelPreference
  baseInstructions?: string
  modelContextWindowTokens?: number
  modelAutoCompactTokenLimit?: number
  projectRootMarkers?: readonly string[]
  projectInstructionFilenames?: readonly string[]
  [key: string]: unknown
}>

export type ConfigLayerSource = "user" | "project"

// The persisted server table, before inheritance and relative path resolution.
export type McpSettingsEntry = Readonly<{
  command?: string
  args?: readonly string[]
  cwd?: string
  url?: string
  enabled?: boolean
  required?: boolean
  enabled_tools?: readonly string[]
  disabled_tools?: readonly string[]
  [key: string]: unknown
}>

export type ConfigLayerSnapshot = Readonly<{
  source: ConfigLayerSource
  path: string
  version: string
  disabledReason?: string
  mcpServers?: Readonly<Record<string, McpSettingsEntry>>
}>

// Source text is only returned when the user explicitly opens the editor.
export type ConfigFileSnapshot = Readonly<{
  path: string
  content: string
  version: string
  userVersion?: string
  readOnly?: boolean
}>

export type ConfigOrigin = Readonly<{
  source: ConfigLayerSource
  path: string
  version: string
}>

// Parsed configuration remains server-owned; clients consume the effective JSON
// configuration and provenance without depending on native runtime settings.
export type ConfigurationSnapshot<Configuration = ApplicationConfiguration> =
  Readonly<{
    configuration: Configuration
    // JSON has no bigint representation. TOML integers outside its safe range
    // are exposed as exact base-10 strings on the RPC wire.
    effective: Readonly<Record<string, unknown>>
    origins: Readonly<Record<string, ConfigOrigin>>
    layers: readonly ConfigLayerSnapshot[]
  }>
