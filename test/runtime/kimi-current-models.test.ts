import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest"
import type { ModelRequest } from "../../src/runtime/models/model.ts"
import { createConfiguredProvider } from "../../src/server/configured-provider.ts"
import { pngImageBase64 } from "../fixtures/images.ts"

afterEach(() => vi.unstubAllGlobals())

function configured(model: string, service: "moonshot" | "kimi-code") {
  const bodies: string[] = []
  const fetchFn: typeof fetch = async (_url, init) => {
    if (typeof init?.body !== "string")
      throw new Error("Expected serialized SDK JSON")
    bodies.push(init.body)
    return new Response(null, { status: 400 })
  }
  vi.stubGlobal("fetch", fetchFn)
  const provider = createConfiguredProvider(
    "renamed-account",
    {
      name: "Renamed account",
      service,
      baseURL:
        service === "moonshot"
          ? "https://api.moonshot.ai/v1"
          : "https://api.kimi.com/coding",
      wireApi:
        service === "moonshot" ? "openai_responses" : "anthropic_messages",
      models: [{ id: model }],
    },
    "test-no-network",
  )
  const session = provider.startTurn({ maxAttempts: 1 })
  onTestFinished(async () => {
    await session.close()
    await provider.close?.()
  })
  const target = {
    provider: "renamed-account",
    model,
    instructionProfileId: "default",
  }
  const send = (system = "") =>
    Array.fromAsync(
      session.stream({
        target,
        system: [{ id: "base", revision: "1", text: system }],
        messages: [
          {
            role: "user",
            content: [
              { type: "image", mediaType: "image/png", data: pngImageBase64 },
            ],
          },
        ],
        tools: [],
        toolWireProtocol: "eager",
      }),
    )
  return { bodies, session, target, send }
}

describe("Kimi API and Code model routing", () => {
  it("enforces the 20 MB API image budget before sending", async () => {
    const { send, bodies } = configured("kimi-k3.1-pro", "moonshot")
    const events = await send("a".repeat(20_000_000))
    expect(bodies).toEqual([])
    expect(events.at(-1)).toMatchObject({
      type: "failure",
      failure: { kind: "invalid_request", stage: "request_build" },
    })
    expect(JSON.stringify(events)).toContain("20 MB")
  })

  it.each([
    "kimi-k3.1-pro-latest",
    "k3.1-pro",
  ])("does not broaden exact API IDs to %s", async (model) => {
    const { send, bodies } = configured(model, "moonshot")
    const events = await send()
    expect(bodies).toEqual([])
    expect(events.at(-1)).toMatchObject({
      type: "failure",
      failure: { kind: "invalid_request", stage: "request_build" },
    })
    expect(JSON.stringify(events)).toContain("exact public API model ID")
  })

  it.each([
    "effort",
    "native",
  ])("rejects disabled thinking via %s before preparing assets", async (mode) => {
    const { target, session, bodies } = configured("k3.1-pro", "kimi-code")
    let reads = 0
    const request: ModelRequest = {
      target: mode === "effort" ? { ...target, effort: "off" } : target,
      system: [],
      tools: [],
      toolWireProtocol: "eager",
      messages: [
        {
          role: "user",
          content: [
            {
              type: "image",
              mediaType: "image/png",
              file: { rolloutId: "rollout_test", path: "source.png" },
              sizeBytes: 0,
            },
          ],
        },
      ],
      assets: {
        read: async () => {
          reads += 1
          throw new Error("must reject before asset preparation")
        },
      },
      ...(mode === "native"
        ? {
            providerOptions: {
              provider: target.provider,
              wireApi: "anthropic_messages" as const,
              body: { thinking: { type: "disabled" } },
            },
          }
        : {}),
    }
    const events = await Array.fromAsync(session.stream(request))
    expect(reads).toBe(0)
    expect(bodies).toEqual([])
    expect(events.at(-1)).toMatchObject({
      type: "failure",
      failure: { kind: "invalid_request", stage: "request_build" },
    })
  })

  it("does not impose the Moonshot image request budget on Code", async () => {
    const { send, bodies } = configured("k3.1-pro", "kimi-code")
    await send("a".repeat(20_000_000))
    expect(bodies).toHaveLength(1)
    expect(Buffer.byteLength(bodies[0] ?? "")).toBeGreaterThan(20_000_000)
  })
})
