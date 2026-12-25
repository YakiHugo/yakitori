import type { DatabaseSync } from "node:sqlite"
import type { EngineSessionSnapshot } from "../protocol/engine.ts"
import { acpRecord, acpString } from "../shared/acp-message-content.ts"
import { sidePromptReceipt } from "../shared/acp-side-chat.ts"
import {
  INPUT_CONTEXT_HEADER,
  matchesReplayedInputContext,
} from "../shared/input-context.ts"
import { literalMatches } from "../shared/literal-matches.ts"
import { markdownVisibleText } from "../shared/markdown-visible-text.ts"

type Envelope = EngineSessionSnapshot["events"][number]

// The journal only marks the session dirty. A search folds new chunks in
// batches so a streaming answer doesn't rewrite its accumulated text per token.
export function initializeExternalSearch(db: DatabaseSync): void {
  const exists = db
    .prepare("SELECT 1 FROM sqlite_schema WHERE name='external_search_dirty'")
    .get()
  db.exec(`
    CREATE TABLE IF NOT EXISTS external_search_dirty (
      session_id TEXT PRIMARY KEY REFERENCES external_sessions(id) ON DELETE CASCADE
    ) STRICT;
    CREATE TABLE IF NOT EXISTS external_search_state (
      session_id TEXT PRIMARY KEY REFERENCES external_sessions(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL, replay INTEGER NOT NULL, active_turn TEXT
    ) STRICT;
    CREATE TABLE IF NOT EXISTS external_search_messages (
      session_id TEXT NOT NULL REFERENCES external_sessions(id) ON DELETE CASCADE,
      lane TEXT NOT NULL, first_seq INTEGER NOT NULL, role TEXT NOT NULL, source TEXT, text TEXT NOT NULL,
      PRIMARY KEY(session_id,lane,first_seq)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS external_search_tools (
      session_id TEXT NOT NULL REFERENCES external_sessions(id) ON DELETE CASCADE,
      lane TEXT NOT NULL, tool_id TEXT NOT NULL, first_seq INTEGER NOT NULL,
      title TEXT, input TEXT, output TEXT, content TEXT,
      text TEXT GENERATED ALWAYS AS (coalesce(title,'') || char(10) || coalesce(input,'') || char(10) || coalesce(nullif(content,''),output,'')) VIRTUAL,
      PRIMARY KEY(session_id,lane,tool_id)
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS dirty_external_search AFTER INSERT ON external_events BEGIN
      INSERT INTO external_search_dirty VALUES(NEW.session_id) ON CONFLICT DO NOTHING;
    END;
  `)
  if (!exists)
    db.exec(
      "INSERT INTO external_search_dirty SELECT DISTINCT session_id FROM external_events",
    )
  db.function(
    "external_literal_match",
    { deterministic: true },
    (text, term) =>
      typeof text === "string" &&
      typeof term === "string" &&
      literalMatches(text, term, 1).length
        ? 1
        : 0,
  )
}

export function refreshExternalSearch(db: DatabaseSync): void {
  const dirty = db.prepare("SELECT session_id FROM external_search_dirty").all()
  if (!dirty.length) return
  db.exec("SAVEPOINT refresh_external_search")
  try {
    for (const row of dirty) indexSession(db, String(row.session_id))
    db.exec("RELEASE refresh_external_search")
  } catch (error) {
    db.exec(
      "ROLLBACK TO refresh_external_search; RELEASE refresh_external_search",
    )
    throw error
  }
}

function indexSession(db: DatabaseSync, id: string) {
  const state = db
    .prepare(
      "SELECT seq,replay,active_turn FROM external_search_state WHERE session_id=?",
    )
    .get(id)
  let seq = Number(state?.seq ?? 0)
  let replay = state?.replay === 1
  let activeTurn =
    typeof state?.active_turn === "string" ? state.active_turn : undefined
  const previousEnvelope = db.prepare(
    "SELECT data FROM external_events WHERE session_id=? AND seq=?",
  )
  let previous: Envelope["event"] | undefined
  const saveTool =
    db.prepare(`INSERT INTO external_search_tools(session_id,lane,tool_id,first_seq,title,input,output,content)
    VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(session_id,lane,tool_id) DO UPDATE SET
    title=coalesce(excluded.title,title),input=coalesce(excluded.input,input),
    output=coalesce(excluded.output,output),content=coalesce(excluded.content,content)`)
  // Each lane is an observed turn or the latest engine history replay.
  const open = new Map<string, { first: number; role: string; text: string }>()
  const readLast =
    db.prepare(`SELECT first_seq,role,CASE WHEN role=? THEN coalesce(source,text) END AS previous
    FROM external_search_messages WHERE session_id=? AND lane=? ORDER BY first_seq DESC LIMIT 1`)
  const write =
    db.prepare(`INSERT INTO external_search_messages VALUES(?,?,?,?,?,?)
    ON CONFLICT(session_id,lane,first_seq) DO UPDATE SET source=excluded.source,text=excluded.text`)
  const close = (lane: string) => {
    const message = open.get(lane)
    if (message) {
      const markdown = message.role.startsWith("assistant:")
      const replayedInput =
        lane === "replay" && message.role.startsWith("user:")
      const requestId = replayedInput
        ? sidePromptReceipt(message.text)
        : undefined
      let authored: unknown =
        requestId &&
        db
          .prepare(
            `SELECT json_extract(r.data,'$.input.text') AS text
        FROM external_requests r JOIN external_side_contexts c USING (session_id)
        WHERE r.session_id=? AND r.request_id=?`,
          )
          .get(id, requestId)?.text
      if (
        replayedInput &&
        typeof authored !== "string" &&
        message.text.includes(INPUT_CONTEXT_HEADER)
      ) {
        for (const row of db
          .prepare(
            `SELECT json_extract(data,'$.input.text') AS text,
              json_extract(data,'$.input.content.references') AS refs
        FROM external_requests
        WHERE session_id=? AND json_extract(data,'$.input.content.references') IS NOT NULL`,
          )
          .all(id)) {
          if (typeof row.text !== "string" || typeof row.refs !== "string")
            continue
          const refs: unknown = JSON.parse(row.refs)
          if (
            Array.isArray(refs) &&
            matchesReplayedInputContext(message.text, row.text, refs)
          ) {
            authored = row.text
            break
          }
        }
      }
      write.run(
        id,
        lane,
        message.first,
        message.role,
        markdown || replayedInput ? message.text : null,
        markdown
          ? markdownVisibleText(message.text)
          : typeof authored === "string"
            ? authored
            : message.text,
      )
    }
    open.delete(lane)
  }
  for (const row of db
    .prepare(
      "SELECT data FROM external_events WHERE session_id=? AND seq>? ORDER BY seq",
    )
    .iterate(id, seq)) {
    const envelope: Envelope = JSON.parse(String(row.data))
    const event = envelope.event
    // A legacy journal may contain a synthesized delta immediately after its
    // raw ACP chunk. The pair may straddle two independent searches.
    if (!previous && seq && event.type === "message.delta") {
      const row = previousEnvelope.get(id, seq)
      if (row) previous = (JSON.parse(String(row.data)) as Envelope).event
    }
    const prior = previous
    previous = event
    seq = envelope.seq
    const update = event.type === "session.update" ? event.update : undefined
    const fromReplay =
      event.type === "session.update" && event.replayed === true
    if (fromReplay && !replay) {
      open.delete("replay")
      db.prepare(
        "DELETE FROM external_search_messages WHERE session_id=? AND lane='replay'",
      ).run(id)
      db.prepare(
        "DELETE FROM external_search_tools WHERE session_id=? AND lane='replay'",
      ).run(id)
      replay = true
    } else if (!fromReplay && update?.sessionUpdate === "session_initialized")
      replay = false
    if (event.type === "turn.status") {
      if (event.status === "accepted" || event.status === "running")
        activeTurn = event.turnId
      else if (event.turnId === activeTurn) activeTurn = undefined
    }
    // Older observations sometimes omitted turnId on a raw ACP update.
    const turn = "turnId" in event ? (event.turnId ?? activeTurn) : activeTurn
    const lane = fromReplay ? "replay" : turn && `turn:${turn}`
    if (!lane) continue
    const kind = update?.sessionUpdate
    const tool =
      kind === "tool_call" || kind === "tool_call_update"
        ? update
        : event.type === "permission.requested"
          ? event.toolCall
          : undefined
    if (tool) {
      const toolId =
        acpString(tool.toolCallId) ??
        (event.type === "permission.requested" ? event.requestId : undefined)
      if (toolId) saveTool.run(id, lane, toolId, seq, ...toolSearchFields(tool))
    }
    const part = searchFragment(event, prior, activeTurn, seq)
    if (!part) continue
    const [role, fragment] = part
    let message = open.get(lane)
    if (!message) {
      const last = readLast.get(role, id, lane)
      message = {
        first: last?.role === role ? Number(last.first_seq) : seq,
        role,
        text: typeof last?.previous === "string" ? last.previous : "",
      }
      open.set(lane, message)
    }
    if (message.role !== role) {
      close(lane)
      message = { first: seq, role, text: "" }
      open.set(lane, message)
    }
    message.text += fragment
  }
  for (const lane of open.keys()) close(lane)
  db.prepare(
    "INSERT INTO external_search_state VALUES(?,?,?,?) ON CONFLICT(session_id) DO UPDATE SET seq=excluded.seq,replay=excluded.replay,active_turn=excluded.active_turn",
  ).run(id, seq, Number(replay), activeTurn ?? null)
  db.prepare("DELETE FROM external_search_dirty WHERE session_id=?").run(id)
}

function toolSearchFields(tool: Record<string, unknown>) {
  const input = acpRecord(tool.rawInput)
  const content =
    Array.isArray(tool.content) && tool.content.length
      ? tool.content
          .flatMap((part) => {
            const item = acpRecord(part)
            if (item.type === "terminal" && typeof item.terminalId === "string")
              return [`Terminal ${item.terminalId}`]
            if (item.type === "diff" && typeof item.path === "string")
              return [item.path]
            const block = acpRecord(item.content)
            return item.type === "content" &&
              block.type === "text" &&
              typeof block.text === "string"
              ? [block.text]
              : []
          })
          .join("\n")
      : null
  // ACP updates replace supplied fields. Omitted fields, including the empty
  // content list on a status-only update, preserve the previous display.
  return [
    acpString(tool.title) ?? null,
    tool.rawInput == null
      ? null
      : [
          input.CommandLine,
          input.command,
          input.cmd,
          input.Path,
          input.path,
          input.filePath,
          input.file_path,
          input.pattern,
          input.query,
          input.url,
        ]
          .filter((value) => typeof value === "string")
          .join("\n"),
    tool.rawOutput == null
      ? null
      : (acpString(tool.rawOutput) ??
        acpString(acpRecord(tool.rawOutput).output) ??
        ""),
    content,
  ] as const
}

function searchFragment(
  event: Envelope["event"],
  previous: Envelope["event"] | undefined,
  activeTurn: string | undefined,
  seq: number,
): readonly [string, string] | undefined {
  const boundary = ["boundary", ""] as const
  if (event.type === "input.submitted")
    return [`user:${event.requestId}`, event.text]
  if (event.type === "turn.status")
    return event.status === "running" || event.status === "accepted"
      ? undefined
      : boundary
  if (event.type === "permission.requested") return boundary
  if (event.type === "message.delta") {
    if (event.channel === "reasoning") return boundary
    if (
      previous?.type === "session.update" &&
      !previous.replayed &&
      (previous.turnId ?? activeTurn) === event.turnId &&
      previous.update.sessionUpdate === "agent_message_chunk"
    ) {
      const raw = acpRecord(previous.update.content)
      if (raw.type === "text" && raw.text === event.text) return undefined
    }
    return ["assistant:", event.text]
  }
  if (event.type !== "session.update") return undefined
  const { sessionUpdate, messageId } = event.update
  if (
    sessionUpdate === "tool_call" ||
    sessionUpdate === "tool_call_update" ||
    sessionUpdate === "plan" ||
    sessionUpdate === "agent_thought_chunk"
  )
    return boundary
  const assistant = sessionUpdate === "agent_message_chunk"
  if (!assistant && !(event.replayed && sessionUpdate === "user_message_chunk"))
    return undefined
  const content = acpRecord(event.update.content)
  if (content.type === "text" && typeof content.text === "string")
    return [
      `${assistant ? "assistant" : "user"}:${acpString(messageId) ?? ""}`,
      content.text,
    ]
  const resource = acpRecord(content.resource)
  if (content.type === "resource" && typeof resource.text === "string")
    return [`resource:${seq}`, resource.text]
  return boundary
}
