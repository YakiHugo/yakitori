import { createHash } from "node:crypto"
import { accessSync, constants, statSync } from "node:fs"
import { homedir } from "node:os"
import { delimiter, join, resolve } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { isDeepStrictEqual } from "node:util"
import {
  acpModelDependencies,
  applyAcpCommands,
  applyAcpConfig,
  isAcpModelControl,
} from "../protocol/acp-config.ts"
import type {
  AcpEngineSettings,
  EngineCapabilities,
  EngineCatalog,
} from "../protocol/engine.ts"
import { catalogRefreshIntervalMs } from "../protocol/engine.ts"
import { supportsAntigravityLogin } from "./engines/acp/antigravity-login.ts"
import { AcpRpcError } from "./engines/acp/stdio.ts"
import {
  type EngineCatalogObservation,
  type EngineCatalogProbeResult,
  EngineNotReadyError,
} from "./engines/engine.ts"

export function computeFingerprint(
  id: string,
  settings: AcpEngineSettings,
  cwd: string,
  environment: NodeJS.ProcessEnv,
): string {
  const metadata = (path: string, executable = false) => {
    try {
      if (executable) accessSync(path, constants.X_OK)
      const info = statSync(path)
      return info.isFile() ? [path, info.size, info.mtimeMs] : ["not-file"]
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error)) throw error
      return [error.code]
    }
  }
  const command = settings.command
  const candidates = /[/\\]/.test(command)
    ? [resolve(cwd, command)]
    : (environment.PATH ?? "/usr/bin:/bin")
        .split(delimiter)
        .map((dir) => resolve(cwd, dir, command))
  let binary: unknown[] = ["unresolved"]
  for (const path of candidates) {
    binary = metadata(path, true)
    if (binary.length === 3) break
  }
  const credentials = supportsAntigravityLogin(settings)
    ? metadata(
        join(environment.HOME || homedir(), ".gemini", "oauth_creds.json"),
      )
    : undefined
  return createHash("sha256")
    .update(
      JSON.stringify([
        id,
        command,
        ...(settings.protocol ? [settings.protocol] : []),
        settings.args ?? [],
        Object.entries(settings.env ?? {}).sort(),
        binary,
        credentials,
      ]),
    )
    .digest("hex")
}

type Entry = { fingerprint: string; catalog: EngineCatalog }

export class EngineCatalogStore {
  #entries = new Map<string, Entry>()
  #generations = new Map<string, number>()
  #fingerprints = new Map<string, string>()
  #failedColdProbes = new Map<string, number>()
  // A rejection is evidence for this launch environment only, not durable
  // account state. Absence of a rejection does not establish sign-in.
  #requiresSignIn = new Set<string>()
  #inflight = new Map<string, { generation: number; promise: Promise<void> }>()

  readonly #database: DatabaseSync
  readonly #changed: () => void

  constructor(database: DatabaseSync, changed: () => void) {
    this.#database = database
    this.#changed = changed
  }

  generation(id: string) {
    return this.#generations.get(id) ?? 0
  }

  get(id: string) {
    return this.#entries.get(id)?.catalog
  }

  hydrate(id: string, fingerprint: string, capabilities: EngineCapabilities) {
    const stored = this.#database
      .prepare(
        "SELECT fingerprint,data FROM external_engine_catalogs WHERE engine_id=?",
      )
      .get(id)
    if (stored) {
      this.#entries.set(id, {
        fingerprint: String(stored.fingerprint),
        catalog: JSON.parse(String(stored.data)) as EngineCatalog,
      })
      this.checkFingerprint(id, fingerprint)
      return
    }
    this.checkFingerprint(id, fingerprint)
    const events = this.#database
      .prepare(`
      SELECT data FROM external_events WHERE session_id=(
        SELECT id FROM external_sessions s WHERE engine_id=? AND EXISTS(
          SELECT 1 FROM external_events e WHERE e.session_id=s.id
            AND json_extract(e.data,'$.event.update.sessionUpdate')='session_initialized'
        ) ORDER BY updated_at DESC LIMIT 1
      ) AND json_extract(data,'$.event.update.sessionUpdate') IN (
        'session_initialized','config_option_update','current_model_update','current_mode_update','available_commands_update'
      ) ORDER BY seq
    `)
      .all(id)
    if (!events.length) return
    let controls: EngineCatalog["controls"] = []
    let commands: EngineCatalog["commands"] = []
    const modelOptions: Record<string, EngineCatalog["controls"]> =
      Object.create(null)
    let updatedAt = 0
    for (const row of events) {
      const {
        event: { update },
        createdAt,
      } = JSON.parse(String(row.data)) as {
        event: { update: Record<string, unknown> }
        createdAt: number
      }
      controls = applyAcpConfig(controls, update)
      commands = applyAcpCommands(commands, update)
      const model = controls.find(isAcpModelControl)
      if (model) modelOptions[model.value] = acpModelDependencies(controls)
      updatedAt = createdAt
    }
    this.#save(id, fingerprint, {
      status: "stale",
      updatedAt,
      controls,
      commands,
      modelOptions,
      capabilities,
    })
  }

  requiresSignIn(id: string) {
    return this.#requiresSignIn.has(id)
  }

  invalidate(id: string, reason: "changed" | "auth" | "shutdown" = "changed") {
    this.#generations.set(id, this.generation(id) + 1)
    if (reason !== "shutdown") this.#markStale(id, reason === "auth")
  }

  #markStale(id: string, requiresSignIn: boolean) {
    const changed = this.requiresSignIn(id) !== requiresSignIn
    if (requiresSignIn) this.#requiresSignIn.add(id)
    else this.#requiresSignIn.delete(id)
    const entry = this.#entries.get(id)
    if (entry?.catalog.status === "ready")
      this.#save(id, entry.fingerprint, { ...entry.catalog, status: "stale" })
    else if (changed) this.#changed()
  }

  checkFingerprint(id: string, fingerprint: string) {
    const previous = this.#fingerprints.get(id)
    if (previous === fingerprint) return
    this.#fingerprints.set(id, fingerprint)
    const entry = this.#entries.get(id)
    if (
      (previous !== undefined && previous !== fingerprint) ||
      (entry && entry.fingerprint !== fingerprint)
    )
      this.invalidate(id)
  }

  observe(id: string, fingerprint: string, result: EngineCatalogObservation) {
    const entry = this.#entries.get(id)
    const prior =
      entry?.fingerprint === fingerprint &&
      (result.agentVersion === undefined ||
        result.agentVersion === entry.catalog.agentVersion)
        ? entry.catalog
        : undefined
    const controls = result.controls ?? prior?.controls ?? []
    const model = controls.find(isAcpModelControl)
    const modelOptions = Object.fromEntries(
      Object.entries({
        ...prior?.modelOptions,
        ...result.modelOptions,
      }).filter(([id]) => model?.options.some(({ value }) => value === id)),
    )
    this.#save(id, fingerprint, {
      ...result,
      controls,
      ...(result.agentVersion === undefined && prior?.agentVersion !== undefined
        ? { agentVersion: prior.agentVersion }
        : {}),
      status: "ready",
      updatedAt: Date.now(),
      modelOptions,
      commands: result.commands ?? prior?.commands ?? [],
    })
  }

  refresh(
    id: string,
    fingerprint: () => string,
    probe: () => Promise<EngineCatalogProbeResult>,
    force: boolean,
    expensive: boolean,
  ) {
    const before = fingerprint()
    this.checkFingerprint(id, before)
    const pending = this.#inflight.get(id)
    if (pending?.generation === this.generation(id)) return pending.promise
    const existing = this.get(id)
    if (
      !force &&
      expensive &&
      this.#failedColdProbes.get(id) === this.generation(id)
    )
      return Promise.resolve()
    if (
      !force &&
      existing &&
      (expensive
        ? existing.controls.length > 0 ||
          existing.commands.length > 0 ||
          existing.status === "ready"
        : existing.status === "ready" &&
          Date.now() - existing.updatedAt < catalogRefreshIntervalMs)
    )
      return Promise.resolve()
    const generation = this.generation(id)
    const current = () =>
      this.generation(id) === generation && fingerprint() === before
    const baseline = this.get(id)
    const promise = probe()
      .then(
        (result) => {
          // A newer live session owns the current controls even when the
          // discovery process runs against the same engine fingerprint.
          if (current() && this.get(id) === baseline)
            this.observe(id, before, result)
        },
        (error: unknown) => {
          if (!current()) return
          if (expensive && !(error instanceof EngineNotReadyError))
            this.#failedColdProbes.set(id, generation)
          if (this.get(id) === baseline)
            this.#markStale(
              id,
              this.requiresSignIn(id) ||
                (error instanceof AcpRpcError && error.code === -32000),
            )
          throw error
        },
      )
      .finally(() => {
        if (this.#inflight.get(id)?.promise === promise)
          this.#inflight.delete(id)
      })
    this.#inflight.set(id, { generation, promise })
    return promise
  }

  #save(id: string, fingerprint: string, catalog: EngineCatalog) {
    const previous = this.#entries.get(id)?.catalog
    this.#database
      .prepare(`
      INSERT INTO external_engine_catalogs VALUES(?,?,?,?)
      ON CONFLICT(engine_id) DO UPDATE SET fingerprint=excluded.fingerprint, updated_at=excluded.updated_at, data=excluded.data
    `)
      .run(id, fingerprint, catalog.updatedAt, JSON.stringify(catalog))
    if (catalog.status === "ready") this.#requiresSignIn.delete(id)
    this.#entries.set(id, { fingerprint, catalog })
    if (
      !previous ||
      !isDeepStrictEqual(
        { ...previous, updatedAt: 0 },
        { ...catalog, updatedAt: 0 },
      )
    )
      this.#changed()
  }
}
