import type { RuntimeLockMode } from "../kernel/runtime-lock.ts"
import type { DesktopActivity } from "../protocol/desktop-activity.ts"
import type { DesktopBrowser } from "../protocol/desktop-browser.ts"
import type { SkillsSource } from "../runtime/extensions/skills.ts"
import type {
  ApprovalPolicy,
  ShellEnvironmentPolicy,
  StreamFn,
  UserShellEnv,
} from "../runtime/index.ts"
import type { AcpEngineConfiguration } from "./engine-configuration.ts"
import type { ModelDirectory } from "./model-directory.ts"
import type { OperationalFailureReporter } from "./operational-errors.ts"
import type { ModelProviderPlugin } from "./provider-plugins.ts"

export type YakitoriApplicationOptions = Readonly<{
  desktopBrowser?: DesktopBrowser
  onDesktopActivity?: (activity: DesktopActivity) => void
  acpEngines?: readonly AcpEngineConfiguration[]
  chatgpt?: Readonly<{
    fetchFn?: typeof fetch
    openAuthorization?: (url: string, signal?: AbortSignal) => Promise<void>
  }>
  weixin?: Readonly<{
    fetchFn?: typeof fetch
    baseUrl?: string
    allowLoopbackBaseUrl?: boolean
    autoStart?: boolean
    pollRetryDelayMs?: number
    pollBackoffDelayMs?: number
  }>
  memory?: Readonly<{
    isEphemeralPath?: (canonicalPath: string) => boolean
  }>
  // Explicitly reachable by the model backend; the local GUI origin is not public.
  assetBaseUrl?: string
  activeMateId?: string
  guiStaticDir?: string
  allowedOrigins?: readonly string[]
  attachmentUploadOrigins?: readonly string[]
  // Optional locations of pre-consolidation stores for the one-time import.
  mateDatabasePath?: string
  projectDatabasePath?: string
  rootDir?: string
  sessionStoreRoot?: string
  onProjectionProgress?: (processed: number) => void
  workspace?: string
  registerWorkspaceProject?: boolean
  lockMode?: RuntimeLockMode
  approvalPolicy?: ApprovalPolicy
  log?: (message: string) => void
  stream?: StreamFn
  providerStreams?: Readonly<Record<string, StreamFn>>
  providerPlugins?: readonly ModelProviderPlugin[]
  mcp?: boolean
  skills?: boolean
  skillsSource?: SkillsSource
  modelDirectory?: ModelDirectory
  userConfigPath?: string
  baseInstructions?: string
  modelContextWindowTokens?: number
  provider?: string
  model?: string
  fauxScenario?: string
  userShellEnv?: UserShellEnv
  reportOperationalFailure?: OperationalFailureReporter
  shellEnvironmentPolicy?: Partial<ShellEnvironmentPolicy>
}>
