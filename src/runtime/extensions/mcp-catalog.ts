import { createHash } from "node:crypto"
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
