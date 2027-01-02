import type { DatabaseSync } from "node:sqlite"
import { PersistContext, type ThreadStore } from "../core/thread-store.ts"
import { isMateId, isMateProfile, type MateKernel } from "../mates/index.ts"
import type { MateDirectory, MateTaskPage } from "../protocol/mate-mode.ts"
import { ConfigurationError } from "./config-errors.ts"
import type { ServerHandlers } from "./session-handler-contract.ts"
import type { SessionSidebarStore } from "./session-sidebar-store.ts"
import type { createSessionMateMode } from "./session-mate-mode.ts"

export function desktopDefaultMate(database: DatabaseSync) {
  database.exec(`CREATE TABLE IF NOT EXISTS mate_desktop_default (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1), mate_id TEXT NOT NULL
  ) STRICT`)
  const row = database.prepare("SELECT mate_id FROM mate_desktop_default").get()
  return typeof row?.mate_id === "string" ? row.mate_id : undefined
}

export function createMateDirectory(options: {
  database: DatabaseSync
  kernel: MateKernel
  defaultMateId: string
  createSession: ServerHandlers["createSession"]
  resolveMateWork: ReturnType<typeof createSessionMateMode>["resolveMateWork"]
  store: ThreadStore
  sidebar: SessionSidebarStore
  tasks: {
    runningCounts(): Map<string, number>
    page(source: string, before?: number): Promise<MateTaskPage>
  }
  changed(): void
  created(sessionId: string): void
}) {
  const { database, kernel, defaultMateId, store, sidebar, tasks } = options
  // A normal coding session may also have a Mate profile. Only conversations
  // opened here or explicitly used for coordination belong in this directory.
  database.exec(`CREATE TABLE IF NOT EXISTS mate_chats (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE
  ) STRICT`)
  const sources = `SELECT session_id FROM mate_chats
      UNION SELECT session_id FROM super_agent_sessions
      UNION SELECT source FROM mate_tasks`
  async function conversations() {
    const ids = database
      .prepare(`SELECT session_id FROM (${sources}) JOIN sessions ON sessions.id=session_id
        ORDER BY sessions.updated_at DESC, session_id`)
      .all()
    if (!ids.length) return []
    const { entries } = await sidebar.read()
    const running = tasks.runningCounts()
    const chats: MateDirectory["conversations"][number][] = []
    for (const row of ids) {
      const sessionId = String(row.session_id)
      if (entries[sessionId]?.archived) continue
      const metadata = await store.readThreadMetadata(sessionId)
      if (!metadata?.mateId) continue
      const work = await options.resolveMateWork(metadata)
      if (!work) continue
      const title = entries[sessionId]?.title ?? metadata.title
      chats.push({
        sessionId,
        mateId: metadata.mateId,
        ...(title && { title }),
        mode: work.mode,
        running: running.get(sessionId) ?? 0,
      })
    }
    return chats
  }
  return {
    async list(): Promise<MateDirectory> {
      const mates: MateDirectory["mates"][number][] = []
      let cursor: string | undefined
      do {
        const page = await kernel.listMates(cursor ? { cursor } : {})
        for (const {
          id,
          currentRevision: { name, role },
        } of page.mates)
          mates.push({ id, name, role })
        cursor = page.nextCursor
      } while (cursor)
      return { defaultMateId, mates, conversations: await conversations() }
    },
    async create(profile: unknown) {
      if (!isMateProfile(profile))
        throw new ConfigurationError("Invalid Mate profile.")
      // Preserve the original coding default across restarts before introducing
      // a second profile. Explicit configuration still wins at startup.
      database
        .prepare("INSERT OR IGNORE INTO mate_desktop_default VALUES (1, ?)")
        .run(defaultMateId)
      const { mate } = await kernel.createMate(profile)
      options.changed()
      return { mateId: mate.id }
    },
    async open(mateId: unknown) {
      if (typeof mateId !== "string" || !isMateId(mateId))
        throw new ConfigurationError("Invalid Mate id.")
      const { mate } = await kernel.readMate({ mateId })
      if (!mate) throw new ConfigurationError("Unknown Mate.")
      const existing = (await conversations()).find(
        (chat) => chat.mateId === mateId,
      )
      if (existing) return { sessionId: existing.sessionId }
      const created = await options.createSession(
        { title: mate.currentRevision.name },
        undefined,
        { mateId, mateRevisionId: mate.currentRevision.id },
      )
      if (!created.ok) throw new ConfigurationError(created.error.message)
      const sessionId = created.value.session.id
      // The explicit Mate selection must survive a restart even before input.
      await store.persistThread(sessionId, PersistContext.MateModeSet)
      database.prepare("INSERT INTO mate_chats VALUES (?)").run(sessionId)
      options.created(sessionId)
      options.changed()
      return { sessionId }
    },
    async page(sessionId: unknown, before: unknown) {
      if (
        typeof sessionId !== "string" ||
        (before !== undefined &&
          (typeof before !== "number" ||
            !Number.isSafeInteger(before) ||
            before < 1))
      )
        throw new ConfigurationError("Invalid Mate task request.")
      const metadata = await store.readThreadMetadata(sessionId)
      if (
        !metadata ||
        !database
          .prepare(`SELECT 1 FROM (${sources}) WHERE session_id=?`)
          .get(sessionId) ||
        !(await options.resolveMateWork(metadata)) ||
        (await sidebar.read()).entries[sessionId]?.archived
      )
        throw new ConfigurationError("Unavailable Mate conversation.")
      return tasks.page(sessionId, before)
    },
  }
}
