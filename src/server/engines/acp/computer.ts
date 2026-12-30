import { isDeepStrictEqual } from "node:util"
import { Server, type CallToolResult } from "@modelcontextprotocol/server"
import { isJsonObject, type JsonObject } from "../../../protocol/json.ts"
import {
  McpClient,
  type McpToolDescription,
} from "../../../runtime/extensions/mcp-client.ts"
import type { McpServerConfig } from "../../../runtime/extensions/mcp-config.ts"
import { createToolExecutionGate } from "../../../runtime/tool-execution-gate.ts"
import type {
  ComputerControl,
  ComputerUseOwner,
} from "../../computer-control.ts"
import {
  computerInternalTool,
  computerModelTools,
  computerSubject,
  computerUseServerName,
  runComputerOperation,
  textOnlyComputerDefinition,
} from "../../computer-use.ts"

export type ComputerApproval = Readonly<{
  epoch: AbortSignal
  observation: boolean
}>

type ComputerTurn = Readonly<{
  sessionId: string
  turnId: string
  interrupt(reason?: string): Promise<void>
  approve(
    subject: string,
    signal: AbortSignal,
    computer: ComputerApproval,
  ): Promise<boolean>
}>

export type AcpComputerOptions = Readonly<{
  control: ComputerControl
  config: McpServerConfig
  catalog: readonly McpToolDescription[]
  images: boolean
  enabled(): Promise<boolean>
}>

function refusal(code: string, message: string): CallToolResult {
  return {
    isError: true,
    content: [{ type: "text", text: `${code}: ${message}` }],
    structuredContent: { code, message },
  }
}

// An ACP session may have multiple simultaneous HTTP or stdio transports.
// All share the same current snapshot and the same foreground turn boundary.
export function createAcpComputer(
  options: AcpComputerOptions,
  lifetime: AbortSignal,
) {
  const { control, config, catalog, images } = options
  const advertised = catalog.filter((tool) =>
    computerModelTools.includes(tool.name),
  )
  const tools = advertised.map((tool) => {
    if (images) return tool
    if (!isJsonObject(tool.inputSchema))
      throw new Error("Invalid computer tool schema.")
    const definition = textOnlyComputerDefinition({
      toolName: { name: tool.name },
      description: tool.description ?? tool.name,
      inputSchema: tool.inputSchema,
    })
    return {
      ...tool,
      description: definition.description,
      inputSchema: { ...definition.inputSchema, type: "object" as const },
    }
  })
  let active: ReturnType<typeof begin> | undefined
  let failedOwner: ComputerUseOwner | undefined
  let client: McpClient | undefined
  let closing = false
  async function connect(signal: AbortSignal) {
    if (client?.isRunning()) return client
    client = undefined
    const next = new McpClient(
      computerUseServerName,
      config,
      () => {},
      () => {},
      () => {
        if (client === next) client = undefined
      },
    )
    try {
      const actual = await next.start(signal)
      for (const expected of catalog) {
        if (
          !isDeepStrictEqual(
            expected,
            actual.find((tool) => tool.name === expected.name),
          )
        )
          throw new Error(
            "The installed computer tools changed. Reconnect this session.",
          )
      }
      if (next.isRunning()) client = next
      return next
    } catch (cause) {
      await next.close()
      throw cause
    }
  }
  function begin(turn: ComputerTurn) {
    const gate = createToolExecutionGate()
    const stopped = new AbortController()
    const released = Promise.withResolvers<void>()
    void released.promise.catch(() => {})
    const owner: ComputerUseOwner = { ...turn, released: released.promise }
    control.trackPreview(owner)
    const pending = new Set<Promise<CallToolResult>>()
    const epoch = control.epoch
    let used: McpClient | undefined
    let usedForInput = false
    let finishing: Promise<void> | undefined
    async function call(
      tool: McpToolDescription,
      input: JsonObject,
      request: AbortSignal,
    ) {
      const signal = AbortSignal.any([request, lifetime, stopped.signal])
      const operation = gate
        .reserve(false, signal)
        .run(async (): Promise<CallToolResult> => {
          signal.throwIfAborted()
          if (
            epoch.aborted ||
            control.admissionPaused ||
            !(await options.enabled())
          )
            return refusal(
              "computer_disconnected",
              "Reconnect computer use and start a new turn.",
            )
          if (
            !(await turn.approve(
              computerSubject(tool.name, input),
              AbortSignal.any([signal, epoch]),
              {
                epoch,
                observation: tool.name === "observe",
              },
            ))
          )
            return refusal(
              "permission_denied",
              "Computer access was not approved.",
            )
          signal.throwIfAborted()
          if (epoch.aborted || control.admissionPaused)
            return refusal(
              "computer_disconnected",
              "Computer use was disconnected.",
            )
          return runComputerOperation<CallToolResult>(
            control,
            owner,
            tool.name,
            input,
            images,
            async () => {
              // Do not replace a helper that exited after acquiring write ownership;
              // turn cleanup must remain unconfirmed until the session reconnects.
              if (used && !used.isRunning() && usedForInput)
                return refusal(
                  "computer_cleanup_pending",
                  "Computer cleanup was not confirmed. Reconnect this session.",
                )
              const helper = await connect(signal)
              signal.throwIfAborted()
              // Both approval and cold helper startup can outlive a config edit.
              if (
                !(await options.enabled()) ||
                epoch.aborted ||
                control.admissionPaused
              )
                return refusal(
                  "computer_disconnected",
                  "Computer use was disconnected.",
                )
              signal.throwIfAborted()
              if (used !== helper) {
                used?.onComputerEvents(undefined)
                used = helper
                helper.onComputerEvents({
                  windowInput: () => control.yieldWindow(owner),
                  previewTarget: (params) =>
                    control.setPreviewTarget(owner, params),
                })
              }
              if (tool.name !== "observe") usedForInput = true
              return helper.bindObjectTool(tool)(input, signal)
            },
            refusal,
          )
        })
      pending.add(operation)
      try {
        return await operation
      } catch (error) {
        if (signal.aborted)
          return refusal(
            "cancelled",
            "Computer operation cancelled. Inspect the target before retrying.",
          )
        throw error
      } finally {
        pending.delete(operation)
      }
    }
    async function release() {
      stopped.abort()
      control.endPreview(owner)
      used?.onComputerEvents(undefined)
      await Promise.allSettled(pending)
      try {
        // An exited helper that only served observations retains no live tickets
        // or desktop mutations; only live helpers and write owners require turn_ended.
        if (used && (used.isRunning() || usedForInput)) {
          const internal = catalog.find(
            (tool) => tool.name === computerInternalTool,
          )
          if (
            !internal ||
            !used.isRunning() ||
            (await used.bindObjectTool(internal)({ action: "turn_ended" }))
              .isError
          )
            throw new Error("Computer cleanup was not confirmed.")
        }
        control.release(owner)
        released.resolve()
      } catch (cause) {
        failedOwner = owner
        control.markCleanupPending(owner)
        released.reject(cause)
        throw cause
      }
    }
    return { call, finish: () => (finishing ??= release()) }
  }
  async function finishTurn() {
    const current = active
    if (!current) return
    try {
      await current.finish()
    } finally {
      if (active === current) active = undefined
    }
  }
  return {
    get available() {
      return !closing && !failedOwner && !lifetime.aborted
    },
    beginTurn(turn: ComputerTurn) {
      if (active) throw new Error("A computer turn is already active.")
      if (!closing && !failedOwner) active = begin(turn)
    },
    finishTurn,
    async close() {
      closing = true
      try {
        await finishTurn()
      } finally {
        await client?.close()
        if (failedOwner) control.release(failedOwner)
      }
    },
    server() {
      const server = new Server(
        { name: computerUseServerName, version: "1" },
        { capabilities: { tools: {} } },
      )
      server.setRequestHandler("tools/list", async () => ({
        tools:
          !closing &&
          !failedOwner &&
          !control.admissionPaused &&
          (await options.enabled())
            ? tools
            : [],
      }))
      server.setRequestHandler("tools/call", async ({ params }, extra) => {
        const tool = advertised.find(
          (candidate) => candidate.name === params.name,
        )
        const input = params.arguments ?? {}
        if (!tool || !isJsonObject(input))
          return refusal(
            "invalid_arguments",
            "Unknown computer tool or arguments.",
          )
        if (failedOwner && !closing && !lifetime.aborted)
          return refusal(
            "computer_cleanup_pending",
            "Computer cleanup was not confirmed. Reconnect this session.",
          )
        if (!active || closing || lifetime.aborted)
          return refusal(
            "computer_inactive",
            "Computer use requires an active foreground prompt.",
          )
        return active.call(tool, input, extra.mcpReq.signal)
      })
      return server
    },
  }
}
