import { createHash } from "node:crypto"
import type { McpClient, McpToolDescription } from "./mcp-client.ts"
import type { McpServerConfig } from "./mcp-config.ts"

// A tool filter is applied by each registry, after discovery. Never put
// credentials or a process environment in the catalog or on the wire.
export function catalogFingerprint(config: McpServerConfig) {
  const environment =
    "command" in config
      ? { ...process.env, ...config.env }
      : [
          config.bearerTokenEnvVar,
          config.oauth?.clientSecretEnvVar,
          ...Object.values(config.envHttpHeaders ?? {}),
        ].map((key) => (key ? process.env[key] : undefined))
  return createHash("sha256")
    .update(
      JSON.stringify({
        ...config,
        enabledTools: undefined,
        disabledTools: undefined,
        environment,
      }),
    )
    .digest("hex")
}

type Catalog = Readonly<{
  identity: string
  tools: readonly McpToolDescription[]
  expiresAt: number
  protocolVersion?: string
}>

type BundledTools = (
  name: string,
  config: McpServerConfig,
) => Promise<readonly McpToolDescription[] | undefined>

// Application-owned descriptions only. There are no bound calls, approval
// decisions, resources or transports here. A changed command supersedes
// the previous snapshot for that name and working directory.
export class McpCatalog {
  readonly #local = new Map<string, Catalog>()
  readonly #bundled: BundledTools | undefined
  constructor(bundled?: BundledTools) {
    this.#bundled = bundled
  }

  async lookup(
    name: string,
    config: McpServerConfig,
  ): Promise<(Catalog & { isCurrent(): boolean }) | undefined> {
    if (!("command" in config)) return
    const identity = catalogFingerprint(config)
    const tools = await this.#bundled?.(name, config)
    if (tools)
      return {
        identity,
        tools,
        expiresAt: Infinity,
        isCurrent: () => identity === catalogFingerprint(config),
      }
    const key = JSON.stringify([name, config.cwd])
    const saved = this.#local.get(key)
    if (!saved || saved.identity !== identity) return
    if (Date.now() < saved.expiresAt)
      return {
        ...saved,
        isCurrent: () =>
          this.#local.get(key) === saved &&
          Date.now() < saved.expiresAt &&
          identity === catalogFingerprint(config),
      }
    this.#local.delete(key)
  }

  remember(
    name: string,
    config: McpServerConfig,
    client: McpClient,
    tools: readonly McpToolDescription[],
  ) {
    if (!("command" in config)) return
    const key = JSON.stringify([name, config.cwd])
    const expiresAt = client.catalogExpiresAt
    const { protocolVersion } = client.diagnostics
    if (
      !tools.length ||
      client.hasResources() ||
      expiresAt <= Date.now() ||
      !protocolVersion
    ) {
      this.#local.delete(key)
      return
    }
    this.#local.set(key, {
      identity: catalogFingerprint(config),
      tools,
      expiresAt,
      protocolVersion,
    })
  }

  invalidate(name: string, config: McpServerConfig) {
    if (!("command" in config)) return
    const key = JSON.stringify([name, config.cwd])
    if (this.#local.get(key)?.identity === catalogFingerprint(config))
      this.#local.delete(key)
  }
}
