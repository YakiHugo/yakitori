import type { AcpConfigControl } from "../../../protocol/acp-config.ts"
import { initialView, promptText } from "../direct.ts"
import {
  type EngineAdapter,
  type EngineBinding,
  type EngineEvent,
  EngineSessionStateError,
  EngineNotReadyError,
} from "../engine.ts"
import {
  EngineRpcError,
  EngineStdioConnection,
  type EngineCommand,
} from "../stdio.ts"
import {
  forkPrefix,
  identifier,
  initializeCodex,
  models,
  nextCursor,
  record,
  request,
  rows,
  turns,
  verifyFork,
} from "./protocol.ts"
import { CodexTurn } from "./turn.ts"

type Bind = Parameters<EngineAdapter["bind"]>[0]
type Fork = Parameters<NonNullable<EngineAdapter["forkAtTurn"]>>[0]
type Listener = (event: EngineEvent) => void
type Session = {
  binding: EngineBinding
  controls: AcpConfigControl[]
  buffered: EngineEvent[]
  listener?: Listener
  turn?: CodexTurn
  starting: boolean
}

function emit(session: Session, event: EngineEvent) {
  if (session.listener) session.listener(event)
  else session.buffered.push(event)
}

export function createCodexEngine(
  id: string,
  command: () => Promise<EngineCommand>,
): EngineAdapter {
  const protocol = "codex-app-server"
  const capabilities = {
    resume: true,
    list: true,
    load: true,
    fork: true,
    forkAtTurn: true,
    queue: false,
    steer: false,
    subagents: false,
    prompt: {},
  } as const
  // One local server per configured engine. Only its owning thread may
  // publish to a binding or ask it for a decision.
  const sessions = new Map<string, Session>()
  const threads = new Map<string, Session>()
  let closed = false
  let connection: EngineStdioConnection | undefined
  let opening:
    | Promise<{ rpc: EngineStdioConnection; version: string }>
    | undefined

  function forget(session: Session) {
    sessions.delete(session.binding.appSessionId)
    threads.delete(session.binding.engineSessionId)
    session.turn?.complete()
    delete session.turn
  }

  function current(binding: EngineBinding) {
    const session = sessions.get(binding.appSessionId)
    return session?.binding.engineSessionId === binding.engineSessionId
      ? session
      : undefined
  }

  function notification(method: string, value: unknown) {
    if (!value) return
    const params = record(value)
    const session =
      typeof params.threadId === "string" && threads.get(params.threadId)
    if (!session) return
    if (method === "thread/closed") return forget(session)
    if (
      method === "thread/name/updated" &&
      typeof params.threadName === "string"
    ) {
      emit(session, {
        type: "session.update",
        update: {
          sessionUpdate: "session_info_update",
          title: params.threadName,
        },
      })
      return
    }
    if (method === "turn/completed") {
      const turn = record(params.turn)
      const active = session.turn
      if (active && active.nativeId === turn.id) {
        delete session.turn
        active.complete(turn)
      }
    } else session.turn?.notify(method, params)
  }

  async function open() {
    const launch = await command()
    if (closed) throw new EngineNotReadyError("Codex is closed.")
    const rpc = new EngineStdioConnection(
      launch,
      {
        notification,
        async request(method, value, wireId) {
          const params = record(value)
          const session = threads.get(identifier(params.threadId))
          if (!session?.turn)
            throw new EngineRpcError(-32602, "No active Codex turn.")
          return session.turn.approval(method, params, wireId)
        },
        disconnected() {
          if (connection !== rpc) return
          connection = undefined
          opening = undefined
          for (const session of sessions.values()) forget(session)
        },
      },
      protocol,
    )
    connection = rpc
    try {
      const version = await initializeCodex(rpc)
      return { rpc, version }
    } catch (error) {
      await rpc.close()
      throw error
    }
  }

  function connect() {
    if (closed) throw new EngineNotReadyError("Codex is closed.")
    if (!opening) {
      const attempt = open()
      opening = attempt
      void attempt.catch(() => {
        if (opening === attempt) opening = undefined
      })
    }
    return opening
  }

  async function bind(input: Bind, attach = false, fork?: Fork) {
    const { appSessionId, cwd, engineSessionId } = input
    const existing = sessions.get(appSessionId)
    if (existing) {
      if (
        existing.binding.engineSessionId !== engineSessionId ||
        existing.binding.cwd !== cwd
      )
        throw new EngineSessionStateError("Codex session binding conflict.")
      return existing.binding
    }
    const { rpc } = await connect()
    const controls = await models(rpc)
    const cutoff =
      fork && (await forkPrefix(rpc, fork.parent, fork.throughTurnId))
    const source = fork?.parent.engineSessionId ?? engineSessionId
    if (engineSessionId && threads.has(engineSessionId))
      throw new EngineSessionStateError("Codex thread is already bound.")
    const method = fork
      ? "thread/fork"
      : engineSessionId
        ? "thread/resume"
        : "thread/start"
    input.recordIntent?.()
    const result = await request(rpc, method, {
      cwd,
      approvalsReviewer: "user",
      ...(source && { threadId: source, excludeTurns: true }),
      ...(cutoff && { lastTurnId: cutoff.lastTurnId }),
      ...(input.selectedModel && { model: input.selectedModel }),
    })
    const thread = record(result.thread)
    const threadId = identifier(thread.id)
    if (threads.has(threadId) || threadId === fork?.parent.engineSessionId)
      throw new EngineSessionStateError(
        "Codex did not return an independent thread.",
      )
    try {
      if (
        thread.cwd !== cwd ||
        (engineSessionId && threadId !== engineSessionId) ||
        (fork && thread.forkedFromId !== source) ||
        thread.ephemeral === true
      )
        throw new EngineSessionStateError(
          "Invalid Codex thread identity or workspace.",
        )
      const history = attach || fork ? await turns(rpc, threadId) : []
      if (cutoff) verifyFork(cutoff.prefix, history)
      if (connection !== rpc || closed)
        throw new EngineSessionStateError("Codex disconnected.")
      const binding: EngineBinding = {
        engineId: id,
        protocol,
        appSessionId,
        engineSessionId: threadId,
        cwd,
        ...(fork && { forked: true }),
      }
      const session: Session = {
        binding,
        buffered: [],
        starting: false,
        controls: controls.map((model) => ({
          ...model,
          value: input.selectedModel ?? identifier(result.model),
        })),
      }
      if (!fork?.side)
        CodexTurn.replay(appSessionId, history, (event) => emit(session, event))
      emit(session, initialView(session.controls))
      sessions.set(appSessionId, session)
      threads.set(threadId, session)
      return binding
    } catch (error) {
      await unsubscribe(rpc, threadId)
      throw error
    }
  }

  async function unsubscribe(rpc: EngineStdioConnection, threadId: string) {
    try {
      await request(rpc, "thread/unsubscribe", { threadId })
    } catch (error) {
      if (connection === rpc && !(error instanceof EngineRpcError)) throw error
    }
  }

  return {
    id,
    protocol,
    capabilities,
    async connect() {
      await connect()
    },
    async probeCatalog() {
      const { rpc, version } = await connect()
      return {
        agentVersion: version,
        controls: await models(rpc),
        capabilities,
        modelOptions: {},
      }
    },
    async listSessions({ cursor, cwd }) {
      const { rpc } = await connect()
      const page = await request(rpc, "thread/list", {
        cursor,
        cwd,
        modelProviders: [],
      })
      const next = nextCursor(page)
      return {
        historyAccess: "load",
        sessions: rows(page.data)
          .filter((thread) => !thread.parentThreadId && !thread.ephemeral)
          .map((thread) => {
            const title = thread.name ?? thread.preview
            return {
              engineSessionId: identifier(thread.id),
              cwd: identifier(thread.cwd),
              ...(typeof title === "string" && title && { title }),
              ...(typeof thread.updatedAt === "number" && {
                updatedAt: new Date(thread.updatedAt * 1000).toISOString(),
              }),
            }
          }),
        ...(next && { nextCursor: next }),
      }
    },
    attachSession: (input) => bind(input, true),
    bind: (input) => bind(input),
    forkAtTurn: (input) =>
      bind(
        {
          cwd: input.parent.cwd,
          appSessionId: input.appSessionId,
          recordIntent: input.recordIntent,
        },
        false,
        input,
      ),
    isConnected: (binding) => !!current(binding),
    configControls: (binding) => current(binding)?.controls ?? [],
    async configure(binding, configId, value, onSelected) {
      const session = current(binding)
      const control = session?.controls[0]
      if (
        !session ||
        !control ||
        configId !== "model" ||
        session.turn ||
        session.starting ||
        !control.options.some((option) => option.value === value)
      )
        return false
      onSelected?.("selectedModel", value)
      session.controls = [{ ...control, value }]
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
      if (!session) throw new EngineSessionStateError("Unknown Codex session.")
      session.listener = listener
      for (const event of session.buffered.splice(0)) listener(event)
      return () => {
        if (session.listener === listener) delete session.listener
      }
    },
    async send(binding, input, beforeDispatch) {
      const session = current(binding)
      const rpc = connection
      if (!session || !rpc || session.turn || session.starting)
        return { status: "rejected", reason: "Codex is unavailable or busy." }
      if (input.content?.attachments.length)
        return {
          status: "rejected",
          reason: "Codex App Server does not support attachments here.",
        }
      const rejected = beforeDispatch?.()
      if (rejected) return rejected
      const text = promptText(input)
      session.starting = true
      try {
        const result = await request(rpc, "turn/start", {
          threadId: binding.engineSessionId,
          input: [{ type: "text", text }],
          model: input.modelSelection?.model ?? session.controls[0]?.value,
        })
        const turn = new CodexTurn(
          binding.appSessionId,
          identifier(record(result.turn).id),
          (event) => emit(session, event),
        )
        session.turn = turn
        emit(session, {
          type: "turn.status",
          turnId: turn.turnId,
          status: "running",
        })
        return { status: "accepted", turnId: turn.turnId }
      } catch (error) {
        if (error instanceof EngineRpcError)
          return { status: "rejected", reason: error.message }
        throw error
      } finally {
        session.starting = false
      }
    },
    async cancel(binding, turnId) {
      const active = current(binding)?.turn
      if (!connection || !active || active.turnId !== turnId)
        return { status: "not_running" }
      await request(connection, "turn/interrupt", {
        threadId: binding.engineSessionId,
        turnId: active.nativeId,
      })
      return { status: "requested" }
    },
    hasPendingInteractions: (binding) =>
      current(binding)?.turn?.waiting ?? false,
    async respondPermission(binding, response) {
      return current(binding)?.turn?.respond(response) ?? false
    },
    async releaseBinding(binding) {
      const session = current(binding)
      if (!session) return
      forget(session)
      if (connection) await unsubscribe(connection, binding.engineSessionId)
    },
    async close() {
      closed = true
      await connection?.close()
    },
  }
}
