import { dirname, isAbsolute, join, resolve } from "node:path"
import type {
  ApiRateLimitBucket,
  ApiReadSubscriptionResponse,
  ApiSubscriptionSummary,
} from "../../protocol/application.ts"
import type { AcpEngineSettings } from "../../protocol/engine.ts"
import { LoginRequiredError } from "../../runtime/models/login-required.ts"
import {
  defaultCodexAuthPath,
  resolveCodexAccessToken,
} from "../../runtime/providers/codex-credentials.ts"
import { readCodexUsage } from "../../runtime/providers/codex-usage.ts"
import {
  defaultGrokCredentialsPath,
  resolveGrokCredentials,
} from "../../runtime/providers/grok-credentials.ts"
import {
  parseGrokUsage,
  readGrokUsage,
} from "../../runtime/providers/grok-usage.ts"
import { AcpChildProcess } from "./acp/child-process.ts"
import { AcpRpcError } from "./acp/stdio.ts"
import type { EngineAdapter } from "./engine.ts"

const AGY_USAGE_TIMEOUT_MS = 15_000
const CODEX_APP_SERVER_TIMEOUT_MS = 12_000
const MAX_STDOUT_BYTES = 256 * 1024
const MAX_STDERR_BYTES = 16 * 1024

export type EngineUsageKind = "antigravity" | "codex" | "grok"

export function detectEngineUsageKind(
  settings: AcpEngineSettings | undefined,
): EngineUsageKind | undefined {
  if (!settings || settings.enabled === false) return undefined
  if (
    /(?:^|[/\\])agy(?:\.exe)?$/i.test(settings.command) &&
    (settings.args ?? []).includes("acp")
  )
    return "antigravity"
  if (/(?:^|[/\\])grok(?:\.exe)?$/i.test(settings.command)) return "grok"
  if (/(?:^|[/\\])codex(?:-acp)?(?:\.exe)?$/i.test(settings.command))
    return "codex"
  return undefined
}

export async function readEngineUsage(input: {
  readonly engineId: string
  readonly settings: AcpEngineSettings | undefined
  readonly adapter?: EngineAdapter
  readonly cwd: string
  readonly resolveEnvironment: () => Promise<NodeJS.ProcessEnv>
  readonly isActive?: () => boolean
  readonly fetchFn?: typeof fetch
}): Promise<ApiReadSubscriptionResponse> {
  const displayName = input.settings?.label ?? input.engineId
  const base: ApiSubscriptionSummary = {
    provider: input.engineId,
    engineId: input.engineId,
    source: "engine",
    displayName,
    availability: "available",
    usage: { status: "unavailable", reason: "not_supported" },
  }
  const kind = detectEngineUsageKind(input.settings)
  if (!kind || !input.settings) {
    return { subscription: base, fetchedAt: Date.now() }
  }
  const isActive = input.isActive ?? (() => true)
  if (kind === "grok") {
    return readGrokEngineUsage({
      base,
      ...(input.adapter ? { adapter: input.adapter } : {}),
      cwd: input.cwd,
      resolveEnvironment: input.resolveEnvironment,
      isActive,
      ...(input.fetchFn ? { fetchFn: input.fetchFn } : {}),
    })
  }
  const env = await input.resolveEnvironment()
  if (!isActive()) {
    return {
      subscription: {
        ...base,
        usage: { status: "unavailable", reason: "temporarily_unavailable" },
      },
      fetchedAt: Date.now(),
    }
  }
  if (kind === "antigravity") {
    return readAntigravityEngineUsage({
      base,
      command: input.settings.command,
      cwd: input.cwd,
      env,
    })
  }
  return readCodexEngineUsage({
    base,
    command: input.settings.command,
    cwd: input.cwd,
    env,
    isActive,
    ...(input.fetchFn ? { fetchFn: input.fetchFn } : {}),
  })
}

async function readAntigravityEngineUsage(input: {
  readonly base: ApiSubscriptionSummary
  readonly command: string
  readonly cwd: string
  readonly env: NodeJS.ProcessEnv
}): Promise<ApiReadSubscriptionResponse> {
  // Invoke the unmodified `agy usage --json` CLI subcommand and let `agy` own
  // its credentials, matching Antigravity's documented CLI contract and ToS.
  const result = await runJsonSubprocess({
    command: input.command,
    args: ["usage", "--json"],
    cwd: input.cwd,
    env: input.env,
    timeoutMs: AGY_USAGE_TIMEOUT_MS,
  })
  const fetchedAt = Date.now()
  if (result.exitCode === 0) {
    const parsed = parseAntigravityUsage(result.stdout)
    if (parsed !== undefined) {
      return {
        subscription: {
          ...input.base,
          credentialKind: "oauth",
          usage: { status: "available", buckets: parsed },
        },
        fetchedAt,
      }
    }
    return {
      subscription: {
        ...input.base,
        usage: { status: "unavailable", reason: "temporarily_unavailable" },
      },
      fetchedAt,
    }
  }
  const diagnostics = `${result.stderr}\n${result.stdout}`
  if (/please sign in|not signed in|authentication required/i.test(diagnostics)) {
    return {
      subscription: {
        ...input.base,
        availability: "requires_login",
        credentialKind: "oauth",
        usage: { status: "unavailable", reason: "not_supported" },
      },
      fetchedAt,
    }
  }
  if (
    /unexpected argument ["']?usage["']?|unknown (?:sub)?command.*usage|gemini_api_key|api key/i.test(
      diagnostics,
    )
  ) {
    return {
      subscription: {
        ...input.base,
        usage: { status: "unavailable", reason: "not_supported" },
      },
      fetchedAt,
    }
  }
  return {
    subscription: {
      ...input.base,
      usage: { status: "unavailable", reason: "temporarily_unavailable" },
    },
    fetchedAt,
  }
}

export function parseAntigravityUsage(
  stdout: string,
): readonly ApiRateLimitBucket[] | undefined {
  const trimmed = stdout.trim()
  if (!trimmed) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return undefined
  }
  if (!isRecord(parsed) || parsed.status !== "SUCCESS") return undefined
  const command = isRecord(parsed.command) ? parsed.command : undefined
  if (command?.name !== "usage") return undefined
  const data = isRecord(command.data) ? command.data : undefined
  if (!data || !Array.isArray(data.groups)) return undefined

  const buckets: ApiRateLimitBucket[] = []
  for (const entry of data.groups) {
    if (!isRecord(entry) || !Array.isArray(entry.buckets)) continue
    const groupName = nonEmptyString(entry.name)
    for (const bucket of entry.buckets) {
      if (!isRecord(bucket)) continue
      const fraction = bucket.remaining_fraction
      if (typeof fraction !== "number" || !Number.isFinite(fraction)) continue
      const remaining = Math.min(1, Math.max(0, fraction))
      // Round away IEEE-754 subtraction noise so `100 - usedPercent` rounds identically to `remaining * 100`.
      const usedPercent = Math.min(
        100,
        Math.max(0, Number(((1 - remaining) * 100).toFixed(6))),
      )
      const windowLabel = formatAntigravityWindow(
        nonEmptyString(bucket.window),
        nonEmptyString(bucket.name),
      )
      const resetsAt = parsePositiveIsoTimestamp(bucket.reset_time)
      buckets.push({
        name: groupName ? `${groupName} · ${windowLabel}` : windowLabel,
        usedPercent,
        window: windowLabel,
        ...(groupName === undefined ? {} : { group: groupName }),
        ...(resetsAt === undefined ? {} : { resetsAt }),
      })
    }
  }
  return buckets
}

function formatAntigravityWindow(
  window: string | undefined,
  bucketName: string | undefined,
): string {
  const normalized = window?.toLowerCase()
  if (normalized === "weekly") return "Weekly"
  if (normalized === "5h") return "5-hour"
  if (normalized) return window as string
  if (bucketName) {
    const cleaned = bucketName.replace(/\s*limit\s*remaining$/i, "").trim()
    if (cleaned) return cleaned
  }
  return "Quota"
}

async function readGrokEngineUsage(input: {
  readonly base: ApiSubscriptionSummary
  readonly adapter?: EngineAdapter
  readonly cwd: string
  readonly resolveEnvironment: () => Promise<NodeJS.ProcessEnv>
  readonly isActive: () => boolean
  readonly fetchFn?: typeof fetch
}): Promise<ApiReadSubscriptionResponse> {
  if (input.adapter?.requestExtension) {
    try {
      const response = await input.adapter.requestExtension("x.ai/billing", {})
      if (response !== undefined) {
        const snapshot = parseGrokUsage(response)
        if (snapshot.buckets.length > 0 || snapshot.plan !== undefined) {
          return {
            subscription: {
              ...input.base,
              credentialKind: "oauth",
              ...(snapshot.plan === undefined ? {} : { plan: snapshot.plan }),
              usage: { status: "available", buckets: snapshot.buckets },
            },
            fetchedAt: Date.now(),
          }
        }
      }
    } catch (error) {
      if (
        error instanceof AcpRpcError &&
        (error.code === -32000 ||
          /authentication required|grok login/i.test(error.message))
      ) {
        return {
          subscription: {
            ...input.base,
            availability: "requires_login",
            credentialKind: "oauth",
            usage: { status: "unavailable", reason: "not_supported" },
          },
          fetchedAt: Date.now(),
        }
      }
      // Fall through to the local CLI credentials reader when the live
      // extension fails or isn't implemented by a custom wrapper.
    }
  }

  if (!input.isActive()) {
    return {
      subscription: {
        ...input.base,
        credentialKind: "oauth",
        usage: { status: "unavailable", reason: "temporarily_unavailable" },
      },
      fetchedAt: Date.now(),
    }
  }

  try {
    const env = await input.resolveEnvironment()
    const path = resolveEngineGrokCredentialsPath(env, input.cwd)
    const credentials = await resolveGrokCredentials({ path })
    const snapshot = await readGrokUsage({
      resolveCredentials: async () => credentials,
      ...(input.fetchFn ? { fetchFn: input.fetchFn } : {}),
    })
    return {
      subscription: {
        ...input.base,
        credentialKind: "oauth",
        ...(snapshot.plan === undefined ? {} : { plan: snapshot.plan }),
        usage: { status: "available", buckets: snapshot.buckets },
      },
      fetchedAt: Date.now(),
    }
  } catch (error) {
    if (error instanceof LoginRequiredError) {
      return {
        subscription: {
          ...input.base,
          availability: "requires_login",
          credentialKind: "oauth",
          usage: { status: "unavailable", reason: "not_supported" },
        },
        fetchedAt: Date.now(),
      }
    }
    return {
      subscription: {
        ...input.base,
        credentialKind: "oauth",
        usage: { status: "unavailable", reason: "temporarily_unavailable" },
      },
      fetchedAt: Date.now(),
    }
  }
}

async function readCodexEngineUsage(input: {
  readonly base: ApiSubscriptionSummary
  readonly command: string
  readonly cwd: string
  readonly env: NodeJS.ProcessEnv
  readonly isActive: () => boolean
  readonly fetchFn?: typeof fetch
}): Promise<ApiReadSubscriptionResponse> {
  for (const candidate of codexAppServerCommands(input.command)) {
    if (!input.isActive()) break
    const appServerResult = await readCodexAppServerRateLimits({
      command: candidate,
      cwd: input.cwd,
      env: input.env,
    })
    if (appServerResult.status === "ok") {
      return {
        subscription: {
          ...input.base,
          credentialKind: "oauth",
          ...(appServerResult.plan === undefined
            ? {}
            : { plan: appServerResult.plan }),
          usage: { status: "available", buckets: appServerResult.buckets },
        },
        fetchedAt: Date.now(),
      }
    }
    if (appServerResult.status === "requires_login") {
      return {
        subscription: {
          ...input.base,
          availability: "requires_login",
          credentialKind: "oauth",
          usage: { status: "unavailable", reason: "not_supported" },
        },
        fetchedAt: Date.now(),
      }
    }
  }

  if (!input.isActive()) {
    return {
      subscription: {
        ...input.base,
        credentialKind: "oauth",
        usage: { status: "unavailable", reason: "temporarily_unavailable" },
      },
      fetchedAt: Date.now(),
    }
  }

  try {
    const authPath = resolveEngineCodexAuthPath(input.env, input.cwd)
    const token = await resolveCodexAccessToken({
      path: authPath,
      ...(input.fetchFn ? { fetchFn: input.fetchFn } : {}),
    })
    const snapshot = await readCodexUsage({
      resolveAccessToken: async () => token,
      ...(input.fetchFn ? { fetchFn: input.fetchFn } : {}),
    })
    return {
      subscription: {
        ...input.base,
        credentialKind: "oauth",
        ...(snapshot.plan === undefined ? {} : { plan: snapshot.plan }),
        usage: { status: "available", buckets: snapshot.buckets },
      },
      fetchedAt: Date.now(),
    }
  } catch (error) {
    if (error instanceof LoginRequiredError) {
      return {
        subscription: {
          ...input.base,
          availability: "requires_login",
          credentialKind: "oauth",
          usage: { status: "unavailable", reason: "not_supported" },
        },
        fetchedAt: Date.now(),
      }
    }
    return {
      subscription: {
        ...input.base,
        credentialKind: "oauth",
        usage: { status: "unavailable", reason: "temporarily_unavailable" },
      },
      fetchedAt: Date.now(),
    }
  }
}

function resolveEngineHome(
  env: NodeJS.ProcessEnv,
  cwd: string,
): string | undefined {
  const home = nonEmptyString(env.HOME) ?? nonEmptyString(env.USERPROFILE)
  return home ? resolve(cwd, home) : undefined
}

function resolveEngineGrokCredentialsPath(
  env: NodeJS.ProcessEnv,
  cwd: string,
): string {
  const explicit = nonEmptyString(env.GROK_CREDENTIALS)
  if (explicit) return resolve(cwd, explicit)
  const home = resolveEngineHome(env, cwd)
  return home ? join(home, ".grok", "auth.json") : defaultGrokCredentialsPath()
}

function resolveEngineCodexAuthPath(
  env: NodeJS.ProcessEnv,
  cwd: string,
): string {
  const explicitHome = nonEmptyString(env.CODEX_HOME)
  if (explicitHome) return join(resolve(cwd, explicitHome), "auth.json")
  const home = resolveEngineHome(env, cwd)
  return home ? join(home, ".codex", "auth.json") : defaultCodexAuthPath()
}

function codexAppServerCommands(configuredCommand: string): readonly string[] {
  if (/(?:^|[/\\])codex(?:\.exe)?$/i.test(configuredCommand)) {
    return [configuredCommand]
  }
  const binary = process.platform === "win32" ? "codex.exe" : "codex"
  if (isAbsolute(configuredCommand)) {
    const sibling = join(dirname(configuredCommand), binary)
    return sibling === binary ? [binary] : [sibling, binary]
  }
  return [binary]
}

type CodexAppServerProbeResult =
  | Readonly<{
      status: "ok"
      plan?: string
      buckets: readonly ApiRateLimitBucket[]
    }>
  | Readonly<{ status: "requires_login" }>
  | Readonly<{ status: "fallback" }>

async function readCodexAppServerRateLimits(input: {
  readonly command: string
  readonly cwd: string
  readonly env: NodeJS.ProcessEnv
}): Promise<CodexAppServerProbeResult> {
  let child: AcpChildProcess
  try {
    child = new AcpChildProcess({
      command: input.command,
      args: ["app-server"],
      cwd: input.cwd,
      env: input.env,
    })
  } catch {
    return { status: "fallback" }
  }
  try {
    const response = await new Promise<CodexAppServerProbeResult>((resolve) => {
      let settled = false
      const finish = (outcome: CodexAppServerProbeResult) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(outcome)
      }
      const timer = setTimeout(
        () => finish({ status: "fallback" }),
        CODEX_APP_SERVER_TIMEOUT_MS,
      )
      timer.unref()
      const proc = child.process
      proc.stderr.resume()
      proc.once("error", () => finish({ status: "fallback" }))
      proc.stdin.on("error", () => finish({ status: "fallback" }))
      // Wait for `close` rather than `exit` so buffered final stdout lines are drained first.
      proc.once("close", () => finish({ status: "fallback" }))
      let buffer = ""
      let receivedBytes = 0
      proc.stdout.setEncoding("utf8")
      proc.stdout.on("data", (chunk: string) => {
        if (settled) return
        receivedBytes += Buffer.byteLength(chunk, "utf8")
        if (receivedBytes > MAX_STDOUT_BYTES) {
          finish({ status: "fallback" })
          return
        }
        buffer += chunk
        let newline = buffer.indexOf("\n")
        while (newline !== -1 && !settled) {
          const line = buffer.slice(0, newline).trim()
          buffer = buffer.slice(newline + 1)
          if (line) {
            let message: unknown
            try {
              message = JSON.parse(line)
            } catch {
              message = undefined
            }
            if (isRecord(message)) {
              if (message.id === 1) {
                if ("error" in message) {
                  finish({ status: "fallback" })
                  return
                }
                proc.stdin.write(
                  `${JSON.stringify({ jsonrpc: "2.0", method: "initialized" })}\n`,
                )
                proc.stdin.write(
                  `${JSON.stringify({
                    jsonrpc: "2.0",
                    id: 2,
                    method: "account/rateLimits/read",
                    params: null,
                  })}\n`,
                )
              } else if (message.id === 2) {
                if (isRecord(message.error)) {
                  const text = nonEmptyString(message.error.message) ?? ""
                  if (/sign in|login|auth|unauthenticated/i.test(text)) {
                    finish({ status: "requires_login" })
                  } else {
                    finish({ status: "fallback" })
                  }
                  return
                }
                const parsed = parseCodexAppServerRateLimits(message.result)
                finish(
                  parsed &&
                    (parsed.buckets.length > 0 || parsed.plan !== undefined)
                    ? {
                        status: "ok",
                        ...(parsed.plan === undefined
                          ? {}
                          : { plan: parsed.plan }),
                        buckets: parsed.buckets,
                      }
                    : { status: "fallback" },
                )
                return
              }
            }
          }
          newline = buffer.indexOf("\n")
        }
      })
      proc.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { clientInfo: { name: "yakitori", version: "0.0.0" } },
        })}\n`,
      )
    })
    return response
  } finally {
    await child.close()
  }
}

export function parseCodexAppServerRateLimits(value: unknown):
  | Readonly<{
      plan?: string
      buckets: readonly ApiRateLimitBucket[]
    }>
  | undefined {
  if (!isRecord(value)) return undefined
  const byId = isRecord(value.rateLimitsByLimitId)
    ? value.rateLimitsByLimitId
    : undefined
  const primarySnapshot =
    (byId && isRecord(byId.codex) ? byId.codex : undefined) ??
    (isRecord(value.rateLimits) ? value.rateLimits : undefined)
  if (!primarySnapshot) return undefined

  const plan = nonEmptyString(primarySnapshot.planType)
  const buckets: ApiRateLimitBucket[] = [
    ...extractCodexAppServerBuckets(primarySnapshot, "Codex"),
  ]
  if (byId) {
    for (const [id, entry] of Object.entries(byId)) {
      if (id === "codex" || !isRecord(entry)) continue
      const label = nonEmptyString(entry.limitName) ?? id
      buckets.push(...extractCodexAppServerBuckets(entry, label, label))
    }
  }
  return {
    ...(plan === undefined ? {} : { plan }),
    buckets,
  }
}

function extractCodexAppServerBuckets(
  snapshot: Record<string, unknown>,
  label: string,
  group?: string,
): ApiRateLimitBucket[] {
  const planType = nonEmptyString(snapshot.planType)?.toLowerCase()
  const isMonthly = planType === "free" || planType === "go"
  const result: ApiRateLimitBucket[] = []
  const positions = [
    [snapshot.primary, isMonthly ? 30 * 24 * 60 : 5 * 60],
    [snapshot.secondary, 7 * 24 * 60],
  ] as const
  for (const [window, fallbackMins] of positions) {
    if (!isRecord(window)) continue
    const usedPercent = window.usedPercent
    if (
      typeof usedPercent !== "number" ||
      !Number.isFinite(usedPercent) ||
      usedPercent < 0
    )
      continue
    const mins =
      typeof window.windowDurationMins === "number" &&
      Number.isFinite(window.windowDurationMins) &&
      window.windowDurationMins > 0
        ? window.windowDurationMins
        : fallbackMins
    const shortWindow = formatMinutesWindow(mins)
    const resetsAt = epochSecondsToMs(window.resetsAt)
    result.push({
      name: `${label} · ${shortWindow === "Weekly" ? "Weekly limit" : `${shortWindow} limit`}`,
      usedPercent: Math.min(100, usedPercent),
      window: shortWindow,
      ...(group === undefined ? {} : { group }),
      ...(resetsAt === undefined ? {} : { resetsAt }),
    })
  }
  const individual = isRecord(snapshot.individualLimit)
    ? snapshot.individualLimit
    : undefined
  if (
    individual &&
    typeof individual.remainingPercent === "number" &&
    Number.isFinite(individual.remainingPercent)
  ) {
    const resetsAt = epochSecondsToMs(individual.resetsAt)
    result.push({
      name: `${label} · Monthly credit limit`,
      usedPercent: Math.min(100, Math.max(0, 100 - individual.remainingPercent)),
      window: "Monthly",
      ...(group === undefined ? {} : { group }),
      ...(resetsAt === undefined ? {} : { resetsAt }),
    })
  }
  return result
}

function formatMinutesWindow(mins: number): string {
  if (mins >= 30 * 24 * 60) return "Monthly"
  const days = mins / (24 * 60)
  if (Number.isInteger(days) && days >= 1)
    return days === 7 ? "Weekly" : `${days}-day`
  const hours = mins / 60
  if (Number.isInteger(hours) && hours >= 1) return `${hours}-hour`
  return `${Math.max(1, Math.round(mins))}-minute`
}

async function runJsonSubprocess(input: {
  readonly command: string
  readonly args: string[]
  readonly cwd: string
  readonly env: NodeJS.ProcessEnv
  readonly timeoutMs: number
}): Promise<
  Readonly<{
    exitCode: number | null
    stdout: string
    stderr: string
  }>
> {
  let child: AcpChildProcess
  try {
    child = new AcpChildProcess({
      command: input.command,
      args: input.args,
      cwd: input.cwd,
      env: input.env,
    })
  } catch (error) {
    return {
      exitCode: null,
      stdout: "",
      stderr: error instanceof Error ? error.message : String(error),
    }
  }
  try {
    return await new Promise((resolve) => {
      let settled = false
      let stdout = ""
      let stderr = ""
      let stdoutBytes = 0
      let stderrBytes = 0
      const finish = (exitCode: number | null) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve({ exitCode, stdout, stderr })
      }
      const timer = setTimeout(() => finish(null), input.timeoutMs)
      timer.unref()
      const proc = child.process
      proc.stdin.end()
      proc.stdout.setEncoding("utf8")
      proc.stderr.setEncoding("utf8")
      proc.stdout.on("data", (chunk: string) => {
        if (settled || stdoutBytes >= MAX_STDOUT_BYTES) return
        stdoutBytes += Buffer.byteLength(chunk, "utf8")
        stdout += chunk
      })
      proc.stderr.on("data", (chunk: string) => {
        if (settled || stderrBytes >= MAX_STDERR_BYTES) return
        stderrBytes += Buffer.byteLength(chunk, "utf8")
        stderr += chunk
      })
      proc.once("error", (error) => {
        stderr += error.message
        finish(null)
      })
      proc.once("close", (code) => finish(code))
    })
  } finally {
    await child.close()
  }
}

function parsePositiveIsoTimestamp(value: unknown): number | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined
  const ms = Date.parse(value)
  return Number.isFinite(ms) && ms > 0 ? ms : undefined
}

function epochSecondsToMs(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0)
    return undefined
  const ms = value * 1_000
  return Number.isFinite(new Date(ms).getTime()) ? ms : undefined
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed === "" ? undefined : trimmed
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
