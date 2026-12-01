import { describe, expect, it } from "vitest"
import type { HookRunner } from "../../src/runtime/extensions/hooks.ts"
import { createPermissionGate } from "../../src/runtime/permission-gate.ts"
import { executeToolCalls } from "../../src/runtime/tool-execution.ts"
import { createToolExecutionGate } from "../../src/runtime/tool-execution-gate.ts"
import type { GoalToolService } from "../../src/runtime/tools/goal.ts"
import {
  createDefaultTools,
  createToolRegistry,
  plainToolName,
  type RuntimeTool,
} from "../../src/runtime/tools/registry.ts"
import { createVisibleFileObservations } from "../../src/runtime/tools/visible-file-observations.ts"

describe("tool execution dispatch and concurrency contracts", () => {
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
    const hookRunner: HookRunner = {
      async run(request) {
        expect(request.matcher).toBe("custom_deferred")
        return {
          continue: true,
          updatedInput: { value: "rewritten" },
          additionalContext: [],
        }
      },
      async dispose() {},
    }

    const controller = new AbortController()
    const results = []
    try {
      for await (const entry of executeToolCalls({
        historyOutputBudget: { maxBytes: 12000, maxLines: 2000 },
        documentReading: { nativePdf: false, images: false },
        threadId: "thread_1",
        rolloutId: "rollout_1",
        turnId: "turn_1",
        workspaceRoot: "/workspace",
        signal: controller.signal,
        toolPlan,
        permissionGate: createPermissionGate(),
        recordToolStarted: async () => {},
        recordNestedToolResult: async () => {},
        publishPermissionEvent: () => {},
        permissionTimeoutMs: 5_000,
        approvalPolicy: "auto_file_tools",
        rolloutAssets: undefined,
        visibleFileObservations: createVisibleFileObservations(),
        toolExecutionGate: createToolExecutionGate(),
        reportOperationalFailure: (cause) => {
          throw cause
        },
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

    expect(results).toHaveLength(1)
    expect(results[0]?.result).toMatchObject({
      ok: true,
      output: { input: { value: "rewritten" } },
    })
    expect(receivedInputs).toEqual([{ value: "rewritten" }])
  })

  it("marks read-only collaboration and goal queries parallel while keeping spawn_agent exclusive", async () => {
    const goalService: GoalToolService = {
      async get() {
        return undefined
      },
      async create() {
        throw new Error("unused")
      },
      async update() {
        throw new Error("unused")
      },
    }
    const registry = createToolRegistry(
      createDefaultTools({ goalService, includeMultiAgent: true }),
    )
    const toolPlan = registry.finalize({
      enabledTrustedTools: new Set(registry.trustedToolNames()),
      customToolMode: "function",
      wireProtocol: "eager",
    })
    try {
      expect(toolPlan.supportsParallelToolCalls("list_agents")).toBe(true)
      expect(toolPlan.supportsParallelToolCalls("get_goal")).toBe(true)
      expect(toolPlan.supportsParallelToolCalls("list_threads")).toBe(true)
      expect(toolPlan.supportsParallelToolCalls("read_thread")).toBe(true)
      expect(toolPlan.supportsParallelToolCalls("spawn_agent")).toBe(false)
    } finally {
      await toolPlan.release()
      await registry.dispose()
    }
  })
})
