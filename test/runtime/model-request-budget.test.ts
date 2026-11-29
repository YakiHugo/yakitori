import { describe, expect, it } from "vitest"
import type { ModelRequest } from "../../src/runtime/models/model.ts"
import {
  estimateHistoryTokens,
  estimateModelRequestBudget,
} from "../../src/runtime/models/model-request-budget.ts"

describe("complete model request budgeting", () => {
  it("includes hosted tools and structured output controls in the prepared budget", () => {
    const base = requestWithImage("high")
    const plain = estimateModelRequestBudget(base)
    const extended = estimateModelRequestBudget({
      ...base,
      providerOptions: {
        provider: base.target.provider,
        wireApi: "openai_responses",
        body: {
          tools: [{ type: "web_search", description: "x".repeat(4_000) }],
        },
      },
      outputFormat: {
        type: "json_schema",
        name: "answer",
        schema: { description: "x".repeat(4_000) },
      },
    })
    expect(extended.toolTokens - plain.toolTokens).toBeGreaterThanOrEqual(1_000)
    expect(
      extended.envelopeTokens - plain.envelopeTokens,
    ).toBeGreaterThanOrEqual(1_000)
  })
  it("counts user PDF content bytes without charging base64 transport bytes", () => {
    const document = {
      type: "document" as const,
      name: "report.pdf",
      mediaType: "application/pdf" as const,
      sizeBytes: 8_000,
      file: { rolloutId: "rollout_user", path: "attachments/report.pdf" },
    }
    const message = { role: "user" as const, content: [document] }
    const hydrated = { ...message, content: [{ ...document, data: "" }] }
    const largeTransport = {
      ...message,
      content: [{ ...document, data: "A".repeat(100_000) }],
    }
    expect(estimateHistoryTokens([message])).toBeGreaterThanOrEqual(2_000)
    expect(estimateHistoryTokens([hydrated])).toBe(
      estimateHistoryTokens([largeTransport]),
    )
    const smaller = { ...message, content: [{ ...document, sizeBytes: 4_000 }] }
    expect(
      estimateHistoryTokens([message]) - estimateHistoryTokens([smaller]),
    ).toBe(1_000)
    const request = { ...requestWithImage("high"), messages: [message] }
    expect(estimateModelRequestBudget(request).messageTokens).toBe(
      estimateHistoryTokens([message]),
    )
  })

  it("estimates newly added images without counting their base64 transport bytes", () => {
    const message = {
      role: "user" as const,
      content: [
        { type: "text" as const, text: "inspect" },
        {
          type: "image" as const,
          mediaType: "image/png" as const,
          data: "AAAA",
        },
      ],
    }
    const largeTransport = {
      ...message,
      content: message.content.map((block) =>
        block.type === "image"
          ? {
              ...block,
              data: "AAAA".repeat(100_000),
            }
          : block,
      ),
    }
    expect(estimateHistoryTokens([message])).toBeGreaterThanOrEqual(2_000)
    expect(estimateHistoryTokens([largeTransport])).toBe(
      estimateHistoryTokens([message]),
    )
  })
  it("counts system, tools, output reserve, and detail-aware images", () => {
    const high = estimateModelRequestBudget({
      ...requestWithImage("high"),
      target: {
        ...requestWithImage("high").target,
        provider: "openai",
        model: "gpt-6-sol",
      },
    })
    const original = estimateModelRequestBudget({
      ...requestWithImage("original"),
      target: {
        ...requestWithImage("original").target,
        provider: "openai",
        model: "gpt-6-sol",
      },
    })

    expect(high.envelopeTokens).toBeGreaterThan(0)
    expect(high.systemTokens).toBeGreaterThan(0)
    expect(high.messageTokens).toBeGreaterThan(0)
    expect(high.toolTokens).toBeGreaterThan(0)
    const expandedSystem = estimateModelRequestBudget({
      ...requestWithImage("high"),
      system: [
        { id: "base", revision: "2", text: "more instructions ".repeat(500) },
      ],
    })
    expect(expandedSystem.systemTokens).toBeGreaterThan(high.systemTokens)
    expect(high.imageTokens).toBe(2_000)
    expect(original.imageTokens).toBe(10_000)
    expect(original.outputReserveTokens).toBe(4_096)
    expect(original.requiredContextTokens).toBe(
      original.estimatedInputTokens + 4_096,
    )
  })

  it("reserves the explicit output budget without inferring a policy from the account ID", () => {
    const budget = estimateModelRequestBudget(requestWithImage("high"))
    expect(budget.outputReserveTokens).toBe(4_096)
    expect(budget.requiredContextTokens).toBe(
      budget.estimatedInputTokens + 4_096,
    )
  })

  it.each([
    "openai",
    "grok",
    "codex",
    "faux",
  ])("does not reserve an unspecified server output budget for %s", (provider) => {
    const base = { ...requestWithImage("high") }
    delete base.maxOutputTokens
    const budget = estimateModelRequestBudget({
      ...base,
      target: { ...base.target, provider },
    })
    expect(budget.outputReserveTokens).toBe(0)
    expect(budget.requiredContextTokens).toBe(budget.estimatedInputTokens)
  })

  it("does not charge native deferred definitions to the initial prompt", () => {
    const nativeRequest: ModelRequest = {
      ...requestWithImage("high"),
      toolWireProtocol: "openai_deferred",
      tools: [
        {
          name: "tool_search",
          description: "Search tools",
          inputSchema: { type: "object" },
          kind: "tool_search",
        },
        {
          name: "calendar__search_events",
          description: "A deliberately long deferred calendar definition",
          inputSchema: {
            type: "object",
            properties: { query: { type: "string" } },
          },
          deferLoading: true,
        },
      ],
    }
    const compatibleRequest: ModelRequest = {
      ...nativeRequest,
      target: { ...nativeRequest.target, provider: "xai" },
      toolWireProtocol: "eager",
    }

    const withoutDeferred = estimateModelRequestBudget({
      ...nativeRequest,
      tools: nativeRequest.tools.slice(0, 1),
    })
    const largerDeferred = estimateModelRequestBudget({
      ...nativeRequest,
      tools: nativeRequest.tools.map((tool) =>
        tool.deferLoading
          ? {
              ...tool,
              description: "expanded deferred definition ".repeat(500),
            }
          : tool,
      ),
    })
    expect(estimateModelRequestBudget(nativeRequest).toolTokens).toBe(
      withoutDeferred.toolTokens,
    )
    expect(largerDeferred.toolTokens).toBe(withoutDeferred.toolTokens)
    expect(
      estimateModelRequestBudget(compatibleRequest).toolTokens,
    ).toBeGreaterThan(estimateModelRequestBudget(nativeRequest).toolTokens)
  })
})

function requestWithImage(detail: "high" | "original"): ModelRequest {
  const png = Buffer.alloc(24)
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(png)
  png.writeUInt32BE(6_400, 16)
  png.writeUInt32BE(3_200, 20)
  return {
    target: {
      provider: "codex",
      model: "gpt-5.6-sol",
      instructionProfileId: "codex",
    },
    system: [{ id: "base", revision: "1", text: "base instructions" }],
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "inspect" },
          {
            type: "image",
            mediaType: "image/png",
            detail,
            data: png.toString("base64"),
          },
        ],
      },
    ],
    tools: [
      {
        name: "read_file",
        description: "Read a file",
        inputSchema: {
          type: "object",
          properties: { path: { type: "string" } },
        },
      },
    ],
    maxOutputTokens: 4_096,
    toolWireProtocol: "openai_deferred",
  }
}
