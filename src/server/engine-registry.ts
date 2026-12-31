import type { DeleteScope } from "../protocol/session-delete.ts"
import {
  AntigravityLogin,
  supportsAntigravityLogin,
} from "./engines/acp/antigravity-login.ts"
import { EngineSessionStateError } from "./engines/engine.ts"
import type { ExternalSessionCreate } from "./external-session-creation.ts"
import {
  engineTemplates,
  scanLocalEngines,
  standardTemplate,
} from "./engines/discovery.ts"
import { readRegistry } from "./engines/acp-registry.ts"
import {
  changePackage,
  installedPackages,
  type PackageChange,
} from "./engines/managed-packages.ts"
import { dirname, join } from "node:path"
import { readEngineUsage } from "./engines/usage.ts"
import { UsageSnapshotCache } from "./usage-cache.ts"
import { EngineHistory } from "./engine-history.ts"
import {
  computeFingerprint,
  EngineCatalogStore,
} from "./engine-catalog-store.ts"
import type { ElicitationBroker } from "./user-interactions.ts"
import { externalSessionCatalog } from "./external-session-catalog.ts"
import { realpath, stat } from "node:fs/promises"
import {
  isGeneratedProjectId,
  type ProjectStore,
} from "./sqlite-project-store.ts"
import { unwatchFile, watchFile } from "node:fs"
import { isDeepStrictEqual } from "node:util"
import type { DatabaseSync } from "node:sqlite"
import type { RolloutAssets } from "../core/rollout-assets.ts"
import type { UserAttachment } from "../protocol/asset-types.ts"
import {
  isAcpEffortControl,
  isAcpModelControl,
  withClientBypassMode,
} from "../protocol/acp-config.ts"
import type { ApiReadSubscriptionResponse } from "../protocol/application.ts"
import type {
  AcpEngineSettings,
  AcpProbeResult,
  DirectEngineProtocol,
  EngineSessionChange,
  EngineDescriptor,
  EngineRpcParams,
  EngineSessionSnapshot,
  EngineSessionSummary,
} from "../protocol/engine.ts"
import type { UserShellEnv } from "../runtime/user-shell-env.ts"
import {
  type AcpCommand,
  AcpRpcError,
  AcpStdioConnection,
} from "./engines/acp/stdio.ts"
import { probeAcpConnection } from "./engines/acp/probe.ts"
import { createCodexEngine } from "./engines/codex/adapter.ts"
import { createCliEngine } from "./engines/cli/adapter.ts"
import { createOpenCodeEngine } from "./engines/opencode/adapter.ts"
import type { Launch } from "./engines/direct.ts"
import {
  directComputerOpener,
  type OpenDirectComputer,
} from "./engines/direct-computer.ts"
import { probeCodexConnection } from "./engines/codex/protocol.ts"
import { EngineStdioConnection } from "./engines/stdio.ts"
import { ConfigurationError } from "./config-errors.ts"
import type { AcpEngineConfiguration } from "./engine-configuration.ts"
import {
  createAcpEngine,
  type AcpEngineOptions,
} from "./engines/acp/adapter.ts"
import type { EngineAdapter } from "./engines/engine.ts"
import {
  createExternalSessionService,
  type ExternalSessionService,
  listStoredExternalEngineIds,
} from "./external-session-service.ts"
import type {
  SessionAttentionNotification,
  SessionCompletedNotification,
} from "../protocol/rpc-methods.ts"

export class EngineRegistryError extends Error {}

function engineLaunchArgs(settings: AcpEngineSettings): string[] {
  if (settings.protocol)
    return [
      ...(settings.args ??
        engineTemplates.find(
          (item) => item.direct?.protocol === settings.protocol,
        )?.direct?.args ??
        []),
    ]
  const args = [...(settings.args ?? [])]
  return supportsAntigravityLogin(settings)
    ? args.filter((arg) => !/^--dangerously-skip-permissions(?:=|$)/.test(arg))
    : args
}

function directAdapter(
  id: string,
  protocol: DirectEngineProtocol,
  launch: Launch,
  computer?: OpenDirectComputer,
) {
  if (protocol === "opencode-http")
    return createOpenCodeEngine(id, launch, computer)
  if (protocol === "codex-app-server")
    return createCodexEngine(id, () => launch(), computer)
  return createCliEngine(id, protocol, launch, computer)
}

const unavailableCapabilities = {
  resume: false,
  load: false,
  list: false,
  fork: false,
  steer: false,
  queue: false,
  subagents: false,
}

type RegistryOptions = Readonly<{
  elicitations: ElicitationBroker
  overrides: readonly AcpEngineConfiguration[]
  configPath: string
  openSessionMcp: NonNullable<AcpEngineOptions["openSessionMcp"]>
  readSettings: () => Promise<
    Readonly<Record<string, AcpEngineSettings>> | undefined
  >
  database: DatabaseSync
  workspace: string
  projectStore: ProjectStore
  shellEnv: UserShellEnv
  sessionRemoved?: (id: string) => void
  sessionArchived?: (id: string) => void
  summaryChanged?: (summary: EngineSessionSummary) => void
  activityChanged?: () => void
  changed: (sessionId?: string, listChanged?: true) => void
  completed?: (event: SessionCompletedNotification) => void
  attention?: (event: SessionAttentionNotification) => void
  reportReloadError: (cause: unknown) => void
  discardAssets?: (id: string) => Promise<void>
  rolloutAssets?: () => RolloutAssets
}>

const ENGINE_USAGE_CACHE_TTL_MS = 5 * 60_000

type RegisteredEngine = {
  settings: AcpEngineSettings | undefined
  adapter: EngineAdapter
  service: ExternalSessionService
  history: EngineHistory
  login?: { owner: number; id: string; flow: AntigravityLogin }
  available: boolean
  fingerprint?: () => string
}

export class EngineRegistry {
  readonly #streamListeners = new Map<
    string,
    Set<(change: EngineSessionChange) => void>
  >()
  readonly #entries = new Map<string, RegisteredEngine>()
  readonly #options: RegistryOptions
  readonly #catalogs: EngineCatalogStore
  readonly #overrides: ReadonlyMap<string, AcpEngineSettings>
  readonly #probes = new Set<{ close(): Promise<void> }>()
  // External engine probes spawn heavyweight CLIs (e.g. `agy` unpacks ~1 GB per launch),
  // so reuse cached snapshots for 5 minutes unless explicitly refreshed.
  readonly #usageCache = new UsageSnapshotCache({
    ttlMs: ENGINE_USAGE_CACHE_TTL_MS,
  })
  readonly #packageRoot: string
  readonly #shutdown = new AbortController()
  #installing: Promise<void> | undefined
  #discovery?: ReturnType<typeof scanLocalEngines>
  #refreshingDiscovery = false
  #reloading = Promise.resolve()
  #closed = false
  #invalidFile = false

  constructor(options: RegistryOptions) {
    this.#options = options
    this.#packageRoot = join(dirname(options.configPath), "acp-engines")
    this.#catalogs = new EngineCatalogStore(options.database, () =>
      options.changed(),
    )
    this.#overrides = new Map(
      options.overrides.map(({ id, ...settings }) => [id, settings]),
    )
    // Watch the pathname across atomic saves, removal and recreation, even
    // when the parent of a first-run configuration has not been created yet.
    watchFile(
      options.configPath,
      { persistent: false, interval: 500 },
      this.#fileChanged,
    )
  }

  #fileChanged = () => {
    void this.reload().catch((cause: unknown) => {
      if (
        !(cause instanceof ConfigurationError) &&
        !(
          cause instanceof Error &&
          "code" in cause &&
          ["EACCES", "EISDIR", "ENOTDIR", "EPERM"].includes(String(cause.code))
        )
      )
        throw cause
      this.#invalidFile = true
      this.#options.reportReloadError(cause)
      this.#options.changed()
    })
  }

  reload(): Promise<void> {
    const apply = async () => {
      if (this.#closed) return
      const settings = new Map(
        Object.entries((await this.#options.readSettings()) ?? {}),
      )
      if (this.#closed) return
      for (const [id, override] of this.#overrides) settings.set(id, override)
      const stored = new Set(
        listStoredExternalEngineIds(this.#options.database),
      )
      let changed = this.#invalidFile
      this.#invalidFile = false
      for (const id of new Set([
        ...settings.keys(),
        ...stored,
        ...this.#entries.keys(),
      ])) {
        const config = settings.get(id)
        const entry = this.#entries.get(id)
        if (entry && isDeepStrictEqual(config, entry.settings)) continue
        changed = true
        // A label edit only changes presentation and keeps running sessions alive.
        if (
          entry?.settings &&
          config &&
          entry.settings.protocol === config.protocol &&
          entry.settings.computer === config.computer &&
          entry.settings.command === config.command &&
          (entry.settings.enabled !== false) === (config.enabled !== false) &&
          isDeepStrictEqual(entry.settings.args ?? [], config.args ?? []) &&
          isDeepStrictEqual(entry.settings.env ?? {}, config.env ?? {})
        ) {
          entry.settings = config
          continue
        }
        // Another engine may have created its first session while a previous
        // entry was shutting down. Check again before fencing this service.
        const keepHistory =
          stored.has(id) || (!config && !!entry?.service.list().length)
        if (entry) {
          entry.available = false
          this.#catalogs.invalidate(id)
          this.#usageCache.invalidate(id)
          await entry.login?.flow.cancel()
          await entry.service.close()
          this.#entries.delete(id)
        }
        if (config || keepHistory) {
          const registered = this.#register(id, config)
          if (config && registered.available) {
            const cwd = this.#options.workspace
            const environment = await this.#environment(cwd, config)
            registered.fingerprint = () =>
              computeFingerprint(id, config, cwd, environment)
            this.#catalogs.hydrate(
              id,
              registered.fingerprint(),
              registered.adapter.capabilities,
            )
          }
          this.#entries.set(id, registered)
        }
      }
      if (changed) this.#options.changed()
    }
    this.#reloading = this.#reloading.then(apply, apply)
    return this.#reloading
  }

  async #environment(
    cwd: string,
    settings: AcpEngineSettings,
  ): Promise<NodeJS.ProcessEnv> {
    const shell = this.#options.shellEnv
    await shell.probe()
    const { env } = await shell.commandEnvironment(cwd)
    return { ...env, ...settings.env }
  }

  #register(
    id: string,
    settings: AcpEngineSettings | undefined,
  ): RegisteredEngine {
    const options = this.#options
    const assets = options.rolloutAssets
    // A reused settings key cannot transfer ownership of stored ACP sessions
    // to another protocol (or vice versa), even after removal and restart.
    const mismatch = options.database
      .prepare(
        "SELECT 1 FROM external_sessions WHERE engine_id=? AND json_extract(data,'$.binding.protocol') IS NOT ? LIMIT 1",
      )
      .get(id, settings?.protocol ?? null)
    const available =
      settings !== undefined && settings.enabled !== false && !mismatch
    const unavailable = async (): Promise<never> => {
      throw new EngineRegistryError(
        `Engine ${id} is not configured or enabled. Its observed history is still available.`,
      )
    }
    const adapter: EngineAdapter = available
      ? settings.protocol
        ? directAdapter(
            id,
            settings.protocol,
            async (cwd = options.workspace) => ({
              command: settings.command,
              cwd,
              args: engineLaunchArgs(settings),
              env: await this.#environment(cwd, settings),
            }),
            settings.computer === "always"
              ? directComputerOpener(options.openSessionMcp)
              : undefined,
          )
        : createAcpEngine({
            id,
            computer: settings.computer ?? "auto",
            automaticComputer: supportsAntigravityLogin(settings),
            elicit: (sessionId, params, signal, turn, serverName) =>
              options.elicitations.request(
                sessionId,
                serverName ?? settings.label,
                params,
                signal,
                turn,
              ),
            command: settings.command,
            ...(supportsAntigravityLogin(settings)
              ? {
                  authenticationRequiredHint:
                    "Open Settings → Engines and choose Sign in with Google for this Antigravity engine.",
                }
              : {}),
            cwd: options.workspace,
            args: engineLaunchArgs(settings),
            resolveEnvironment: (cwd) => this.#environment(cwd, settings),
            observeCatalog: (cwd, environment) => {
              const fingerprint = () =>
                computeFingerprint(id, settings, cwd, environment)
              const before = fingerprint()
              this.#catalogs.checkFingerprint(id, before)
              const generation = this.#catalogs.generation(id)
              return (result) => {
                if (
                  !this.#closed &&
                  this.#catalogs.generation(id) === generation &&
                  fingerprint() === before
                )
                  this.#catalogs.observe(id, before, result)
              }
            },
            onAuthenticationRequired: () => {
              const current = this.#entries.get(id)
              if (
                current?.available &&
                current.adapter === adapter &&
                !this.#closed
              ) {
                this.#catalogs.invalidate(id, "auth")
                this.#usageCache.invalidate(id)
              }
            },
            openSessionMcp: options.openSessionMcp,
            ...(assets
              ? { readAttachment: (source) => assets().read(source) }
              : {}),
          })
      : {
          id,
          capabilities: unavailableCapabilities,
          bind: unavailable,
          send: unavailable,
          cancel: unavailable,
          respondPermission: unavailable,
          subscribe: () => () => {},
          close: async () => {},
        }
    const service = createExternalSessionService({
      database: options.database,
      engine: adapter,
      ...(options.discardAssets
        ? { discardAssets: options.discardAssets }
        : {}),
      publish: (change) => {
        if (change.session || change.receipts) options.activityChanged?.()
        for (const listener of this.#streamListeners.get(change.sessionId) ??
          [])
          listener(change)
        if (change.session && options.summaryChanged) {
          const [summary] = externalSessionCatalog(
            options.database,
            change.sessionId,
          )
          if (summary) options.summaryChanged(summary)
        }
      },
      changed: options.changed,
      ...(options.sessionArchived ? { archived: options.sessionArchived } : {}),
      ...(options.completed ? { completed: options.completed } : {}),
      ...(options.attention ? { attention: options.attention } : {}),
      removed: (binding) => {
        this.#streamListeners.delete(binding.appSessionId)
        this.#entries.get(id)?.history.forget(binding.engineSessionId)
        options.sessionRemoved?.(binding.appSessionId)
      },
      ...(assets
        ? {
            openAttachment: (source) => assets().openRead(source),
            prepareAttachments: (
              id: string,
              requestId: string,
              attachments: readonly UserAttachment[],
            ) => assets().copyAttachments(id, requestId, attachments),
          }
        : {}),
    })
    return {
      adapter,
      available,
      service,
      history: new EngineHistory(
        adapter,
        service,
        supportsAntigravityLogin(settings)
          ? () => {
              const fingerprint = this.#entries.get(id)?.fingerprint
              if (fingerprint)
                this.#catalogs.checkFingerprint(id, fingerprint())
              return this.#catalogs.generation(id)
            }
          : undefined,
      ),
      settings,
    }
  }

  async resolveGoalReviewCommand(
    engineId: string,
    cwd: string,
  ): Promise<AcpCommand> {
    const entry = this.#availableEngine(engineId)
    const { settings } = entry
    if (!settings || settings.protocol || this.#closed)
      throw new EngineRegistryError("Goal review engine is unavailable.")
    const env = await this.#environment(cwd, settings)
    if (
      this.#closed ||
      !entry.available ||
      this.#entries.get(engineId) !== entry
    )
      throw new EngineRegistryError("Goal review engine changed during setup.")
    return {
      command: settings.command,
      args: engineLaunchArgs(settings),
      cwd,
      env,
    }
  }

  async discover(refresh = false) {
    if (!this.#discovery || (refresh && !this.#refreshingDiscovery)) {
      this.#refreshingDiscovery = refresh
      const scan = scanLocalEngines(
        this.#options.shellEnv,
        this.#options.workspace,
        refresh,
      )
      this.#discovery = scan
      try {
        await scan
      } finally {
        if (this.#discovery === scan) this.#refreshingDiscovery = false
      }
    }
    const candidates = await this.#discovery
    await this.#reloading
    const installed = await installedPackages(
      this.#packageRoot,
      this.#configuredSettings(),
    )
    return candidates(this.#entries, installed)
  }

  #configuredSettings() {
    return Array.from(this.#entries.values()).flatMap(({ settings }) =>
      settings ? [settings] : [],
    )
  }

  async registry() {
    const { entries } = await readRegistry(this.#shutdown.signal)
    return { entries }
  }

  async managePackage(change: PackageChange) {
    if (this.#installing)
      throw new EngineRegistryError("An engine installation is in progress.")
    // Same 20-minute ceiling as T3 for large archives and npm installs.
    const signal = AbortSignal.any([
      this.#shutdown.signal,
      AbortSignal.timeout(20 * 60_000),
    ])
    const install = async () => {
      const shell = this.#options.shellEnv
      await shell.probe()
      const { env } = await shell.commandEnvironment(this.#options.workspace)
      const path = env.PATH ?? ""
      await changePackage(
        this.#packageRoot,
        change,
        path,
        signal,
        async () => {
          await this.#reloading
          return [
            ...this.#configuredSettings(),
            ...Object.values((await this.#options.readSettings()) ?? {}),
          ]
        },
        async (template, command, home) => {
          const result = await this.#probeCommand(
            {
              command,
              args: [...template.args],
              cwd: home,
              env: {
                HOME: home,
                PATH: path,
                XDG_CONFIG_HOME: home,
                NO_COLOR: "1",
              },
            },
            signal,
          )
          if (!result.ok)
            throw new EngineRegistryError(
              `ACP v1 check failed: ${result.error}`,
            )
        },
      )
    }
    this.#installing = install()
    try {
      await this.#installing
      this.#options.changed()
      return await this.discover()
    } finally {
      this.#installing = undefined
    }
  }

  async probe(settings: AcpEngineSettings, signal?: AbortSignal) {
    const cwd = this.#options.workspace
    const env = await this.#environment(cwd, settings)
    return this.#probeCommand(
      { command: settings.command, args: engineLaunchArgs(settings), cwd, env },
      signal,
      settings.protocol,
    )
  }

  async #probeCommand(
    command: AcpCommand,
    signal?: AbortSignal,
    protocol?: DirectEngineProtocol,
  ): Promise<AcpProbeResult> {
    if (this.#closed)
      throw new EngineRegistryError("Engine registry is closed.")
    signal?.throwIfAborted()
    if (protocol && protocol !== "codex-app-server") {
      const adapter = directAdapter("probe", protocol, async () => command)
      this.#probes.add(adapter)
      const abort = () => void adapter.close()
      signal?.addEventListener("abort", abort, { once: true })
      try {
        const catalog = await adapter.probeCatalog?.()
        const name = engineTemplates.find(
          (item) => item.direct?.protocol === protocol,
        )?.label
        return {
          ok: true,
          protocol,
          stderr: "",
          agentInfo: {
            name: name ?? protocol,
            ...(catalog?.agentVersion && { version: catalog.agentVersion }),
          },
        }
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
          stderr: "",
        }
      } finally {
        signal?.removeEventListener("abort", abort)
        await adapter.close()
        this.#probes.delete(adapter)
      }
    }
    const handlers = {
      notification: () => {},
      request: async () => {
        throw new AcpRpcError(
          -32601,
          "No client methods available during probe",
        )
      },
      disconnected: () => {},
    }
    const connection = protocol
      ? new EngineStdioConnection(command, handlers, protocol)
      : new AcpStdioConnection(command, handlers)
    const abort = () => {
      void connection.close()
    }
    signal?.addEventListener("abort", abort, { once: true })
    this.#probes.add(connection)
    try {
      return connection instanceof AcpStdioConnection
        ? await probeAcpConnection(connection)
        : await probeCodexConnection(connection)
    } finally {
      signal?.removeEventListener("abort", abort)
      this.#probes.delete(connection)
    }
  }

  startLogin(
    engineId: string,
    loginId: string,
    owner: number,
  ): AntigravityLogin {
    const entry = this.#availableEngine(engineId)
    const settings = entry.settings
    if (!settings || !supportsAntigravityLogin(settings))
      throw new EngineRegistryError(
        "Google sign-in requires a configured Antigravity ACP command.",
      )
    if (entry.login?.owner === owner && entry.login.id === loginId)
      return entry.login.flow
    if (entry.login?.flow.active)
      throw new EngineRegistryError(
        "A sign-in is already in progress for this engine.",
      )
    const flow = new AntigravityLogin(
      async (signal) => {
        const probe = await this.probe(settings, signal)
        if (
          !probe.ok ||
          !("authMethods" in probe) ||
          probe.agentInfo?.name !== "Antigravity ACP Server" ||
          !probe.authMethods.some((method) => method.id === "oauth-personal")
        )
          throw new EngineSessionStateError(
            "The configured engine did not advertise Antigravity Google sign-in. Test the connection in Settings.",
          )
        const cwd = this.#options.workspace
        return {
          command: settings.command,
          args: [...(settings.args ?? [])],
          cwd,
          env: await this.#environment(cwd, settings),
        }
      },
      () => {
        if (
          this.#closed ||
          this.#entries.get(engineId) !== entry ||
          !entry.available
        )
          return
        this.#catalogs.invalidate(engineId)
        this.#usageCache.invalidate(engineId)
        void this.refreshCatalog(engineId, true).catch(
          this.#options.reportReloadError,
        )
      },
    )
    entry.login = { owner, id: loginId, flow }
    return flow
  }

  readUsage(
    engineId: string,
    refresh = false,
  ): Promise<ApiReadSubscriptionResponse> {
    const entry = this.#availableEngine(engineId)
    const { settings, adapter } = entry
    return this.#usageCache.get(
      engineId,
      () =>
        readEngineUsage({
          engineId,
          settings,
          adapter,
          cwd: this.#options.workspace,
          isActive: () =>
            !this.#closed &&
            this.#entries.get(engineId) === entry &&
            entry.available,
          resolveEnvironment: () =>
            settings
              ? this.#environment(this.#options.workspace, settings)
              : Promise.resolve({ ...process.env }),
        }),
      refresh,
    )
  }

  login(engineId: string, loginId: string, owner: number): AntigravityLogin {
    const login = this.#entries.get(engineId)?.login
    if (!login || login.owner !== owner || login.id !== loginId)
      throw new EngineRegistryError(
        "Sign-in is no longer available. Start sign-in again.",
      )
    return login.flow
  }

  engines(): readonly EngineDescriptor[] {
    return [
      {
        id: "yakitori",
        label: "Yakitori",
        kind: "native",
        available: true,
        capabilities: {
          resume: true,
          load: true,
          list: true,
          fork: true,
          steer: true,
          queue: true,
          subagents: true,
        },
      },
      ...[...this.#entries].map(([id, entry]) => {
        if (entry.available && entry.fingerprint)
          this.#catalogs.checkFingerprint(id, entry.fingerprint())
        return this.#descriptor(id, entry)
      }),
    ]
  }

  #descriptor(id: string, entry: RegisteredEngine): EngineDescriptor {
    const catalog = this.#catalogs.get(id)
    const template =
      entry.settings &&
      !entry.settings.protocol &&
      standardTemplate(entry.settings)
    const preferred =
      template &&
      [...this.#entries].find(
        ([, candidate]) =>
          candidate.available &&
          candidate.settings?.protocol &&
          standardTemplate(candidate.settings) === template,
      )
    return {
      id,
      label: entry.settings?.label ?? id,
      ...(preferred && { preferredEngineId: preferred[0] }),
      ...(this.#overrides.has(id) ? { source: "environment" as const } : {}),
      kind: entry.settings?.protocol ?? "acp",
      available: entry.available,
      ...(entry.available && this.#catalogs.requiresSignIn(id)
        ? { requiresSignIn: true as const }
        : {}),
      ...(supportsAntigravityLogin(entry.settings)
        ? { googleSignIn: true as const, clientPermissionModes: true as const }
        : {}),
      capabilities: {
        ...(catalog?.capabilities ?? entry.adapter.capabilities),
        queue: entry.available,
      },
      ...(catalog === undefined
        ? {}
        : {
            catalog: supportsAntigravityLogin(entry.settings)
              ? { ...catalog, controls: withClientBypassMode(catalog.controls) }
              : catalog,
          }),
    }
  }

  async create(
    input: EngineRpcParams["engineSession/create"],
    selection?: ExternalSessionCreate["selection"],
    approvalIntent?: ExternalSessionCreate["approvalIntent"],
  ): Promise<EngineSessionSnapshot> {
    if (input.projectId !== undefined && !isGeneratedProjectId(input.projectId))
      throw new EngineRegistryError("projectId must name an existing project.")
    const project =
      input.projectId === undefined
        ? undefined
        : await this.#options.projectStore.readProject(input.projectId)
    if (input.projectId !== undefined && !project)
      throw new EngineRegistryError("projectId must name an existing project.")
    let cwd: string
    try {
      cwd = await realpath(
        input.cwd ?? project?.roots[0] ?? this.#options.workspace,
      )
      if (!(await stat(cwd)).isDirectory())
        throw new EngineRegistryError("Working directory must be a directory.")
    } catch (error) {
      if (
        error instanceof Error &&
        "code" in error &&
        (error.code === "ENOENT" || error.code === "ENOTDIR")
      )
        throw new EngineRegistryError("Working directory does not exist.")
      throw error
    }
    const entry = this.#availableEngine(input.engineId)
    const session = await entry.service.create({
      cwd,
      ...(selection && { selection }),
      ...(approvalIntent && { approvalIntent }),
      ...(input.config === undefined ? {} : { config: input.config }),
      ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
      ...(input.title === undefined ? {} : { title: input.title }),
      ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
    })
    return this.read(session.id)
  }

  listHistory(engineId: string, cursor?: string, refresh?: boolean) {
    return this.#availableEngine(engineId).history.list(cursor, refresh)
  }

  async openHistory(
    engineId: string,
    historyId: string,
  ): Promise<EngineSessionSummary> {
    const id = await this.#availableEngine(engineId).history.open(historyId)
    const row = externalSessionCatalog(this.#options.database, id)[0]
    if (!row)
      throw new EngineRegistryError(
        "This conversation is no longer available in the workbench.",
      )
    return row
  }

  #availableEngine(engineId: string) {
    const entry = this.#entries.get(engineId)
    if (!entry?.available)
      throw new EngineRegistryError(
        `External engine is not configured: ${engineId}`,
      )
    return entry
  }

  async refreshCatalog(
    engineId: string,
    force = false,
    options?: { inspectEfforts: boolean },
  ): Promise<EngineDescriptor> {
    const entry = this.#availableEngine(engineId)
    const { adapter, fingerprint } = entry
    const catalog = this.#catalogs.get(engineId)
    const model = catalog?.controls.find(isAcpModelControl)
    // The GUI can defer discovery until the user changes a selector. An
    // explicit engine query must not borrow the current model's effort list.
    const inspect = options?.inspectEfforts === true
    const incomplete =
      inspect &&
      catalog &&
      model?.kind === "config" &&
      catalog.controls.some(isAcpEffortControl) &&
      model.options.some(
        ({ value }) => !Object.hasOwn(catalog.modelOptions, value),
      )
    const sweepModels = inspect || supportsAntigravityLogin(entry.settings)
    const probe = adapter.probeCatalog?.bind(adapter)
    if (fingerprint && probe)
      await this.#catalogs.refresh(
        engineId,
        fingerprint,
        () => probe({ sweepModels }),
        force || Boolean(incomplete),
        sweepModels,
      )
    return this.#descriptor(engineId, this.#availableEngine(engineId))
  }

  async fork({
    parentSessionId,
    requestId,
    throughSeq,
  }: EngineRpcParams["engineSession/fork"]) {
    const child = await this.#service(parentSessionId, true).forkAtTurn(
      parentSessionId,
      requestId,
      throughSeq,
    )
    return this.read(child.id)
  }

  async createSideChat({
    parentSessionId,
    requestId,
    throughSeq,
    config,
  }: EngineRpcParams["engineSession/createSideChat"]): Promise<EngineSessionSnapshot> {
    const created = await this.#service(parentSessionId, true).createSideChat(
      parentSessionId,
      requestId,
      throughSeq,
      config,
    )
    return this.read(created.id)
  }

  listSideChats(parentSessionId: string): readonly EngineSessionSummary[] {
    const service = this.#service(parentSessionId)
    return service.list(parentSessionId).map(({ id }) => service.summary(id))
  }

  promote(id: string): EngineSessionSnapshot {
    this.#service(id).promote(id)
    return this.read(id)
  }

  async delete(id: string, scope?: DeleteScope): Promise<{ deleted: boolean }> {
    return {
      deleted:
        this.hasSession(id) && (await this.#service(id).delete(id, scope)),
    }
  }

  list(): readonly EngineSessionSummary[] {
    return externalSessionCatalog(this.#options.database)
  }

  assetOwners(): readonly string[] {
    return this.#options.database
      .prepare("SELECT id FROM external_sessions")
      .all()
      .map((row) => String(row.id))
  }

  hasSession(id: string): boolean {
    return [...this.#entries.values()].some(({ service }) =>
      service.hasSession(id),
    )
  }

  computerOffered(session: EngineSessionSummary): boolean {
    return (
      this.#entries
        .get(session.engineId)
        ?.adapter.computerOffered?.(session.id) === true
    )
  }

  sessionSummary(id: string): EngineSessionSummary | undefined {
    for (const { service } of this.#entries.values()) {
      if (service.hasSession(id)) return service.summary(id)
    }
    return undefined
  }

  catalogChanged(id: string): void {
    this.#service(id).catalogChanged(id)
  }

  requestArchive(id: string): void {
    this.#service(id).requestArchive(id)
  }
  changes(id: string, afterSeq: number) {
    return this.#service(id).changes(id, afterSeq)
  }
  subscribe(id: string, listener: (change: EngineSessionChange) => void) {
    const cursor = this.#service(id).cursor(id)
    const listeners = this.#streamListeners.get(id) ?? new Set()
    listeners.add(listener)
    this.#streamListeners.set(id, listeners)
    return {
      cursor,
      close: () => {
        listeners.delete(listener)
        if (!listeners.size) this.#streamListeners.delete(id)
      },
    }
  }

  read(id: string): EngineSessionSnapshot {
    const service = this.#service(id)
    const snapshot = service.read(id)
    if (!snapshot)
      throw new EngineRegistryError(`External session was not found: ${id}`)
    const { inheritedContext } = snapshot.session
    return {
      ...snapshot,
      session: {
        ...service.summary(id),
        ...(inheritedContext === undefined ? {} : { inheritedContext }),
      },
    }
  }

  warm(id: string) {
    for (const { service, available } of this.#entries.values()) {
      if (available && service.hasSession(id)) {
        service.warm(id)
        break
      }
    }
    return {}
  }

  send(input: EngineRpcParams["engineSession/send"]) {
    return this.#service(input.sessionId, true).send(
      input.sessionId,
      {
        requestId: input.requestId,
        text: input.text,
        ...(input.content === undefined ? {} : { content: input.content }),
      },
      input.mode,
      input.creationRequestId,
    )
  }

  sendToTurn(
    input: Pick<
      EngineRpcParams["engineSession/send"],
      "sessionId" | "requestId" | "text" | "content"
    >,
    expectedTurnId?: string,
  ) {
    const { sessionId, ...prompt } = input
    return this.#service(sessionId, true).send(sessionId, prompt, {
      expectedTurnId,
    })
  }

  queue(input: EngineRpcParams["engineSession/queue"]) {
    return this.#service(input.sessionId, true).queue(input.sessionId, input)
  }

  cancel(input: EngineRpcParams["engineSession/cancel"]) {
    return this.#service(input.sessionId, true).cancel(
      input.sessionId,
      input.turnId,
    )
  }

  configure(input: EngineRpcParams["engineSession/configure"]) {
    return this.#service(input.sessionId, true).configure(
      input.sessionId,
      input.configId,
      input.value,
    )
  }

  respondPermission(input: EngineRpcParams["engineSession/respondPermission"]) {
    return this.#service(input.sessionId, true).respondPermission(
      input.sessionId,
      {
        requestId: input.requestId,
        optionId: input.optionId,
        ...(input.turnId === undefined ? {} : { turnId: input.turnId }),
      },
    )
  }

  acknowledgeRequest(
    input: EngineRpcParams["engineSession/acknowledgeRequest"],
  ) {
    return this.#service(input.sessionId, true).acknowledgeRequest(
      input.sessionId,
      input.requestId,
    )
  }

  async close(): Promise<void> {
    this.#closed = true
    this.#shutdown.abort()
    await this.#installing?.catch(() => {}) // The RPC owns the installation failure.
    this.#usageCache.invalidate()
    for (const id of this.#entries.keys())
      this.#catalogs.invalidate(id, "shutdown")
    unwatchFile(this.#options.configPath, this.#fileChanged)
    await this.#reloading.catch(() => {}) // a previously reported configuration error cannot prevent cleanup
    const results = await Promise.allSettled([
      ...[...this.#entries.values()].flatMap(({ login }) =>
        login ? [login.flow.cancel()] : [],
      ),
      ...[...this.#entries.values()].map(({ service }) => service.close()),
      ...[...this.#probes].map((connection) => connection.close()),
    ])
    const errors = results
      .filter(
        (result): result is PromiseRejectedResult =>
          result.status === "rejected",
      )
      .map((result) => result.reason)
    if (errors.length)
      throw new AggregateError(errors, "Could not close external engines.")
  }

  #service(id: string, requireAvailable = false): ExternalSessionService {
    for (const { service, available, adapter } of this.#entries.values()) {
      if (!service.hasSession(id)) continue
      if (requireAvailable && !available)
        throw new EngineRegistryError(
          `Engine ${adapter.id} is not configured. Its observed history is still available.`,
        )
      return service
    }
    throw new EngineRegistryError(`External session was not found: ${id}`)
  }
}
