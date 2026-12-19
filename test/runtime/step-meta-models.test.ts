import { afterEach, expect, it, vi } from "vitest"
import { createChatCompletionsProvider } from "../../src/runtime/providers/chat-completions-provider.ts"
import type { ModelRequest } from "../../src/runtime/models/model.ts"
import { createConfiguredProvider } from "../../src/server/configured-provider.ts"
import { discoverProviderModels } from "../../src/server/provider-model-discovery.ts"

afterEach(() => vi.restoreAllMocks())

const stepConfiguration = {
  name: "Personal",
  service: "stepfun",
  baseURL: "https://api.stepfun.ai/v1",
  wireApi: "openai_chat_completions" as const,
  models: [],
}
const metaConfiguration = {
  ...stepConfiguration,
  service: "meta",
  baseURL: "https://api.meta.ai/v1",
}
function catalog(data: unknown[]) {
  return vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(new Response(JSON.stringify({ data })))
}

it("does not treat a missing Step model-list endpoint as account availability", async () => {
  vi.spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(null, { status: 404 }),
  )
  await expect(
    discoverProviderModels(stepConfiguration, "unused"),
  ).rejects.toThrow("HTTP 404")
})

it.each([
  "muse-spark-1.3-contributor",
  "muse-spark-1.2-contributor",
])("does not discover, route or send %s without a data-training consent flow", async (model) => {
  const fetch = catalog([{ id: model }, { id: "muse-spark-1.2" }])
  expect(
    (await discoverProviderModels(metaConfiguration, "unused")).map(
      (entry) => entry.id,
    ),
  ).toEqual(["muse-spark-1.2"])
  const provider = createConfiguredProvider(
    "personal",
    {
      ...metaConfiguration,
      // Even a saved enable switch is not informed data-sharing consent.
      models: [{ id: model, visible: true }],
    },
    "unused",
  )
  expect(await provider.models.listModels({ includeHidden: true })).toEqual([])
  expect(() =>
    provider.models.resolve({ provider: "personal", model }),
  ).toThrow("not configured")
  fetch.mockClear()
  const request: ModelRequest = {
    target: { provider: "personal", model, instructionProfileId: "default" },
    system: [],
    messages: [
      { role: "user", content: [{ type: "text", text: "Private code" }] },
    ],
    tools: [],
    toolWireProtocol: "eager",
  }
  const events = await Array.fromAsync(
    createChatCompletionsProvider({
      apiKey: "unused",
      model,
      baseURL: metaConfiguration.baseURL,
      flavor: "meta",
    })(request),
  )
  expect(events.at(-1)).toMatchObject({
    type: "failure",
    failure: {
      kind: "invalid_request",
      stage: "request_build",
      message: expect.stringContaining(
        "train on prompts, code, files and responses",
      ),
    },
  })
  expect(fetch).not.toHaveBeenCalled()
})
