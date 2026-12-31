import { describe, expect, it } from "vitest"
import type { SessionPermissionEvent } from "../../src/protocol/permissions.ts"
import type { HookRunner } from "../../src/runtime/extensions/hooks.ts"
import { createPermissionGate } from "../../src/runtime/permission-gate.ts"
import { executeToolCalls } from "../../src/runtime/tool-execution.ts"
import { createToolExecutionGate } from "../../src/runtime/tool-execution-gate.ts"
import {
  createDefaultTools,
  createToolRegistry,
  plainToolName,
  type RuntimeTool,
} from "../../src/runtime/tools/registry.ts"
import { createVisibleFileObservations } from "../../src/runtime/tools/visible-file-observations.ts"
import { createWebSearchTool } from "../../src/runtime/tools/web-search.ts"
import { createXSearchTool } from "../../src/runtime/tools/x-search.ts"

function executionScope() {
  return {
    historyOutputBudget: { maxBytes: 12000, maxLines: 2000 },
    documentReading: { nativePdf: false, images: false },
    threadId: "thread_1",
    rolloutId: "rollout_1",
    turnId: "turn_1",
    workspaceRoot: "/workspace",
    signal: new AbortController().signal,
    permissionGate: createPermissionGate(),
    recordToolStarted: async () => {},
    recordNestedToolResult: async () => {},
    publishPermissionEvent: () => {},
    permissionTimeoutMs: 5_000,
    approvalPolicy: "auto_file_tools" as const,
    rolloutAssets: undefined,
    visibleFileObservations: createVisibleFileObservations(),
    toolExecutionGate: createToolExecutionGate(),
    reportOperationalFailure: (cause: unknown) => {
      throw cause
    },
  }
}

describe("tool execution dispatch and concurrency contracts", () => {
  it("keeps search queries local in non-interactive deny mode even on an auto-approving host", async () => {
    const sent: string[] = []
    const registry = createToolRegistry([
      createWebSearchTool({
        async provider(query) {
          sent.push(query)
          return { ok: true, text: "result" }
        },
      }),
      createXSearchTool({
        async search({ query }) {
          sent.push(query)
          return { ok: true, summary: "result", urls: [] }
        },
      }),
    ])
    const toolPlan = registry.finalize({
      enabledTrustedTools: new Set(registry.trustedToolNames()),
      customToolMode: "function",
      wireProtocol: "eager",
    })
    try {
      const results = await Array.fromAsync(
        executeToolCalls({
          ...executionScope(),
          toolPlan,
          approvalPolicy: "always_approve",
          nonInteractiveApprovalMode: "noninteractive-deny",
          calls: ["web_search", "x_search"].map((name) => ({
            type: "tool_call" as const,
            id: `call_${name}`,
            name,
            input: { query: `private ${name} data` },
          })),
        }),
      )
      expect(sent).toEqual([])
      expect(results.map(({ result }) => result)).toMatchObject([
        { ok: false, code: "permission_denied" },
        { ok: false, code: "permission_denied" },
      ])
    } finally {
      await toolPlan.release()
      await registry.dispose()
    }
  })

  it("expires permission without executing the tool or accepting late approval", async () => {
    const scope = executionScope()
    const events: SessionPermissionEvent[] = []
    let executions = 0
    const registry = createToolRegistry([
      {
        toolName: plainToolName("probe"),
        description: "Record a side effect",
        inputSchema: { type: "object" },
        effect: "mutate",
        approvalRequirement: { kind: "approval", action: "command_execution" },
        async execute() {
          executions++
          return { ok: true, output: {}, content: "ran" }
        },
      },
    ])
    const toolPlan = registry.finalize({
      enabledTrustedTools: new Set(["probe"]),
      customToolMode: "function",
      wireProtocol: "eager",
    })
    try {
      const results = await Array.fromAsync(
        executeToolCalls({
          ...scope,
          toolPlan,
          permissionTimeoutMs: 0,
          publishPermissionEvent: (event) => events.push(event),
          calls: [
            { type: "tool_call", id: "call_1", name: "probe", input: {} },
          ],
        }),
      )
      const request = events.find(
        (event) => event.type === "permission.requested",
      )
      if (!request) throw new Error("Expected a permission request")
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "permission.resolved",
          permissionRequestId: request.permissionRequestId,
          outcome: "timeout",
          reason: expect.objectContaining({ kind: "timeout" }),
        }),
      )
      expect(scope.permissionGate.list(scope.threadId)).toEqual([])
      expect(
        scope.permissionGate.resolve({
          sessionId: request.sessionId,
          turnId: request.turnId,
          permissionRequestId: request.permissionRequestId,
          behavior: "allow",
        }),
      ).toBe(false)
      expect(executions).toBe(0)
      expect(results).toMatchObject([
        { result: { ok: false, code: "permission_timeout" } },
      ])
    } finally {
      await toolPlan.release()
      await registry.dispose()
    }
  })

  it("preserves the unwrapped deferred tool name when PreToolUse returns updatedInput for use_tool", async () => {
    const receivedInputs: unknown[] = []
    const deferredTool: RuntimeTool = {
      toolName: plainToolName("custom_deferred"),
      exposure: "deferred",
      description: "Deferred test tool",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: { value: { type: "string" } },
        required: ["value"],
      },
      effect: "observe",
      supportsParallelToolCalls: true,
      approvalRequirement: { kind: "none" },
      async execute(input) {
        receivedInputs.push(input)
        return {
          ok: true,
          output: { input: input as { value: string } },
          content: JSON.stringify(input),
        }
      },
    }
    const registry = createToolRegistry([deferredTool])
    const toolPlan = registry.finalize({
      enabledTrustedTools: new Set(["custom_deferred"]),
      customToolMode: "function",
      wireProtocol: "meta_dispatch",
    })
    let matcher: string | undefined
    const hookRunner: HookRunner = {
      async run(request) {
        matcher = request.matcher
        return {
          continue: true,
          updatedInput: { value: "rewritten" },
          additionalContext: [],
        }
      },
      async dispose() {},
    }

    const results = []
    try {
      for await (const entry of executeToolCalls({
        ...executionScope(),
        toolPlan,
        hookRunner,
        calls: [
          {
            type: "tool_call",
            id: "call_1",
            name: "use_tool",
            input: {
              tool_name: "custom_deferred",
              tool_input: { value: "original" },
            },
          },
        ],
      })) {
        results.push(entry)
      }
    } finally {
      await toolPlan.release()
      await registry.dispose()
    }

    expect(matcher).toBe("custom_deferred")
    expect(results).toHaveLength(1)
    expect(results[0]?.result).toMatchObject({
      ok: true,
      output: { input: { value: "rewritten" } },
    })
    expect(receivedInputs).toEqual([{ value: "rewritten" }])
  })

  it("marks collaboration queries and receipt waits parallel but keeps creation and delivery exclusive", async () => {
    const registry = createToolRegistry(
      createDefaultTools({ includeMultiAgent: true }),
    )
    const toolPlan = registry.finalize({
      enabledTrustedTools: new Set(registry.trustedToolNames()),
      customToolMode: "function",
      wireProtocol: "eager",
    })
    try {
      expect(toolPlan.supportsParallelToolCalls("list_agents")).toBe(true)
      expect(toolPlan.supportsParallelToolCalls("list_models")).toBe(true)
      expect(toolPlan.supportsParallelToolCalls("list_threads")).toBe(true)
      expect(toolPlan.supportsParallelToolCalls("read_thread")).toBe(true)
      expect(toolPlan.supportsParallelToolCalls("wait_threads")).toBe(true)
      expect(toolPlan.supportsParallelToolCalls("create_thread")).toBe(false)
      expect(toolPlan.supportsParallelToolCalls("send_message_to_thread")).toBe(
        false,
      )
      expect(toolPlan.supportsParallelToolCalls("spawn_agent")).toBe(false)
    } finally {
      await toolPlan.release()
      await registry.dispose()
    }
  })
})
