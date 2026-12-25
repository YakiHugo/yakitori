import { randomUUID } from "node:crypto"
import type { AcpConfigControl } from "../../protocol/acp-config.ts"
import type { DirectEngineProtocol } from "../../protocol/engine.ts"
import { formatInputContext } from "../../shared/input-context.ts"
import {
  type EngineAdapter,
  type EngineBinding,
  type EngineEvent,
  type EngineInput,
  type EnginePermissionResponse,
  EngineSessionStateError,
} from "./engine.ts"
import type { EngineCommand } from "./stdio.ts"
import type { DirectComputer, OpenDirectComputer } from "./direct-computer.ts"
import {
  toolActivityEvent,
  toolCall,
  type EngineToolActivity,
} from "./tool-activity.ts"

export type Launch = (cwd?: string) => Promise<EngineCommand>
export type Bind = Parameters<EngineAdapter["bind"]>[0]
export type Row = Record<string, unknown>

export function row(value: unknown): Row {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new EngineSessionStateError("Expected an engine response object.")
  return value as Row
}

export function rows(value: unknown): Row[] {
  if (!Array.isArray(value))
    throw new EngineSessionStateError("Expected an engine response list.")
  return value.map(row)
}

export function required(value: unknown): string {
  if (typeof value !== "string" || !value.trim())
    throw new EngineSessionStateError("Missing engine response field.")
  return value
}

export function modelControls(
  options: AcpConfigControl["options"],
  value = options[0]?.value,
): AcpConfigControl[] {
  return value
    ? [
        {
          id: "model",
          category: "model",
          kind: "model",
          label: "Model",
          value,
          options,
        },
      ]
    : []
}

export function promptText(input: EngineInput) {
  const references = input.content?.references
  return [
    input.sidePromptPrefix,
    input.text,
    references?.length ? formatInputContext(references) : undefined,
  ]
    .filter(Boolean)
    .join("\n\n")
}

type Emit = (event: EngineEvent) => void
type Answer = (allow: boolean) => Promise<void>
type Outcome = "completed" | "cancelled" | "failed" | "disconnected"

// A permission belongs to one transport request in one turn. The host never
// accepts a replacement input, a policy change or a persistent allow rule.
export class DirectTurn {
  readonly id = `turn_${randomUUID()}`
  readonly #emit: Emit
  readonly #onEnd: () => void | Promise<void>
  readonly #approvals = new Map<string, { key: string; answer: Answer }>()
  readonly #tools = new Set<string>()
  ended = false
  interruptionReason?: string

  constructor(emit: Emit, onEnd: () => void | Promise<void>) {
    this.#emit = emit
    this.#onEnd = onEnd
  }

  text(text: unknown, reasoning = false) {
    if (this.ended || !text || typeof text !== "string") return
    this.#emit({
      type: "message.delta",
      turnId: this.id,
      text,
      channel: reasoning ? "reasoning" : "assistant",
    })
  }

  tool(
    key: string,
    status: "in_progress" | "completed" | "failed",
    activity: EngineToolActivity,
  ) {
    if (this.ended) return
    const started = this.#tools.has(key)
    this.#tools.add(key)
    this.#emit(toolActivityEvent(this.id, key, started, status, activity))
  }

  get waiting() {
    return this.#approvals.size > 0
  }

  ask(
    key: string,
    description: string,
    answer: Answer,
    tool?: EngineToolActivity & { key: string },
  ) {
    if (
      this.ended ||
      [...this.#approvals.values()].some((item) => item.key === key)
    )
      return
    const requestId = `permission_${randomUUID()}`
    this.#approvals.set(requestId, { key, answer })
    this.#emit({
      type: "permission.requested",
      requestId,
      description,
      turnId: this.id,
      ...(tool && { toolCall: toolCall(this.id, tool.key, tool) }),
      options: [
        { id: "accept", kind: "allow_once", label: "Allow once" },
        { id: "decline", kind: "reject_once", label: "Decline" },
      ],
    })
  }

  expire(key: string) {
    for (const [requestId, pending] of this.#approvals) {
      if (key !== pending.key) continue
      this.#approvals.delete(requestId)
      this.#emit({
        type: "permission.resolved",
        turnId: this.id,
        requestId,
        optionId: "expired",
      })
    }
  }

  async respond({ requestId, turnId, optionId }: EnginePermissionResponse) {
    const pending = this.#approvals.get(requestId)
    if (
      !pending ||
      (turnId !== undefined && turnId !== this.id) ||
      (optionId !== "accept" && optionId !== "decline")
    )
      return false
    this.#approvals.delete(requestId)
    try {
      await pending.answer(optionId === "accept")
    } catch (cause) {
      // Dispatch may have succeeded. Never offer to send an uncertain
      // permission decision a second time.
      this.#emit({
        type: "permission.resolved",
        turnId: this.id,
        requestId,
        optionId: "expired",
      })
      throw cause
    }
    return true
  }

  end(status: Outcome, message?: string) {
    if (this.ended) return
    this.ended = true
    if (this.interruptionReason && (status === "cancelled" || status === "completed")) {
      status = "cancelled"
      message = this.interruptionReason
    }
    for (const pending of this.#approvals.values()) this.expire(pending.key)
    const complete = () =>
      this.#emit({
        type: "turn.status",
        turnId: this.id,
        status,
        ...(message && { message }),
      })
    const cleanup = this.#onEnd()
    if (!cleanup) return complete()
    void cleanup.then(complete, () => {
      this.#emit({
        type: "turn.status",
        turnId: this.id,
        status: "failed",
        message: "Computer cleanup was not confirmed. Reconnect this session.",
      })
    })
  }
}

export type DirectConnection = {
  engineSessionId: string
  controls: AcpConfigControl[]
  history?: EngineEvent[]
  connected(): boolean
  start(turn: DirectTurn, text: string, model: string | undefined): void
  cancel(): Promise<void>
  select?(value: string): Promise<void>
  close(): Promise<void>
}

type Session = {
  binding: EngineBinding
  connection: DirectConnection
  computer?: DirectComputer
  buffered: EngineEvent[]
  listener?: Emit
  turn?: DirectTurn
}

function emit(session: Session, event: EngineEvent) {
  if (session.listener) session.listener(event)
  else session.buffered.push(event)
}

export function initialView(
  controls: readonly AcpConfigControl[],
): EngineEvent {
  const model = controls[0]
  return {
    type: "session.update",
    update: {
      sessionUpdate: "session_initialized",
      promptCapabilities: {},
      ...(model && {
        models: {
          currentModelId: model.value,
          availableModels: model.options.map(({ label, value }) => ({
            name: label,
            modelId: value,
          })),
        },
      }),
    },
  }
}

export function directEngine(
  id: string,
  protocol: DirectEngineProtocol,
  driver: {
    catalog(
      cwd?: string,
    ): Promise<{ controls: AcpConfigControl[]; agentVersion?: string }>
    open(
      input: Bind,
      attach: boolean,
      computer?: DirectComputer,
    ): Promise<DirectConnection>
    listSessions?: NonNullable<EngineAdapter["listSessions"]>
    close(): Promise<void>
  },
  openComputer?: OpenDirectComputer,
): EngineAdapter {
  const sessions = new Map<string, Session>()
  const capabilities = {
    resume: true,
    load: !!driver.listSessions,
    list: !!driver.listSessions,
    fork: false,
    steer: false,
    queue: false,
    subagents: false,
    prompt: {},
  }
  let closed = false

  async function dispose(session: Session) {
    await Promise.all([session.computer?.close(), session.connection.close()])
  }

  async function cancel(session: Session) {
    await Promise.all([session.computer?.finish(), session.connection.cancel()])
  }

  function current(binding: EngineBinding) {
    const session = sessions.get(binding.appSessionId)
    return session?.binding.engineSessionId === binding.engineSessionId
      ? session
      : undefined
  }

  async function bind(input: Bind, attach = false) {
    const { appSessionId, cwd, engineSessionId } = input
    const existing = sessions.get(appSessionId)
    if (existing) {
      if (
        existing.binding.engineSessionId !== engineSessionId ||
        existing.binding.cwd !== cwd
      )
        throw new EngineSessionStateError("Engine session binding conflict.")
      if (existing.connection.connected()) return existing.binding
      sessions.delete(appSessionId)
      await dispose(existing)
    }
    if (closed) throw new EngineSessionStateError("Engine is closed.")
    const computer = await openComputer?.(input)
    let connection: DirectConnection | undefined
    try {
      connection = await driver.open(input, attach, computer)
      const openedId = connection.engineSessionId
      if (
        closed ||
        !connection.connected() ||
        (engineSessionId && connection.engineSessionId !== engineSessionId) ||
        [...sessions.values()].some(
          (s) => s.binding.engineSessionId === openedId,
        )
      )
        throw new EngineSessionStateError(
          "Engine did not open the requested session.",
        )
      if (
        input.selectedModel &&
        input.selectedModel !== connection.controls[0]?.value
      ) {
        const control = connection.controls[0]
        if (
          !control?.options.some(({ value }) => value === input.selectedModel)
        )
          throw new EngineSessionStateError(
            "The previous model is unavailable.",
          )
        await connection.select?.(input.selectedModel)
        connection.controls = [{ ...control, value: input.selectedModel }]
      }
      const binding = {
        engineId: id,
        protocol,
        engineSessionId: connection.engineSessionId,
        appSessionId,
        cwd,
      }
      const buffered = connection.history ?? []
      buffered.push(initialView(connection.controls))
      sessions.set(appSessionId, {
        binding,
        connection,
        buffered,
        ...(computer && { computer }),
      })
      return binding
    } catch (error) {
      await Promise.all([computer?.close(), connection?.close()])
      throw error
    }
  }

  return {
    id,
    protocol,
    capabilities,
    async connect() {
      if (closed) throw new EngineSessionStateError("Engine is closed.")
    },
    async probeCatalog(options) {
      return {
        ...(await driver.catalog(options?.cwd)),
        capabilities,
        modelOptions: {},
      }
    },
    bind: (input) => bind(input),
    ...(driver.listSessions && {
      listSessions: driver.listSessions,
      attachSession: (input) => bind(input, true),
    }),
    isConnected: (binding) => !!current(binding)?.connection.connected(),
    computerOffered(appSessionId) {
      const session = sessions.get(appSessionId)
      return (
        !!session?.connection.connected() &&
        session.computer?.available === true
      )
    },
    configControls: (binding) => current(binding)?.connection.controls ?? [],
    async configure(binding, configId, value, onSelected) {
      const session = current(binding)
      const control = session?.connection.controls[0]
      if (
        !session ||
        session.turn ||
        configId !== "model" ||
        !control?.options.some((option) => option.value === value)
      )
        return false
      await session.connection.select?.(value)
      onSelected?.("selectedModel", value)
      session.connection.controls = [{ ...control, value }]
      emit(session, {
        type: "session.update",
        update: {
          sessionUpdate: "current_model_update",
          currentModelId: value,
        },
      })
      return true
    },
    subscribe(binding, listener) {
      const session = current(binding)
      if (!session) throw new EngineSessionStateError("Unknown engine session.")
      session.listener = listener
      for (const event of session.buffered.splice(0)) listener(event)
      return () => {
        if (session.listener === listener) delete session.listener
      }
    },
    async send(binding, input, beforeDispatch) {
      const session = current(binding)
      if (!session?.connection.connected() || session.turn)
        return { status: "rejected", reason: "Engine is unavailable or busy." }
      if (input.content?.attachments.length)
        return {
          status: "rejected",
          reason: "This connection does not support attachments.",
        }
      const rejected = beforeDispatch?.()
      if (rejected) return rejected
      const turn = new DirectTurn(
        (event) => emit(session, event),
        () => {
          if (session.computer)
            return session.computer.finish().finally(() => {
              delete session.turn
            })
          delete session.turn
        },
      )
      session.turn = turn
      emit(session, { type: "turn.status", turnId: turn.id, status: "running" })
      try {
        session.computer?.begin(
          turn.id,
          (event) => emit(session, event),
          async (reason) => {
            if (session.turn !== turn || turn.ended) return
            if (reason) turn.interruptionReason = reason
            await cancel(session)
          },
        )
        session.connection.start(
          turn,
          promptText(input),
          session.connection.controls[0]?.value,
        )
      } catch (cause) {
        turn.end("disconnected", String(cause))
        throw cause
      }
      return { status: "accepted", turnId: turn.id }
    },
    async cancel(binding, turnId) {
      const session = current(binding)
      if (!session?.turn || session.turn.id !== turnId)
        return { status: "not_running" }
      await cancel(session)
      return { status: "requested" }
    },
    hasPendingInteractions(binding) {
      const session = current(binding)
      return !!(session?.turn?.waiting || session?.computer?.waiting)
    },
    async respondPermission(binding, response) {
      const session = current(binding)
      return (
        session?.computer?.respond(response) ||
        (session?.turn?.respond(response) ?? false)
      )
    },
    async releaseBinding(binding) {
      const session = current(binding)
      if (!session) return
      sessions.delete(binding.appSessionId)
      await dispose(session)
    },
    async close() {
      closed = true
      try {
        await Promise.all([...sessions.values()].map(dispose))
      } finally {
        sessions.clear()
        await driver.close()
      }
    },
  }
}
