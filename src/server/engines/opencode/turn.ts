import { randomBytes, randomUUID } from "node:crypto"
import { required, row, rows, DirectTurn, type Row } from "../direct.ts"
import type { EngineEvent } from "../engine.ts"
import type { OpenCodeServer } from "./server.ts"

// OpenCode uses time-sortable IDs. A client-supplied prompt ID lets us
// distinguish this reply from other writers on the same project event feed.
function messageId() {
  const time = BigInt.asUintN(48, BigInt(Date.now()) << 12n)
  return `msg_${time.toString(16).padStart(12, "0")}${randomBytes(14).toString("hex")}`
}

function toolKey(part: Row): string | undefined {
  if (typeof part.callID !== "string" || !part.callID.trim()) return
  return `${required(part.messageID)}:${part.callID}`
}

function tool(turn: DirectTurn, part: Row) {
  const state = row(part.state)
  const status =
    state.status === "completed"
      ? "completed"
      : state.status === "error"
        ? "failed"
        : "in_progress"
  turn.tool(toolKey(part) ?? required(part.id), status, {
    name: required(part.tool),
    ...(typeof state.title === "string" && { title: state.title }),
    input: state.input,
    output: state.output ?? state.error,
  })
}

// Only explicit history imports replay messages. Reconnecting a local
// conversation must leave its existing observation journal untouched.
export function openCodeHistory(session: Row, messages: unknown) {
  const events: EngineEvent[] = []
  const cutoff = session.revert
    ? required(row(session.revert).messageID)
    : undefined
  const visible = rows(messages)
  const end = cutoff
    ? visible.findIndex((message) => row(message.info).id === cutoff)
    : visible.length
  if (end < 0) throw new Error("OpenCode history cutoff was not found.")
  let turn: DirectTurn | undefined
  let outcome: "completed" | "failed" | "cancelled" = "failed"
  for (const message of visible.slice(0, end)) {
    const info = row(message.info)
    if (info.sessionID !== session.id)
      throw new Error("Unexpected OpenCode message owner.")
    const parts = rows(message.parts)
    if (info.role === "user") {
      turn?.end(outcome)
      turn = new DirectTurn(
        (event) => events.push(event),
        () => {},
      )
      outcome = "failed"
      events.push({
        type: "input.submitted",
        requestId: `input_${randomUUID()}`,
        turnId: turn.id,
        text: parts
          .filter((p) => !p.synthetic && !p.ignored)
          .map((p) => (p.type === "text" ? p.text : `[${p.type}]`))
          .join("\n"),
      })
    } else if (info.role === "assistant" && turn) {
      if (!row(info.time).completed)
        throw new Error("OpenCode history is still active.")
      for (const part of parts) {
        if (part.type === "text" || part.type === "reasoning")
          turn.text(part.text, part.type === "reasoning")
        else if (part.type === "tool") tool(turn, part)
      }
      outcome = !info.error
        ? "completed"
        : row(info.error).name === "MessageAbortedError"
          ? "cancelled"
          : "failed"
    }
  }
  turn?.end(outcome)
  return events
}

type TurnServer = Pick<OpenCodeServer, "connected" | "request" | "json">

export class OpenCodeTurn {
  readonly #server: TurnServer
  readonly #cwd: string
  readonly #sessionId: string
  readonly #path: string
  readonly #turn: DirectTurn
  readonly #prompt = messageId()
  readonly #stream = new AbortController()
  readonly #assistants = new Set<string>()
  readonly #parts = new Map<string, { reasoning: boolean; length: number }>()
  #dispatched = false
  #cancellation: Promise<void> | undefined

  constructor(
    server: TurnServer,
    cwd: string,
    sessionId: string,
    turn: DirectTurn,
  ) {
    this.#server = server
    this.#cwd = cwd
    this.#sessionId = sessionId
    this.#path = `/session/${encodeURIComponent(sessionId)}`
    this.#turn = turn
  }

  async run(text: string, model: Row | undefined) {
    const signal = this.#stream.signal
    try {
      // Subscribe before admitting a prompt. The HTTP reply owns completion,
      // not a project-wide idle event or the last text fragment.
      const timer = setTimeout(
        () => this.#stream.abort(new Error("OpenCode event stream timed out.")),
        15_000,
      )
      const events = await this.#server
        .request(this.#cwd, "/event", signal)
        .finally(() => clearTimeout(timer))
      if (
        !events.body ||
        !events.headers.get("content-type")?.includes("text/event-stream")
      )
        throw new Error("Expected OpenCode events.")
      this.#dispatched = true
      const result = await Promise.race([
        this.#observe(events.body),
        this.#server
          .request(this.#cwd, `${this.#path}/message`, signal, {
            messageID: this.#prompt,
            model,
            parts: [{ type: "text", text }],
          })
          .then(async (response) => row(await response.json())),
      ])
      const info = row(result.info)
      if (
        info.sessionID !== this.#sessionId ||
        info.parentID !== this.#prompt ||
        info.role !== "assistant"
      )
        throw new Error("OpenCode returned an unrelated reply.")
      for (const part of rows(result.parts)) this.#part(part)
      if (info.error) {
        const error = row(info.error)
        const detail = error.data && row(error.data).message
        this.#turn.end(
          error.name === "MessageAbortedError" ? "cancelled" : "failed",
          String(detail ?? error.name),
        )
      } else this.#turn.end("completed")
    } catch (error) {
      if (this.#cancellation) {
        // The event stream may close before the session abort is acknowledged.
        const cancelled = await this.#cancellation.then(
          () => true,
          () => false,
        )
        if (cancelled) return this.#turn.end("cancelled")
      } else if (
        this.#dispatched &&
        this.#server.connected &&
        !signal.aborted
      ) {
        // Losing the approval channel can leave a headless prompt waiting.
        await this.#server
          .json(this.#cwd, `${this.#path}/abort`, {})
          .catch(() => {})
      }
      this.#turn.end("disconnected", String(error))
    } finally {
      this.#stream.abort()
    }
  }

  async #observe(body: ReadableStream<Uint8Array>): Promise<never> {
    const reader = body.getReader()
    const decoder = new TextDecoder()
    let pending = ""
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) throw new Error("OpenCode event stream closed.")
        const frames = (
          pending + decoder.decode(value, { stream: true })
        ).split(/\r?\n\r?\n/)
        pending = frames.pop() ?? ""
        if (Buffer.byteLength(pending) > 16 * 1024 * 1024)
          throw new Error("Oversized OpenCode event.")
        for (const frame of frames) {
          const data = frame
            .split(/\r?\n/)
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5))
            .join("\n")
          if (data && !this.#turn.ended)
            await this.#event(row(JSON.parse(data)))
        }
      }
    } finally {
      reader.releaseLock()
    }
  }

  async #event(event: Row) {
    const props = row(event.properties ?? {})
    if (event.type === "message.updated") {
      const info = row(props.info)
      if (
        info.sessionID === this.#sessionId &&
        info.role === "assistant" &&
        info.parentID === this.#prompt
      )
        this.#assistants.add(required(info.id))
      return
    }
    if (event.type === "message.part.updated") {
      const part = row(props.part)
      if (
        part.sessionID === this.#sessionId &&
        this.#assistants.has(String(part.messageID))
      )
        this.#part(part)
      return
    }
    if (props.sessionID !== this.#sessionId) return
    if (
      event.type === "message.part.delta" &&
      props.field === "text" &&
      this.#assistants.has(String(props.messageID))
    ) {
      const part = this.#parts.get(String(props.partID))
      if (part && typeof props.delta === "string") {
        this.#turn.text(props.delta, part.reasoning)
        part.length += props.delta.length
      }
    } else if (event.type === "permission.asked") {
      const key = required(props.id)
      const path = `/permission/${encodeURIComponent(key)}/reply`
      const tool = props.tool ? row(props.tool) : undefined
      if (tool && !this.#assistants.has(String(tool.messageID))) return
      if (!tool && !this.#assistants.size) return
      const call = tool && toolKey(tool)
      const description = `${required(props.permission)}\n${JSON.stringify(props.patterns)}\n${JSON.stringify(props.metadata)}`
      this.#turn.ask(
        key,
        description,
        async (allow) => {
          try {
            await this.#server.json(this.#cwd, path, {
              reply: allow ? "once" : "reject",
            })
          } catch (cause) {
            this.#stream.abort(cause)
            throw cause
          }
        },
        call ? { key: call } : undefined,
      )
    } else if (event.type === "permission.replied") {
      this.#turn.expire(required(props.requestID))
    } else if (event.type === "question.asked") {
      await this.#server.json(
        this.#cwd,
        `/question/${encodeURIComponent(required(props.id))}/reject`,
        {},
      )
    }
  }

  #part(part: Row) {
    const key = required(part.id)
    if (part.type === "text" || part.type === "reasoning") {
      const current = this.#parts.get(key) ?? {
        length: 0,
        reasoning: part.type === "reasoning",
      }
      this.#parts.set(key, current)
      if (typeof part.text === "string" && part.text.length > current.length) {
        this.#turn.text(part.text.slice(current.length), current.reasoning)
        current.length = part.text.length
      }
    } else if (part.type === "tool") tool(this.#turn, part)
  }

  async cancel() {
    if (this.#turn.ended) return
    this.#cancellation ??= this.#requestCancellation()
    await this.#cancellation
  }

  async #requestCancellation() {
    if (this.#dispatched) {
      try {
        await this.#server.json(this.#cwd, `${this.#path}/abort`, {})
      } catch (error) {
        this.#cancellation = undefined
        throw error
      }
    }
    this.#stream.abort()
  }

  async close() {
    if (this.#turn.ended) return
    try {
      await this.cancel()
    } finally {
      this.#stream.abort()
    }
  }
}
