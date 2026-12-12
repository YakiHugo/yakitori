import { randomUUID } from "node:crypto"
import { realpathSync } from "node:fs"
import { mkdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import type { TokenUsage } from "../../kernel/index.ts"
import {
  type AcpConfigControl,
  type EngineConfigChoice,
  applyAcpConfig,
  isAcpEffortControl,
  isAcpModeControl,
  isAcpModelControl,
} from "../../protocol/acp-config.ts"
import type { GoalReviewer } from "../../protocol/goal.ts"
import {
  EngineConfigUnavailableError,
  EngineSessionStateError,
} from "./engine.ts"
import { initializeAcp } from "./acp/initialize.ts"
import { acpPromptUsage } from "./acp/prompt-usage.ts"
import {
  type AcpCommand,
  AcpRpcError,
  AcpStdioConnection,
  object,
} from "./acp/stdio.ts"

type ReviewInput = Readonly<{
  reviewer: Extract<GoalReviewer, { kind: "acp" }>
  prompt: string
  signal: AbortSignal
  onUsage(usage: TokenUsage): Promise<void>
}>

const reviewPrefix = "yakitori-acp-goal-review-"

// An engine may advertise session/list without supporting session/delete.
export function isGoalReviewDirectory(cwd: string): boolean {
  const name = basename(cwd)
  return (
    name.startsWith(reviewPrefix) &&
    /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(
      name.slice(reviewPrefix.length),
    ) &&
    dirname(cwd) === realpathSync(tmpdir())
  )
}

export function createAcpGoalReviewer(
  resolveCommand: (engineId: string, cwd: string) => Promise<AcpCommand>,
) {
  return async (input: ReviewInput): Promise<string> => {
    const { signal, reviewer } = input
    signal.throwIfAborted()
    const cwd = join(realpathSync(tmpdir()), reviewPrefix + randomUUID())
    await mkdir(cwd, { mode: 0o500 })
    try {
      const command = await resolveCommand(reviewer.engineId, cwd)
      signal.throwIfAborted()
      const env: NodeJS.ProcessEnv = {
        ...(command.env ?? process.env),
        PWD: cwd,
      }
      delete env.OLDPWD
      // Some package launchers consume -y themselves. An agent's own -y
      // can mean blanket approval (for example Gemini's --yolo).
      const args = command.args ?? []
      const launcher = /^(npx|bunx)(?:\.cmd)?$/i.test(basename(command.command))
      if (
        args.some(
          (arg, index) =>
            unsafeOption(arg) || (arg === "-y" && !(launcher && index === 0)),
        ) ||
        automaticApproval(env)
      )
        throw new EngineSessionStateError(
          "Goal review cannot use automatic approval or bypass permissions.",
        )
      return await review({ ...command, cwd, env }, input)
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  }
}

function automaticApproval(env: NodeJS.ProcessEnv): boolean {
  return Object.entries(env).some(([key, value]) => {
    if (!value || /^(0|false|off)$/i.test(value)) return false
    if (
      /(?:^|_)(?:YOLO|AUTO_APPROVE|BYPASS_PERMISSIONS|SKIP_PERMISSIONS)$/i.test(
        key,
      )
    )
      return true
    return (
      /(?:^|_)(?:APPROVAL_MODE|APPROVAL_POLICY|PERMISSION_MODE|SANDBOX_MODE)$/i.test(
        key,
      ) && unsafeOption(value)
    )
  })
}

const unsafeModes = new Set([
  "yolo",
  "auto",
  "autoapprove",
  "autoedit",
  "acceptall",
  "acceptedits",
  "allowall",
  "allowalltools",
  "allowtool",
  "allowedtools",
  "approveall",
  "fullauto",
  "fullaccess",
  "dangerfullaccess",
  "workspacewrite",
  "bypass",
  "bypasspermissions",
  "yakitori:bypass",
  "dangerouslyskippermissions",
  "dangerouslybypassapprovalsandsandbox",
  "never",
  "nosandbox",
  "noconfirm",
  "skippermissions",
])

function unsafeOption(value: string): boolean {
  return value
    .split("=")
    .some((part) =>
      unsafeModes.has(part.trim().toLowerCase().replace(/[-_]/g, "")),
    )
}

function permissionControl(control: AcpConfigControl): boolean {
  return (
    isAcpModeControl(control) ||
    /permission|approval|access|sandbox/i.test(control.id) ||
    /permission|approval|access|sandbox/i.test(control.category ?? "")
  )
}

// ACP agents own their process and execution environment. Expose no client
// tools or MCP servers, and accept no judgment that involved tool activity.
async function review(
  command: AcpCommand & { cwd: string },
  { reviewer, prompt, signal, onUsage }: ReviewInput,
): Promise<string> {
  let sessionId: string | undefined
  let controls: readonly AcpConfigControl[] = []
  let startup: { id: string; update: Record<string, unknown> } | undefined
  let prompting = false
  let text = ""
  const choices = reviewer.effort
    ? [reviewer.model, reviewer.effort]
    : [reviewer.model]
  const find = (choice: EngineConfigChoice) => {
    const [control, duplicate] = controls.filter(
      (item) => item.id === choice.configId,
    )
    if (
      !control ||
      duplicate ||
      permissionControl(control) ||
      isAcpModelControl(control) !== (choice === reviewer.model) ||
      isAcpEffortControl(control) !== (choice === reviewer.effort) ||
      !control.options.some((option) => option.value === choice.value)
    )
      throw new EngineConfigUnavailableError(choice.configId, choice.value)
    return control
  }
  const confirm = () => {
    for (const choice of choices)
      if (find(choice).value !== choice.value)
        throw new EngineConfigUnavailableError(choice.configId, choice.value)
  }
  const apply = (update: Record<string, unknown>) => {
    controls = applyAcpConfig(controls, update)
    if (
      (typeof update.currentModeId === "string" &&
        unsafeOption(update.currentModeId)) ||
      controls.some(
        (control) => permissionControl(control) && unsafeOption(control.value),
      )
    )
      throw new EngineSessionStateError(
        "Goal review requires a restricted permission mode.",
      )
    if (prompting) {
      if (
        typeof update.currentModelId === "string" &&
        update.currentModelId !== reviewer.model.value
      )
        throw new EngineConfigUnavailableError(
          reviewer.model.configId,
          reviewer.model.value,
        )
      confirm()
    }
  }
  const connection: AcpStdioConnection = new AcpStdioConnection(command, {
    notification(method, value) {
      if (method !== "session/update") return
      const params = object(value)
      const update = object(params.update)
      if (sessionId && params.sessionId !== sessionId) return
      const kind = update.sessionUpdate
      if (kind === "tool_call" || kind === "tool_call_update")
        throw new EngineSessionStateError("Goal review cannot use tools.")
      if (!sessionId) {
        if (
          typeof params.sessionId === "string" &&
          Array.isArray(update.configOptions)
        )
          startup = { id: params.sessionId, update }
        return
      }
      apply(update)
      if (prompting && kind === "agent_message_chunk") {
        const content = object(update.content)
        if (content.type !== "text" || typeof content.text !== "string")
          throw new EngineSessionStateError(
            "Goal review requires a text response.",
          )
        text += content.text
      }
    },
    async request() {
      const error = new EngineSessionStateError(
        "Goal review cannot grant permissions or handle client requests.",
      )
      void connection.close(error)
      throw error
    },
    disconnected() {
      signal.removeEventListener("abort", abort)
    },
  })
  const abort = () => {
    if (prompting) connection.notify("session/cancel", { sessionId })
    void connection.close()
  }
  signal.addEventListener("abort", abort, { once: true })
  try {
    const init = await initializeAcp(connection)
    const session = object(
      await connection.request(
        "session/new",
        { cwd: command.cwd, mcpServers: [] },
        15_000,
      ),
    )
    if (typeof session.sessionId !== "string" || !session.sessionId.trim())
      throw new EngineSessionStateError(
        "Goal review session has no session ID.",
      )
    sessionId = session.sessionId
    try {
      apply({ ...session, sessionUpdate: "session_initialized" })
      if (startup?.id === sessionId) apply(startup.update)
      // Match the adapter's grace period for engines that report their
      // controls by notification just after session/new or configuration.
      if (!controls.some(isAcpModelControl))
        await delay(80, undefined, { signal })
      for (const choice of choices) {
        const control = find(choice)
        if (control.value === choice.value) continue
        if (control.kind === "model") {
          await connection.request(
            "session/set_model",
            { sessionId, modelId: choice.value },
            5_000,
          )
          apply({
            sessionUpdate: "current_model_update",
            currentModelId: choice.value,
          })
        } else {
          const result = object(
            await connection.request(
              "session/set_config_option",
              { sessionId, configId: choice.configId, value: choice.value },
              5_000,
            ),
          )
          apply(result)
          if (!Array.isArray(result.configOptions))
            await delay(80, undefined, { signal })
        }
        if (find(choice).value !== choice.value)
          throw new EngineConfigUnavailableError(choice.configId, choice.value)
      }
      confirm()
      signal.throwIfAborted()
      prompting = true
      const response = object(
        await connection.request("session/prompt", {
          sessionId,
          prompt: [{ type: "text", text: prompt }],
        }),
      )
      prompting = false
      const usage = acpPromptUsage(
        response,
        init.agentInfo?.name === "Antigravity ACP Server",
      )
      if (usage) {
        const { reportedCostUsd: _cost, ...tokens } = usage
        await onUsage(tokens)
      }
      if (response.stopReason !== "end_turn" || !text.trim())
        throw new EngineSessionStateError(
          "Goal review did not return a complete text response.",
        )
    } finally {
      if (!signal.aborted) {
        try {
          if (init.supportsSessionClose)
            await connection.request("session/close", { sessionId }, 3_000)
        } finally {
          if (init.supportsSessionDelete)
            await connection.request("session/delete", { sessionId }, 3_000)
        }
      }
    }
    signal.throwIfAborted()
    return text
  } catch (error) {
    signal.throwIfAborted()
    // Review reasons persist in the chat. Keep raw engine diagnostics, which
    // can contain environment values or prompt text, out of that record.
    if (error instanceof AcpRpcError)
      throw new EngineSessionStateError(
        error.code === -32000
          ? "Sign in to the selected goal review engine."
          : `ACP goal review failed (RPC ${error.code}).`,
        { cause: error },
      )
    if (
      error instanceof Error &&
      connection.stderr.trim() &&
      error.message.endsWith(connection.stderr.trim())
    )
      throw error.cause instanceof Error
        ? error.cause
        : new EngineSessionStateError("Goal review engine disconnected.")
    throw error
  } finally {
    signal.removeEventListener("abort", abort)
    await connection.close()
  }
}
