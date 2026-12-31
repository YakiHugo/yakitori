import { providerServices } from "../../src/runtime/models/provider-services.ts"

// Keep both test runners in sync with new provider presets. The SDKs and
// Claude CLI can also read credentials independently of Yakitori's presets.
export const excludedProviderEnvironmentKeys = [
  ...providerServices.flatMap(({ envKey }) => (envKey ? [envKey] : [])),
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_CUSTOM_HEADERS",
  "ANTHROPIC_WEBHOOK_SIGNING_KEY",
  "OPENAI_ADMIN_KEY",
  "OPENAI_CUSTOM_HEADERS",
  "OPENAI_WEBHOOK_SECRET",
  "YAKITORI_PROVIDER",
  "YAKITORI_MODEL",
  "YAKITORI_FAUX_SCENARIO",
] as const
