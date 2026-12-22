import { randomUUID } from "node:crypto"
import {
  Server,
  type CallToolResult,
  ProtocolErrorCode,
  ProtocolError,
  specTypeSchemas,
} from "@modelcontextprotocol/server"
import { isJsonObject, type JsonObject } from "../../../protocol/json.ts"
import { SessionExecutionPolicyDefaults } from "../../../runtime/limits.ts"
import type { ThreadCollaboration } from "../../../runtime/thread-collaboration.ts"
import { createToolExecutionGate } from "../../../runtime/tool-execution-gate.ts"
import { createThreadCollaborationTools } from "../../../runtime/tools/thread-collaboration.ts"

export type CollaborationTurn = Readonly<{
  sessionId: string
  turnId: string
  approve(subject: string, signal: AbortSignal): Promise<boolean>
}>

function refusal(text: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text }] }
}

// External clients own their RPC deadlines. Like T3 Code's thread waits,
// leave 15s of the MCP TypeScript SDK's default 60s for transport and reads.
const tools = createThreadCollaborationTools({ waitSliceMs: 45_000 })
const descriptions = tools.map((tool) => {
  const result = specTypeSchemas.Tool["~standard"].validate({
    name: tool.toolName.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    annotations: { readOnlyHint: tool.effect === "observe" },
  })
  if (result.issues)
    throw new Error(`Invalid tool schema for ${tool.toolName.name}`)
  return result.value
})

// All MCP connections for an engine session must share one foreground
// identity and one execution gate, even when the engine reconnects a relay.
export function createAcpCollaboration(
  collaboration: ThreadCollaboration,
  cwd: string,
  lifetime: AbortSignal,
) {
  let active: ReturnType<typeof begin> | undefined
  function begin(turn: CollaborationTurn) {
    const gate = createToolExecutionGate()
    const stopped = new AbortController()
    const pending = new Set<Promise<CallToolResult>>()
    const control = collaboration.bind(turn.sessionId, turn.turnId)
    return {
      async call(
        tool: (typeof tools)[number],
        input: JsonObject,
        request: AbortSignal,
      ) {
        const signal = AbortSignal.any([request, lifetime, stopped.signal])
        const name = tool.toolName.name
        const call = gate
          .reserve(tool.supportsParallelToolCalls === true, signal)
          .run(async (): Promise<CallToolResult> => {
            signal.throwIfAborted()
            // A read-only hint does not grant access to unrelated histories.
            if (
              name !== "list_models" &&
              name !== "wait_threads" &&
              !(await turn.approve(
                `yakitori.${name} ${JSON.stringify(input)}`,
                signal,
              ))
            )
              return refusal("Session operation not approved.")
            signal.throwIfAborted()
            const result = await tool.execute(input, {
              threadCollaboration: control,
              workspaceRoot: cwd,
              threadId: turn.sessionId,
              turnId: turn.turnId,
              toolCallId: randomUUID(),
              signal,
            })
            if (!result.ok) return refusal(result.content)
            const projected = await result.presentation?.toModelContent({
              maxBytes:
                SessionExecutionPolicyDefaults.modelVisibleToolResultBytes,
              maxLines:
                SessionExecutionPolicyDefaults.modelVisibleToolResultLines,
            })
            return {
              content: projected
                ? projected.content.flatMap((part) =>
                    part.type === "text" ? [part] : [],
                  )
                : [{ type: "text", text: result.content }],
            }
          })
        pending.add(call)
        try {
          return await call
        } catch (error) {
          if (signal.aborted && signal.reason === error)
            return refusal("Session operation cancelled.")
          throw error
        } finally {
          pending.delete(call)
        }
      },
      async finish() {
        stopped.abort()
        await Promise.allSettled(pending)
      },
    }
  }

  return {
    beginTurn(turn: CollaborationTurn) {
      if (active) throw new Error("A collaboration turn is already active.")
      active = begin(turn)
    },
    async finishTurn() {
      const current = active
      if (!current) return
      await current.finish()
      if (active === current) active = undefined
    },
    server() {
      const server = new Server(
        { name: "yakitori", version: "1" },
        { capabilities: { tools: {} } },
      )
      server.setRequestHandler("tools/list", async () => ({
        tools: descriptions,
      }))
      server.setRequestHandler("tools/call", async ({ params }, extra) => {
        const tool = tools.find((tool) => tool.toolName.name === params.name)
        const input = params.arguments ?? {}
        if (!tool || !isJsonObject(input))
          throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            "Invalid session tool or arguments.",
          )
        if (!active || lifetime.aborted)
          return refusal("yakitori requires an active foreground prompt.")
        return active.call(tool, input, extra.mcpReq.signal)
      })
      return server
    },
  }
}
