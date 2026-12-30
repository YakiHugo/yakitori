import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { describe, expect, it } from "vitest"
import { isYakitoriError } from "../../src/kernel/errors.ts"
import {
  createSqliteProjectStore,
  InvalidProjectCursorError,
  ProjectMoveOutcome,
  type SqliteProjectStore,
} from "../../src/server/sqlite-project-store.ts"

function memoryStore(): SqliteProjectStore {
  return createSqliteProjectStore(":memory:")
}

describe("sqlite project store", () => {
  it("moves projects with dense renumbering", async () => {
    const store = memoryStore()
    try {
      const ids: string[] = []
      for (const name of ["a", "b", "c"]) {
        const created = await store.createProject({
          name,
          roots: [`/p/${name}`],
        })
        ids.push(created.project.id)
      }
      const [a, b, c] = ids as [string, string, string]

      expect(await store.moveProject(c, 0)).toBe(ProjectMoveOutcome.Moved)
      const page = await store.listProjects()
      expect(page.projects.map((project) => project.id)).toEqual([c, a, b])
      expect(page.projects.map((project) => project.position)).toEqual([
        0, 1, 2,
      ])

      expect(await store.moveProject(c, 0)).toBe(ProjectMoveOutcome.Unchanged)
      const error = await store
        .moveProject(a, 5)
        .catch((caught: unknown) => caught)
      expect(isYakitoriError(error) && error.code === "invalid_argument").toBe(
        true,
      )
    } finally {
      store.close()
    }
  })

  it("cascades roots on delete while idempotency keys survive", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "yakitori-projects-"))
    try {
      const databasePath = join(rootDir, "projects.sqlite")
      const store = createSqliteProjectStore(databasePath)
      const created = await store.createProject({
        name: "alpha",
        roots: ["/p/a", "/p/b"],
        idempotencyKey: "key-1",
      })
      expect(await store.deleteProject(created.project.id)).toBe(true)
      store.close()

      const database = new DatabaseSync(databasePath)
      try {
        expect(
          database.prepare("SELECT COUNT(*) AS count FROM projects").get(),
        ).toMatchObject({ count: 0 })
        expect(
          database.prepare("SELECT COUNT(*) AS count FROM project_roots").get(),
        ).toMatchObject({ count: 0 })
        expect(
          database
            .prepare(
              "SELECT project_id FROM project_idempotency_keys WHERE key = 'key-1'",
            )
            .get(),
        ).toMatchObject({ project_id: created.project.id })
      } finally {
        database.close()
      }
    } finally {
      await rm(rootDir, { recursive: true, force: true })
    }
  })

  it("sorts pinned projects ahead of unpinned ones across pages", async () => {
    const store = memoryStore()
    try {
      const ids: string[] = []
      for (const name of ["a", "b", "c"]) {
        const created = await store.createProject({
          name,
          roots: [`/p/${name}`],
        })
        ids.push(created.project.id)
      }
      const [, b, c] = ids as [string, string, string]
      await store.updateProject(c, { pinned: true })
      await store.updateProject(b, { pinned: true })

      const first = await store.listProjects({ limit: 2 })
      expect(first.projects.map((project) => project.id)).toEqual([b, c])
      expect(first.nextCursor).toBe(`1|2|${c}`)

      const second = await store.listProjects({
        limit: 2,
        ...(first.nextCursor === undefined ? {} : { cursor: first.nextCursor }),
      })
      expect(second.projects.map((project) => project.name)).toEqual(["a"])
      expect(second.projects[0]?.pinned).toBe(false)
      expect(second.nextCursor).toBeUndefined()
      for (const cursor of [
        `2|1|${first.projects[1]?.id}`,
        `0|01|${first.projects[1]?.id}`,
        `0|-1|${first.projects[1]?.id}`,
        `0|1|${first.projects[1]?.id}|extra`,
      ]) {
        await expect(store.listProjects({ cursor })).rejects.toBeInstanceOf(
          InvalidProjectCursorError,
        )
      }
    } finally {
      store.close()
    }
  })
})
