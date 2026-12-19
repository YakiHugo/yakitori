import { randomUUID } from "node:crypto"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type {
  ApiConfiguredProvider,
  ConfiguredModel,
} from "../../protocol/providers.ts"
import type { UsagePricingStatus, UsageSourceId } from "../../protocol/usage.ts"
import { providerServiceForEndpoint } from "../../runtime/models/provider-services.ts"
import bundled from "./default-model-pricing.json" with { type: "json" }
import type { UsageRecordEvent } from "./records.ts"

type Rates = NonNullable<ConfiguredModel["pricing"]>
type PriceTable = Readonly<{ updatedAt: string; models: Record<string, Rates> }>
const priceSheetUrl =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json"
const freshnessMs = 14 * 86_400_000

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
function amount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
}
function validRates(value: unknown): value is Rates {
  return (
    record(value) &&
    amount(value.inputPerMillion) &&
    amount(value.outputPerMillion) &&
    (value.cacheReadPerMillion === undefined ||
      amount(value.cacheReadPerMillion)) &&
    (value.cacheWritePerMillion === undefined ||
      amount(value.cacheWritePerMillion))
  )
}
function table(value: unknown): value is PriceTable {
  return (
    record(value) &&
    typeof value.updatedAt === "string" &&
    Number.isFinite(Date.parse(value.updatedAt)) &&
    record(value.models) &&
    Object.keys(value.models).length > 0 &&
    Object.values(value.models).every(validRates)
  )
}

export class PricingStore {
  private readonly directory: string
  private readonly fetchFn: typeof fetch
  private readonly now: () => number
  private cached?: Promise<PriceTable | undefined>
  constructor(
    directory: string,
    fetchFn: typeof fetch = fetch,
    now: () => number = Date.now,
  ) {
    this.directory = directory
    this.fetchFn = fetchFn
    this.now = now
  }
  private async load(): Promise<PriceTable | undefined> {
    try {
      const parsed: unknown = JSON.parse(
        await readFile(
          join(this.directory, "usage-pricing-cache.json"),
          "utf8",
        ),
      )
      return table(parsed) ? parsed : undefined
    } catch (error) {
      if (
        error instanceof SyntaxError ||
        (error instanceof Error && "code" in error && error.code === "ENOENT")
      )
        return undefined
      throw error
    }
  }
  async refresh(): Promise<UsagePricingStatus> {
    // Only the public sheet is requested. The timeout also covers the response body.
    const response = await this.fetchFn(priceSheetUrl, {
      signal: AbortSignal.timeout(10_000),
    })
    if (!response.ok)
      throw new Error(`Price sheet request failed (HTTP ${response.status}).`)
    const sheet: unknown = await response.json()
    if (!record(sheet)) throw new Error("Invalid public price sheet.")
    const models: Record<string, Rates> = Object.create(null)
    for (const [id, row] of Object.entries(sheet)) {
      if (id === "sample_spec" || !record(row)) continue
      const input = row.input_cost_per_token
      const output = row.output_cost_per_token
      const read = row.cache_read_input_token_cost
      const write = row.cache_creation_input_token_cost
      if (
        !amount(input) ||
        !amount(output) ||
        (read !== undefined && !amount(read)) ||
        (write !== undefined && !amount(write))
      )
        continue
      const rates = {
        inputPerMillion: input * 1_000_000,
        outputPerMillion: output * 1_000_000,
        ...(read === undefined
          ? {}
          : { cacheReadPerMillion: read * 1_000_000 }),
        ...(write === undefined
          ? {}
          : { cacheWritePerMillion: write * 1_000_000 }),
      }
      if (validRates(rates)) models[id] = rates
    }
    if (!Object.keys(models).length)
      throw new Error("Price sheet contains no usable token prices.")
    const updatedAt = new Date(this.now()).toISOString()
    const snapshot: PriceTable = { updatedAt, models }
    await mkdir(this.directory, { recursive: true })
    const path = join(this.directory, "usage-pricing-cache.json")
    const temporary = `${path}.${randomUUID()}.tmp`
    try {
      await writeFile(temporary, JSON.stringify(snapshot), { mode: 0o600 })
      await rename(temporary, path)
      this.cached = Promise.resolve(snapshot)
    } finally {
      await rm(temporary, { force: true })
    }
    return { updatedAt, source: "remote", stale: false, unknownModels: [] }
  }
  async prices(accounts: readonly ApiConfiguredProvider[]) {
    this.cached ??= this.load()
    const remote = await this.cached
    return PricingStore.#sheet(accounts, remote, this.now())
  }
  // Offline export analysis must not read the user's accounts or cache.
  static bundled() {
    return PricingStore.#sheet([], undefined, Date.now())
  }
  static #sheet(
    accounts: readonly ApiConfiguredProvider[],
    remote: PriceTable | undefined,
    now: number,
  ) {
    const current = remote ?? bundled
    const status: UsagePricingStatus = {
      source: remote ? "remote" : "bundled",
      updatedAt: current.updatedAt,
      stale: now - Date.parse(current.updatedAt) > freshnessMs,
      unknownModels: [],
    }
    const configured = accountPrices(accounts)
    const refreshed = remote && new RateIndex(Object.entries(remote.models))
    const resolved = new Map<string, Rates | undefined>()
    return {
      status,
      estimate(event: UsageRecordEvent, source: UsageSourceId) {
        if (event.unmetered) return { cost: undefined, savings: undefined }
        if (event.inputTokens + event.outputTokens === 0)
          return { cost: event.reportedCostUsd ?? 0, savings: 0 }
        const { provider, model } = event
        const key = JSON.stringify([source, provider, model])
        if (!resolved.has(key)) {
          const find = (id: string) =>
            configured(source, provider, id) ??
            refreshed?.find(provider, id) ??
            bundledRates.find(provider, id)
          let rates = find(model)
          if (!rates) {
            const base = model.replace(effortSuffix, "")
            if (base !== model) rates = find(base)
          }
          resolved.set(key, rates)
        }
        const rates = resolved.get(key)
        const read = event.cacheReadInputTokens
        const write = event.cacheWriteInputTokens
        if (
          !rates ||
          (read > 0 && rates.cacheReadPerMillion === undefined) ||
          (write > 0 && rates.cacheWritePerMillion === undefined)
        ) {
          return {
            cost: event.reportedCostUsd,
            savings: read + write === 0 ? 0 : undefined,
          }
        }
        const cached =
          read * (rates.cacheReadPerMillion ?? 0) +
          write * (rates.cacheWritePerMillion ?? 0)
        const uncached = Math.max(0, event.inputTokens - read - write)
        return {
          cost:
            event.reportedCostUsd ??
            (uncached * rates.inputPerMillion +
              cached +
              event.outputTokens * rates.outputPerMillion) /
              1_000_000,
          savings:
            ((read + write) * rates.inputPerMillion - cached) / 1_000_000,
        }
      },
    }
  }
}

function sameRates(a: Rates, b: Rates) {
  return (
    a.inputPerMillion === b.inputPerMillion &&
    a.outputPerMillion === b.outputPerMillion &&
    a.cacheReadPerMillion === b.cacheReadPerMillion &&
    a.cacheWritePerMillion === b.cacheWritePerMillion
  )
}

function accountPrices(accounts: readonly ApiConfiguredProvider[]) {
  const byId = new Map<string, RateIndex>()
  const byService = new Map<string, RateIndex[]>()
  for (const { id, configuration, catalog } of accounts) {
    const index = new RateIndex(
      [...(catalog?.models ?? []), ...configuration.models].flatMap(
        ({ id, pricing }): [string, Rates][] =>
          pricing ? [[id, pricing]] : [],
      ),
    )
    byId.set(id, index)
    // A creation preset can identify a service only at that service's endpoint.
    // Reusing a vendor's template on a relay doesn't make its rates portable.
    const service =
      configuration.service && configuration.service !== "generic"
        ? configuration.service
        : configuration.preset
    if (!service) continue
    const serviceId =
      configuration.service === "codex"
        ? "codex"
        : providerServiceForEndpoint({ ...configuration, service })?.id
    if (serviceId) {
      const group = byService.get(serviceId) ?? []
      group.push(index)
      byService.set(serviceId, group)
    }
  }
  return (source: UsageSourceId, provider: string, model: string) => {
    // ACP records carry the engine ID in the provider field.
    if (source.startsWith("acp:")) return
    const direct = byId.get(provider)?.find(provider, model)
    if (direct || source === "yakitori") return direct
    // Antigravity and Gemini CLI both record "google" for the Gemini service.
    const group = byService.get(provider === "google" ? "gemini" : provider)
    let agreed: Rates | undefined
    for (const index of group ?? []) {
      const rates = index.find(provider, model)
      if (!rates) continue
      if (agreed && !sameRates(agreed, rates)) return
      agreed = rates
    }
    return agreed
  }
}

const date = String.raw`-(?:\d{8}|\d{4}-\d{2}-\d{2})`
const effort = "-(?:low|medium|high|xhigh|max|minimal)"
// Transcripts can place the effort on either side of the release date.
const dateSuffix = new RegExp(`${date}(?=(?:${effort})?$)`, "i")
const effortSuffix = new RegExp(`${effort}(?=(?:${date})?$)`, "i")
function canonical(id: string): string {
  return id
    .toLowerCase()
    .replace(dateSuffix, "")
    .replace(/(?<=\d)\.(?=\d)/g, "-")
}
class RateIndex {
  private readonly exact: Map<string, Rates>
  private readonly aliases = new Map<string, Rates>()
  private readonly qualified = new Map<string, string | null>()
  constructor(entries: [string, Rates][]) {
    this.exact = new Map(entries)
    for (const [id, rates] of this.exact) {
      const key = canonical(id)
      // Prefer an undated base over a sibling release with the same alias.
      if (!this.aliases.has(key) || !dateSuffix.test(id))
        this.aliases.set(key, rates)
      // Public tables sometimes only publish a vendor-qualified ID, while
      // transcripts record the bare model. Do not guess across two vendors.
      const bare = key.replace(vendorPrefix, "")
      if (bare !== key) {
        const prior = this.qualified.get(bare)
        this.qualified.set(
          bare,
          prior === undefined || prior === key ? key : null,
        )
      }
    }
  }
  find(provider: string, model: string): Rates | undefined {
    const bare = model.replace(vendorPrefix, "")
    const candidates = [
      model.includes("/") ? model : `${provider}/${model}`,
      model,
      bare,
    ]
    for (const id of candidates) {
      const rates = this.exact.get(id)
      if (rates) return rates
    }
    for (const id of candidates) {
      const rates = this.aliases.get(canonical(id))
      if (rates) return rates
    }
    if (model.includes("/")) return
    const qualified = this.qualified.get(canonical(bare))
    return qualified ? this.aliases.get(qualified) : undefined
  }
}
const vendorPrefix = /^(?:openai|anthropic|google|gemini|vertex_ai)\//i
const bundledRates = new RateIndex(Object.entries(bundled.models))
