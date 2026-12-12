import { describe, expect, it } from "vitest"
import {
  parseGoalVerdict,
  reviewPacket,
} from "../../src/runtime/extensions/goal-review.ts"
import {
  createDefaultTools,
  createToolRegistry,
} from "../../src/runtime/tools/registry.ts"

describe("user-owned goals", () => {
  it("keeps goal controls out of both direct calls and tool discovery, including restored allowlists", async () => {
    const registry = createToolRegistry(createDefaultTools())
    const names = ["get_goal", "create_goal", "update_goal"]
    for (const wireProtocol of ["meta_dispatch", "eager"] as const) {
      const plan = registry.finalize({
        enabledTrustedTools: new Set(names),
        customToolMode: "function",
        wireProtocol,
      })
      for (const name of names) {
        expect(plan.get(name)).toBeUndefined()
        expect(plan.search(name).map((tool) => tool.name)).not.toContain(name)
      }
      await plan.release()
    }
    await registry.dispose()
  })

  it("requires a reason and an explicit supported verdict", () => {
    expect(
      parseGoalVerdict('{"verdict":"blocked","reason":"Requires access"}'),
    ).toEqual({ verdict: "blocked", reason: "Requires access" })
    for (const bad of [
      "looks done",
      "null",
      '{"verdict":"complete","reason":" "}',
      '{"verdict":"approve","reason":"ok"}',
    ]) {
      expect(() => parseGoalVerdict(bad)).toThrow()
    }
  })

  it("includes real tool results and excludes hidden context and replay data", () => {
    const entry = { turnId: "t", createdAt: "2026-12-01T00:00:00.000Z" }
    const packet = reviewPacket(
      {
        id: "g",
        threadId: "s",
        objective: "Check status",
        status: "active",
        tokensUsed: 0,
        timeUsedSeconds: 0,
        createdAt: entry.createdAt,
        updatedAt: entry.createdAt,
      },
      [
        {
          ...entry,
          id: "d",
          item: {
            role: "developer",
            content: [{ type: "text", text: "hidden instructions" }],
          },
        },
        {
          ...entry,
          id: "u",
          item: {
            role: "user",
            content: [{ type: "text", text: "use the local copy" }],
          },
        },
        {
          ...entry,
          id: "a",
          providerMetadata: { private: "hidden metadata" },
          item: {
            role: "assistant",
            content: [
              {
                type: "tool_call",
                id: "call",
                name: "read_file",
                input: { path: "status" },
              },
              {
                type: "tool_call",
                id: "configure",
                name: "configure_model_sources",
                input: { api_key: "hidden key" },
              },
              {
                type: "tool_call",
                id: "thread",
                name: "use_tool",
                input: {
                  tool_name: "read_thread",
                  tool_input: { thread_id: "hidden session" },
                },
              },
            ],
          },
        },
        {
          ...entry,
          id: "r",
          item: {
            role: "tool",
            toolCallId: "call",
            content: [{ type: "text", text: "ready" }],
          },
        },
        {
          ...entry,
          id: "denied",
          item: {
            role: "tool",
            toolCallId: "configure",
            isError: true,
            content: [{ type: "text", text: "hidden config" }],
          },
        },
        {
          ...entry,
          id: "other-thread",
          item: {
            role: "tool",
            toolCallId: "thread",
            content: [{ type: "text", text: "hidden conversation" }],
          },
        },
      ],
      "Done",
    )
    expect(packet).toMatchObject({
      userMessages: ["use the local copy"],
      evidence: [
        { name: "read_file", input: { path: "status" }, result: "ready" },
        { name: "configure_model_sources", error: true },
        { name: "use_tool", error: false },
      ],
      response: "Done",
    })
    expect(JSON.stringify(packet)).not.toContain("hidden")
  })
})
