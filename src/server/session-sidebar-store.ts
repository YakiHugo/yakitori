import { conflict } from "./thread-handler-errors.ts"
import type { DatabaseSync, StatementSync } from "node:sqlite"
import type { SessionDatabase } from "../core/session-database.ts"
import { SqliteThreadStore } from "../core/sqlite-thread-store.ts"
import {
  compareRecentSessions,
  compareSectionSessions,
  type SessionOrderKey,
} from "../shared/session-order.ts"
import { externalSidebarAtSql } from "./external-session-catalog.ts"
import type {
  ThreadStore,
  ThreadStoreListInput,
  ThreadStoreSearchInput,
} from "../core/thread-store.ts"
import type {
  SessionPresentation,
  SessionSidebar,
  SidebarChange,
} from "../protocol/sidebar.ts"
import { sessionEntries } from "./session-navigation.ts"
import {
  changeSessionSidebar,
  emptySessionSidebar,
  presentSession,
  sidebarCursor,
  sessionInView,
  startAfterSidebarCursor,
} from "./session-sidebar.ts"

import { initializeSidebarTables } from "./session-directory.ts"

export async function createSessionStorage(
  owner: SessionDatabase,
  onProjectionProgress?: (processed: number) => void,
) {
  const store = SqliteThreadStore.using(owner, onProjectionProgress)
  try {
    const sidebar = new SessionSidebarStore(store, owner)
    return { store, sidebar }
  } catch (error) {
    await store.close()
    throw error
  }
}
type SessionFilter = { archived?: boolean; sectionId?: string | null }
export class SessionSidebarStore {
  readonly #threads: ThreadStore
  readonly #db?: DatabaseSync
  readonly #store?: SqliteThreadStore
  readonly #externalMetadata?: StatementSync
  readonly #staged = new Map<string, SessionPresentation>()
  #memory = emptySessionSidebar()
  #tail = Promise.resolve()
  constructor(threads: ThreadStore, owner?: SessionDatabase) {
    this.#threads = threads
    if (!owner) return
    if (!(threads instanceof SqliteThreadStore))
      throw new Error("Durable sidebar requires a SQLite thread store.")
    this.#store = threads
    const db = owner.connection
    this.#db = db
    db.exec("BEGIN IMMEDIATE")
    try {
      initializeSidebarTables(db)
      db.exec(`CREATE TEMP TABLE IF NOT EXISTS staged_sidebar(thread_id TEXT PRIMARY KEY,title TEXT,archived INTEGER CHECK(archived IN (0,1)),section_id TEXT,section_position INTEGER) STRICT;
        CREATE TEMP TRIGGER IF NOT EXISTS publish_sidebar AFTER INSERT ON main.sessions BEGIN
          INSERT INTO sidebar_entries(thread_id,title,archived,section_id,section_position)
          SELECT thread_id,title,archived,section_id,section_position FROM staged_sidebar WHERE thread_id=NEW.id;
          DELETE FROM staged_sidebar WHERE thread_id=NEW.id;
        END;`)
      db.exec("COMMIT")
    } finally {
      if (db.isTransaction) db.exec("ROLLBACK")
    }
    if (
      db
        .prepare(
          "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='external_sessions'",
        )
        .get()
    ) {
      this.#externalMetadata = db.prepare(
        `SELECT e.id,e.data->>'$.createdAt' AS created_at,${externalSidebarAtSql} AS sidebar_at,e.title
          FROM external_sessions e WHERE e.placement IS NULL`,
      )
    }
    threads.onDiscardStaged = (id) => {
      db.prepare("DELETE FROM staged_sidebar WHERE thread_id=?").run(id)
    }
  }
  #sequence<T>(work: () => T | Promise<T>): Promise<T> {
    const result = this.#tail.then(work)
    this.#tail = result.then(
      () => {},
      () => {},
    )
    return result
  }

  #write(state: SessionSidebar) {
    const db = this.#db
    if (!db) {
      this.#memory = state
      return
    }
    const prior = this.snapshot()
    if (JSON.stringify(state.sections) !== JSON.stringify(prior.sections)) {
      db.exec("DELETE FROM sidebar_sections")
      const section = db.prepare("INSERT INTO sidebar_sections VALUES (?,?,?)")
      state.sections.forEach(({ id, name }, i) => {
        section.run(id, name, i)
      })
    }
    const durable = db.prepare(`INSERT OR REPLACE INTO sidebar_entries
      SELECT id,?,?,?,? FROM session_directory WHERE id=?`)
    const staged = db.prepare(
      "INSERT OR REPLACE INTO staged_sidebar VALUES(?,?,?,?,?)",
    )
    for (const id of Object.keys(prior.entries)) {
      if (Object.hasOwn(state.entries, id)) continue
      db.prepare("DELETE FROM sidebar_entries WHERE thread_id=?").run(id)
      db.prepare("DELETE FROM staged_sidebar WHERE thread_id=?").run(id)
    }
    for (const [id, entry] of Object.entries(state.entries)) {
      if (JSON.stringify(prior.entries[id]) === JSON.stringify(entry)) continue
      const values = [
        entry.title ?? null,
        entry.archived === undefined ? null : Number(entry.archived),
        entry.sectionId ?? null,
        entry.sectionPosition ?? null,
      ]
      if (this.#store?.isStaged(id)) staged.run(id, ...values)
      else durable.run(...values, id)
    }
  }
  snapshot(): SessionSidebar {
    const db = this.#db
    if (!db)
      return {
        ...this.#memory,
        entries: {
          ...this.#memory.entries,
          ...Object.fromEntries(this.#staged),
        },
      }
    const sections = db
      .prepare("SELECT id,name FROM sidebar_sections ORDER BY position")
      .all() as { id: string; name: string }[]
    const entries = Object.fromEntries(
      db
        .prepare(
          "SELECT * FROM sidebar_entries UNION ALL SELECT * FROM staged_sidebar",
        )
        .all()
        .map((row) => [
          String(row.thread_id),
          {
            ...(row.title === null ? {} : { title: String(row.title) }),
            ...(row.archived === null ? {} : { archived: row.archived === 1 }),
            ...(row.section_id === null
              ? {}
              : { sectionId: String(row.section_id) }),
            ...(row.section_position === null
              ? {}
              : { sectionPosition: Number(row.section_position) }),
          },
        ]),
    )
    return { sections, entries }
  }
  async read(): Promise<SessionSidebar> {
    return this.snapshot()
  }
  title(id: string): string | undefined {
    if (!this.#db)
      return (this.#staged.get(id) ?? this.#memory.entries[id])?.title
    const row = this.#db
      .prepare(
        `SELECT title FROM staged_sidebar WHERE thread_id=?
         UNION ALL SELECT title FROM sidebar_entries WHERE thread_id=?`,
      )
      .get(id, id)
    return typeof row?.title === "string" ? row.title : undefined
  }
  async presentation(id: string) {
    if (
      this.#db
        ?.prepare(
          "SELECT 1 FROM session_directory WHERE id=? AND kind='external'",
        )
        .get(id)
    )
      return this.snapshot().entries[id] ?? {}
    const metadata = await this.#threads.readThreadMetadata(id)
    if (!metadata || !sessionEntries([metadata]).length) return {}
    return (await this.read()).entries[id] ?? {}
  }
  async update(
    change: SidebarChange,
    options: { onlyIfUntitled?: boolean } = {},
  ) {
    return this.#sequence(async () => {
      // Assigning positions to an unranked section must preserve exactly the
      // order displayed before the move, including native/engine interleaving.
      const sectionId =
        change.type === "session" || change.type === "move-session"
          ? change.sectionId
          : undefined
      const unranked =
        sectionId &&
        Object.values(this.snapshot().entries).some(
          (entry) =>
            entry.sectionId === sectionId &&
            entry.sectionPosition === undefined,
        )
      const summaries = unranked
        ? new Map(
            (await this.#threads.listThreadSummaries()).map((row) => [
              row.id,
              row,
            ]),
          )
        : undefined
      const { durable: metadata, staged } =
        this.#store?.metadataSnapshot() ??
        (await this.#threads.listThreadMetadata())
      const durableIds = new Set(metadata.map((e) => e.id))
      const sessions: (SessionOrderKey & { title?: string })[] = sessionEntries(
        [
          ...metadata.map((row) => summaries?.get(row.id) ?? row),
          ...staged.filter((e) => !durableIds.has(e.id)),
        ],
      )
      for (const row of this.#externalMetadata?.iterate() ?? [])
        sessions.push({
          id: String(row.id),
          createdAt: new Date(Number(row.created_at)).toISOString(),
          sidebarAt: new Date(Number(row.sidebar_at)).toISOString(),
          ...(typeof row.title === "string" ? { title: row.title } : {}),
        })
      const current = this.snapshot()
      if (options.onlyIfUntitled && change.type === "session") {
        const session = sessions.find((entry) => entry.id === change.sessionId)
        if (
          session !== undefined &&
          (session.title !== undefined ||
            current.entries[session.id]?.title !== undefined)
        )
          return current
      }
      const state = changeSessionSidebar(current, change, sessions)
      if (this.#db) {
        this.#db.exec("BEGIN IMMEDIATE")
        try {
          if (
            this.#externalMetadata &&
            change.type === "session" &&
            change.archived &&
            this.#db
              .prepare(`SELECT 1 WHERE EXISTS (
                SELECT 1 FROM external_activity_turns WHERE session_id=? AND background=0
              ) OR EXISTS (
                SELECT 1 FROM external_requests WHERE session_id=? AND json_extract(data,'$.status') IN ('pending','accepted')
              )`)
              .get(change.sessionId, change.sessionId)
          ) {
            throw conflict(
              "Wait for the active turn to finish before archiving.",
            )
          }
          this.#write(state)
          this.#db.exec("COMMIT")
        } finally {
          if (this.#db.isTransaction) this.#db.exec("ROLLBACK")
        }
        return state
      }
      const stagedIds = new Set(
        staged.filter((e) => !durableIds.has(e.id)).map((e) => e.id),
      )
      const persisted: SessionSidebar = {
        sections: state.sections,
        entries: Object.fromEntries(
          Object.entries(state.entries).filter(([id]) => !stagedIds.has(id)),
        ),
      }
      this.#write(persisted)
      for (const id of stagedIds) {
        const entry = state.entries[id]
        if (entry) this.#staged.set(id, entry)
        else this.#staged.delete(id)
      }
      return state
    })
  }
  discardStaged(id: string): Promise<void> {
    return this.#sequence(() => {
      this.#staged.delete(id)
    })
  }
  async publish(id: string, openWriter: () => Promise<void>) {
    await this.#sequence(async () => {
      await openWriter()
      const entry = this.#staged.get(id)
      if (entry)
        this.#memory = {
          ...this.#memory,
          entries: { ...this.#memory.entries, [id]: entry },
        }
      this.#staged.delete(id)
    })
  }
  async delete(id: string, remove: () => Promise<void>) {
    await this.#sequence(async () => {
      await remove()
      const entries = { ...this.#memory.entries }
      delete entries[id]
      this.#memory = { ...this.#memory, entries }
      this.#staged.delete(id)
    })
  }
  async listSessions(input: ThreadStoreListInput & SessionFilter = {}) {
    const summaries = await this.#threads.listThreadSummaries()
    const sidebar = await this.read()
    const view = { ...input, archived: input.archived ?? false }
    const entries = sessionEntries(summaries)
      .filter((thread) => thread.placement !== "side")
      .map((entry) => presentSession(entry, sidebar))
      .filter((entry) => sessionInView(entry, view))
    const ordered = typeof input.sectionId === "string"
    const matching = entries
      .filter(
        (thread) =>
          (input.workingDirectory === undefined ||
            thread.workingDirectory === input.workingDirectory) &&
          (input.projectId === undefined ||
            thread.projectId === input.projectId),
      )
      .sort(ordered ? compareSectionSessions : compareRecentSessions)
    const start = startAfterSidebarCursor(matching, input.cursor, ordered)
    const limit = input.limit ?? 50
    const threads = matching.slice(start, start + limit)
    const last = threads.at(-1)
    return {
      threads: structuredClone(threads),
      ...(last !== undefined && start + limit < matching.length
        ? { nextCursor: sidebarCursor(last) }
        : {}),
    }
  }

  async searchSessions(
    input: Omit<ThreadStoreSearchInput, "threadIds" | "titles"> & SessionFilter,
  ) {
    const sidebar = await this.read()
    const { durable } = await this.#threads.listThreadMetadata()
    const entries = sessionEntries(durable)
      .filter((thread) => thread.placement !== "side")
      .map((entry) => presentSession(entry, sidebar))
      .filter((entry) => sessionInView(entry, input))
    const result = await this.#threads.searchThreads({
      ...input,
      threadIds: entries.map((e) => e.id),
      titles: Object.fromEntries(
        entries.flatMap((e) =>
          e.title === undefined ? [] : [[e.id, e.title]],
        ),
      ),
    })
    return {
      ...result,
      matches: result.matches.map((m) => ({
        ...m,
        summary: { ...m.summary, ...sidebar.entries[m.summary.id] },
      })),
    }
  }
}
