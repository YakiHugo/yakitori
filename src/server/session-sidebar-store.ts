import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { acquireOwnedLock, releaseOwnedLock } from "../core/file-lock.ts"
import { JsonlThreadStore } from "../core/jsonl-thread-store.ts"
import { atomicWrite, durableRemove, pathExists } from "../core/rollout-io.ts"
import { isRecord } from "../core/rollout-schema.ts"
import {
  compareThreadSummaries,
  startAfterThreadCursor,
  threadCursor,
} from "../core/thread-search.ts"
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
  compareSectionSessions,
  emptySessionSidebar,
  presentSession,
  sectionSessionCursor,
  sessionInView,
  startAfterSectionCursor,
} from "./session-sidebar.ts"

export function createSessionStorage(root: string) {
  const store: JsonlThreadStore = new JsonlThreadStore({
    root,
    lifecycle: {
      publish: (id, open) => sidebar.publish(id, open),
      discardStaged: (id) => sidebar.discardStaged(id),
      delete: (id, remove) => sidebar.delete(id, remove),
    },
  })
  const sidebar = new SessionSidebarStore(store, root)
  return { store, sidebar }
}

type SessionFilter = { archived?: boolean; sectionId?: string | null }
export class SessionSidebarStore {
  readonly #threads: ThreadStore
  readonly #root: string | undefined
  readonly #staged = new Map<string, SessionPresentation>()
  #memory = emptySessionSidebar()
  #tail = Promise.resolve()
  constructor(threads: ThreadStore, root?: string) {
    this.#threads = threads
    this.#root = root
  }
  // Queue local contenders before flock so waiting calls cannot exhaust the
  // worker pool needed to finish the current owner's filesystem operations.
  #sequence<T>(work: () => T | Promise<T>): Promise<T> {
    const result = this.#tail.then(work)
    this.#tail = result.then(
      () => {},
      () => {},
    )
    return result
  }

  #withSidebar<T>(work: () => Promise<T>): Promise<T> {
    return this.#sequence(async () => {
      if (this.#root === undefined) return work()
      const lock = await acquireOwnedLock(
        join(this.#root, "sidebar.lock"),
        "Sidebar is being updated.",
        false,
        true,
      )
      try {
        return await work()
      } finally {
        await releaseOwnedLock(lock)
      }
    })
  }

  async #write(sidebar: SessionSidebar) {
    if (this.#root)
      await atomicWrite(
        join(this.#root, "session-sidebar.json"),
        JSON.stringify(sidebar),
      )
    else this.#memory = sidebar
  }
  async #readDurableSessionSidebar(): Promise<SessionSidebar> {
    if (!this.#root) return this.#memory
    try {
      // Canonical UI state is separate from the disposable search projection.
      const value: unknown = JSON.parse(
        await readFile(join(this.#root, "session-sidebar.json"), "utf8"),
      )
      if (
        !isRecord(value) ||
        !Array.isArray(value.sections) ||
        !isRecord(value.entries) ||
        !value.sections.every(
          (section) =>
            isRecord(section) &&
            typeof section.id === "string" &&
            typeof section.name === "string",
        ) ||
        !Object.values(value.entries).every(
          (entry) =>
            isRecord(entry) &&
            (entry.title === undefined || typeof entry.title === "string") &&
            (entry.archived === undefined ||
              typeof entry.archived === "boolean") &&
            (entry.sectionId === undefined ||
              typeof entry.sectionId === "string") &&
            (entry.sectionPosition === undefined ||
              (typeof entry.sectionPosition === "number" &&
                Number.isSafeInteger(entry.sectionPosition))),
        )
      ) {
        throw new Error("Invalid session sidebar state.")
      }
      return value as SessionSidebar
    } catch (error) {
      if (isRecord(error) && error.code === "ENOENT")
        return emptySessionSidebar()
      throw error
    }
  }

  async read(): Promise<SessionSidebar> {
    // A fresh workspace has no durable navigation. Reading it must not create a lock file.
    if (
      this.#root &&
      !(await pathExists(join(this.#root, "session-sidebar.json")))
    )
      return { sections: [], entries: Object.fromEntries(this.#staged) }
    return this.#withSidebar(async () => {
      const state = await this.#readDurableSessionSidebar()
      return {
        ...state,
        entries: { ...state.entries, ...Object.fromEntries(this.#staged) },
      }
    })
  }
  async presentation(id: string) {
    const metadata = await this.#threads.readThreadMetadata(id)
    if (!metadata || !sessionEntries([metadata]).length) return {}
    return (await this.read()).entries[id] ?? {}
  }
  async update(
    change: SidebarChange,
    options: { onlyIfUntitled?: boolean } = {},
  ) {
    return this.#withSidebar(async () => {
      const { durable: metadata, staged } =
        await this.#threads.listThreadMetadata()
      const durableIds = new Set(metadata.map((e) => e.id))
      const sessions = sessionEntries([
        ...metadata,
        ...staged.filter((e) => !durableIds.has(e.id)),
      ])
      const durable = await this.#readDurableSessionSidebar()
      const current = {
        ...durable,
        entries: { ...durable.entries, ...Object.fromEntries(this.#staged) },
      }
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
      const stagedIds = new Set(
        staged.filter((e) => !durableIds.has(e.id)).map((e) => e.id),
      )
      const persisted: SessionSidebar = {
        sections: state.sections,
        entries: Object.fromEntries(
          Object.entries(state.entries).filter(([id]) => !stagedIds.has(id)),
        ),
      }
      if (JSON.stringify(persisted) !== JSON.stringify(durable)) {
        await this.#write(persisted)
      }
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
    await this.#withSidebar(async () => {
      const entry = this.#staged.get(id)
      if (!entry) return openWriter()
      const prior = await this.#readDurableSessionSidebar()
      const path = this.#root && join(this.#root, "session-sidebar.json")
      const existed = path && (await pathExists(path))
      try {
        await this.#write({
          ...prior,
          entries: { ...prior.entries, [id]: entry },
        })
        await openWriter()
      } catch (error) {
        if (path && !existed) await durableRemove(path)
        else await this.#write(prior)
        throw error
      }
      this.#staged.delete(id)
    })
  }
  async delete(id: string, remove: () => Promise<void>) {
    await this.#withSidebar(async () => {
      const before = await this.#readDurableSessionSidebar()
      if (Object.hasOwn(before.entries, id)) {
        const entries = { ...before.entries }
        delete entries[id]
        try {
          await this.#write({ ...before, entries })
          await remove()
        } catch (error) {
          // The unlink can succeed before syncing its directory fails.
          if (await this.#threads.readThreadMetadata(id))
            await this.#write(before)
          throw error
        }
      } else await remove()
      this.#staged.delete(id)
    })
  }
  async listSessions(input: ThreadStoreListInput & SessionFilter = {}) {
    const summaries = await this.#threads.listThreadSummaries()
    const sidebar = await this.read()
    const entries = sessionEntries(summaries)
      .map((entry) => presentSession(entry, sidebar))
      .filter((entry) => sessionInView(entry, input))
    const ordered = typeof input.sectionId === "string"
    const matching = entries
      .filter(
        (thread) =>
          (input.workingDirectory === undefined ||
            thread.workingDirectory === input.workingDirectory) &&
          (input.projectId === undefined ||
            thread.projectId === input.projectId),
      )
      .sort(ordered ? compareSectionSessions : compareThreadSummaries)
    const start = ordered
      ? startAfterSectionCursor(matching, input.cursor)
      : startAfterThreadCursor(matching, input.cursor)
    const limit = input.limit ?? 50
    const threads = matching.slice(start, start + limit)
    const last = threads.at(-1)
    return {
      threads: structuredClone(threads),
      ...(last !== undefined && start + limit < matching.length
        ? {
            nextCursor: ordered
              ? sectionSessionCursor(last)
              : threadCursor(last),
          }
        : {}),
    }
  }

  async searchSessions(
    input: Omit<ThreadStoreSearchInput, "threadIds" | "titles"> & SessionFilter,
  ) {
    const sidebar = await this.read()
    const { durable } = await this.#threads.listThreadMetadata()
    const entries = sessionEntries(durable)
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
