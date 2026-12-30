import { expect, it } from "vitest"
import { resolveProviderBackend } from "../../src/runtime/models/provider-backend.ts"
import { requireProviderConfiguration } from "../../src/server/provider-configuration.ts"

it.each([
  { service: "openai", baseURL: "https://api.openai.com/proxy/v1" },
  { service: "openai", baseURL: "https://api.openai.com/v1//" },
  { service: "generic", baseURL: "https://api.openai.com/v1" },
])("keeps an unconfirmed protocol or endpoint generic: %j", (endpoint) => {
  const configuration = requireProviderConfiguration({
    ...endpoint,
    name: "OpenAI",
    preset: "openai",
    wireApi: "openai_responses",
    authentication: "none",
    models: [],
  })
  const backend = resolveProviderBackend(configuration)
  expect(backend.serviceId).toBeUndefined()
  expect(backend.catalogProvider).toBeUndefined()
  expect(backend.capabilities).toEqual({
    nativePdf: false,
    tools: { supportsCustomTools: false },
  })
})

it.each([
  {
    service: "codex",
    baseURL: "https://chatgpt.com/backend-api/codex",
    wireApi: "openai_chat_completions",
  },
  {
    service: "codex",
    baseURL: "https://relay.example/backend-api/codex",
    wireApi: "openai_responses",
  },
  {
    service: "anthropic",
    baseURL: "https://api.anthropic.com",
    wireApi: "openai_responses",
  },
  {
    service: "moonshot",
    baseURL: "https://api.moonshot.ai/v1",
    wireApi: "openai_chat_completions",
  },
] as const)("does not grant features or vendor profiles to a mismatched endpoint: %j", (configuration) => {
  const backend = resolveProviderBackend(configuration)
  expect(backend.serviceId).toBeUndefined()
  expect(backend.capabilities).toEqual({
    nativePdf: false,
    tools: { supportsCustomTools: false },
  })
  expect(backend.responseProfile.id).toBe("openai")
  expect(backend.anthropicProfile.id).toBe("generic")
  expect(backend.chatDialect.id).toBe("generic")
})

const cliConfiguration = {
  name: "CLI account",
  service: "xai",
  wireApi: "openai_responses",
  baseURL: "https://api.x.ai/v1",
  authentication: "grok_cli",
  credentialPath: "/credentials/auth.json",
  credentialOwner: "fixture-owner",
  models: [],
} as const

it.each([
  { service: "kimi-code" },
  { service: "generic" },
  { authentication: "codex_cli" },
  { wireApi: "openai_chat_completions" },
  { baseURL: "https://relay.example/v1" },
  { baseURL: "https://api.x.ai/another/v1" },
])("rejects a CLI identity that contradicts its backend: %j", (override) => {
  expect(() =>
    requireProviderConfiguration({ ...cliConfiguration, ...override }),
  ).toThrow("matching service, documented endpoint and protocol")
})

it("rejects Codex service configuration without its CLI credential source", () => {
  expect(() =>
    requireProviderConfiguration({
      ...cliConfiguration,
      service: "codex",
      authentication: "stored",
      baseURL: "https://chatgpt.com/backend-api/codex",
    }),
  ).toThrow("Codex service requires CLI authentication")
})
