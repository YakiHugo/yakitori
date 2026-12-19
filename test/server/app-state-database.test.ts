import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, expect, it } from "vitest"
import { SqliteGoalStore } from "../../src/core/sqlite-goal-store.ts"
import { initializeSessionJournal } from "../../src/core/sqlite-session-journal.ts"
import { initializeAppStateDatabase } from "../../src/server/session-state-import.ts"

const roots: string[] = []
function openAppStateDatabase(
  paths: Parameters<typeof initializeAppStateDatabase>[1],
) {
  const db = new DatabaseSync(join(paths.sessionStoreRoot, "sessions.sqlite"))
  try {
    initializeSessionJournal(db)
    initializeAppStateDatabase(db, paths)
    return db
  } catch (e) {
    db.close()
    throw e
  }
}
function fixture() {
  const rootDir = mkdtempSync(join(tmpdir(), "yakitori-app-state-"))
  roots.push(rootDir)
  const sessionStoreRoot = join(rootDir, "custom-sessions")
  mkdirSync(sessionStoreRoot)
  return { rootDir, sessionStoreRoot }
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true })
})

function seed(path: string, sql: string) {
  const db = new DatabaseSync(path)
  try {
    db.exec(sql)
  } finally {
    db.close()
  }
}

it.each([
  "individual stores",
  "consolidated app-state.sqlite",
])("imports %s including WAL rows and preserves the queue revision high-water mark across upgrades", (source) => {
  const paths = fixture()
  const projects = join(paths.rootDir, "custom-projects.sqlite")
  seed(
    projects,
    `
    CREATE TABLE projects AS SELECT 'p' AS id, 'project' AS name, '{}' AS metadata,
      3 AS position, 1 AS created_at_ms, 2 AS updated_at_ms;
    CREATE TABLE project_roots AS SELECT 'p' AS project_id, 0 AS position, '/original' AS path;
    CREATE TABLE project_idempotency_keys AS SELECT 'once' AS key, 'p' AS project_id, 1 AS created_at_ms;
  `,
  )
  const original = readFileSync(projects)
  seed(
    join(paths.rootDir, "mates.sqlite"),
    `
    CREATE TABLE mate_events AS SELECT 'm' AS mate_id, 1 AS seq, 'event' AS event_id, '{"event":1}' AS envelope_json;
    CREATE TABLE mate_summaries AS SELECT 'm' AS mate_id, '{"rev":1}' AS summary_json;
  `,
  )
  seed(
    join(paths.sessionStoreRoot, "agent-graph.sqlite"),
    `
    CREATE TABLE thread_spawn_edges AS SELECT 'parent' AS parent_thread_id, 'child' AS child_thread_id, 'closed' AS status;
    INSERT INTO thread_spawn_edges VALUES('parent','gone','open'),('gone','s','closed');
  `,
  )
  seed(
    join(paths.sessionStoreRoot, "thread-goals.sqlite"),
    `
    CREATE TABLE thread_goals AS SELECT 'child' AS thread_id, 'g' AS id, 'save' AS objective, 'paused' AS status,
      7 AS tokens_used, 1 AS time_used_seconds, 'start' AS created_at, 'end' AS updated_at;
    CREATE TABLE goal_usage_receipts AS SELECT 'g' AS goal_id, 'charged' AS event_id;
    CREATE TABLE goal_continuation_deferrals AS SELECT 'child' AS thread_id;
    INSERT INTO thread_goals VALUES('gone','old-goal','retired','paused',2,0,'start','end');
    INSERT INTO goal_usage_receipts VALUES('old-goal','old-charge');
    INSERT INTO goal_continuation_deferrals VALUES('gone');
  `,
  )
  seed(
    join(paths.sessionStoreRoot, "input-queue.sqlite"),
    `
    CREATE TABLE input_queue AS SELECT 'q' AS id, 'child' AS session_id, 'r' AS request_id,
      '{}' AS input_json, 7 AS queue_order, 'start' AS created_at;
    CREATE TABLE input_queue_revisions(revision INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT UNIQUE);
    INSERT INTO input_queue_revisions VALUES(17, 'child'),(18,'gone'),(90,'deleted');
    DELETE FROM input_queue_revisions WHERE revision = 90;
    INSERT INTO input_queue VALUES('old-input','gone','x','{}',1,'start');
  `,
  )
  using journal = new DatabaseSync(
    join(paths.rootDir, "external-sessions.sqlite"),
  )
  journal.exec(`
    PRAGMA journal_mode=WAL;
    CREATE TABLE external_sessions AS SELECT 's' AS id, 'engine' AS engine_id, '{}' AS data;
    INSERT INTO external_sessions VALUES('parent','engine','{}');
    CREATE TABLE external_events AS SELECT 's' AS session_id, 9007199254740993 AS seq, 'observed' AS data;
    CREATE TABLE external_requests AS SELECT 's' AS session_id, 'r' AS request_id, 'accepted' AS data;
  `)
  if (source === "consolidated app-state.sqlite") {
    const priorPath = join(paths.sessionStoreRoot, "app-state.sqlite")
    using prior = new DatabaseSync(":memory:")
    for (const path of [
      projects,
      join(paths.rootDir, "mates.sqlite"),
      join(paths.rootDir, "external-sessions.sqlite"),
      ...[
        "agent-graph.sqlite",
        "thread-goals.sqlite",
        "input-queue.sqlite",
      ].map((name) => join(paths.sessionStoreRoot, name)),
    ]) {
      prior.prepare("ATTACH ? AS old").run(path)
      for (const { name, sql } of prior
        .prepare(
          "SELECT name,sql FROM old.sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'",
        )
        .all()) {
        prior.exec(String(sql))
        prior.exec(`INSERT INTO main.${name} SELECT * FROM old.${name}`)
      }
      prior.exec("DETACH old")
    }
    prior.exec(
      "UPDATE sqlite_sequence SET seq=90 WHERE name='input_queue_revisions'",
    )
    prior.exec("PRAGMA user_version=1")
    prior.prepare("VACUUM INTO ?").run(priorPath)

    seed(
      join(paths.sessionStoreRoot, "thread-goals.sqlite"),
      "DROP TABLE thread_goals",
    )
    const directory = join(
      paths.sessionStoreRoot,
      "rollouts",
      "s",
      "files",
      "tools",
    )
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, "external.txt"), "external session asset")
  }
  {
    using destination = new DatabaseSync(
      join(paths.sessionStoreRoot, "sessions.sqlite"),
    )
    initializeSessionJournal(destination)
    destination.exec(`INSERT INTO segments(id,identity) VALUES('child','{}');
      INSERT INTO sessions VALUES('child','child','now')`)
  }
  writeFileSync(
    join(paths.sessionStoreRoot, "session-sidebar.json"),
    JSON.stringify({
      sections: [{ id: "work", name: "Work" }],
      entries: {
        child: { title: "Retained title", sectionId: "work" },
        gone: { title: "Retired title" },
      },
    }),
  )
  using priorWriter =
    source === "consolidated app-state.sqlite"
      ? new DatabaseSync(join(paths.sessionStoreRoot, "app-state.sqlite"))
      : undefined
  priorWriter?.exec(
    "PRAGMA journal_mode=WAL; UPDATE projects SET name='latest'",
  )
  {
    using db = openAppStateDatabase({ ...paths, projectDatabasePath: projects })
    expect(
      db
        .prepare(
          "SELECT name, pinned, path, key FROM projects JOIN project_roots ON projects.id=project_roots.project_id JOIN project_idempotency_keys ON projects.id=project_idempotency_keys.project_id",
        )
        .get(),
    ).toEqual({
      name: source === "individual stores" ? "project" : "latest",
      pinned: 0,
      path: "/original",
      key: "once",
    })
    expect(
      db
        .prepare(
          "SELECT event_id, envelope_json, summary_json FROM mate_events JOIN mate_summaries USING(mate_id)",
        )
        .get(),
    ).toEqual({
      event_id: "event",
      envelope_json: '{"event":1}',
      summary_json: '{"rev":1}',
    })
    expect(
      db
        .prepare(
          "SELECT parent_thread_id, child_thread_id, status FROM thread_spawn_edges",
        )
        .get(),
    ).toEqual({
      parent_thread_id: "parent",
      child_thread_id: "child",
      status: "closed",
    })
    expect(
      db
        .prepare(
          "SELECT tokens_used, event_id FROM thread_goals JOIN goal_usage_receipts ON goal_id = id JOIN goal_continuation_deferrals USING(thread_id)",
        )
        .get(),
    ).toEqual({ tokens_used: 7, event_id: "charged" })
    expect(
      db
        .prepare(
          "SELECT id, revision FROM input_queue JOIN input_queue_revisions USING(session_id)",
        )
        .get(),
    ).toEqual({ id: "q", revision: 17 })
    for (const table of [
      "thread_spawn_edges",
      "thread_goals",
      "goal_usage_receipts",
      "goal_continuation_deferrals",
      "input_queue",
      "input_queue_revisions",
    ]) {
      expect(
        db.prepare(`SELECT count(*) AS n FROM ${table}`).get(),
        table,
      ).toEqual({ n: 1 })
    }
    expect(db.prepare("SELECT id,name FROM sidebar_sections").all()).toEqual([
      { id: "work", name: "Work" },
    ])
    expect(
      db
        .prepare("SELECT thread_id,title,section_id FROM sidebar_entries")
        .all(),
    ).toEqual([
      { thread_id: "child", title: "Retained title", section_id: "work" },
    ])
    expect(
      db
        .prepare(
          "SELECT engine_id, CAST(seq AS TEXT) AS seq, external_events.data AS event, external_requests.data AS request FROM external_sessions JOIN external_events ON id=session_id JOIN external_requests USING(session_id)",
        )
        .get(),
    ).toEqual({
      engine_id: "engine",
      seq: "9007199254740993",
      event: "observed",
      request: "accepted",
    })
    if (source === "consolidated app-state.sqlite")
      expect(
        readFileSync(
          join(paths.sessionStoreRoot, "files", "s", "tools", "external.txt"),
          "utf8",
        ),
      ).toBe("external session asset")
    db.exec("DELETE FROM projects")
    // Reopen with the import marker intact and a missing queue trigger.
    db.exec("DROP TRIGGER input_queue_revision_after_insert")
  }
  expect(readFileSync(projects)).toEqual(original)
  using reopened = openAppStateDatabase({
    ...paths,
    projectDatabasePath: projects,
  })
  expect(reopened.prepare("SELECT id FROM projects").all()).toEqual([])
  reopened.exec(
    "INSERT INTO input_queue VALUES('q2','other','new','{}',0,'now')",
  )
  expect(
    reopened
      .prepare(
        "SELECT session_id, revision FROM input_queue_revisions ORDER BY revision",
      )
      .all(),
  ).toEqual([
    { session_id: "child", revision: 17 },
    { session_id: "other", revision: 91 },
  ])
})

it("preserves existing projects when upgrading a shared database without pinning", () => {
  const paths = fixture()
  seed(
    join(paths.sessionStoreRoot, "sessions.sqlite"),
    `
    CREATE TABLE app_state_import(version INTEGER PRIMARY KEY CHECK(version=1));
    INSERT INTO app_state_import VALUES(1);
    CREATE TABLE projects(id TEXT PRIMARY KEY, name TEXT, metadata TEXT,
      position INTEGER, created_at_ms INTEGER, updated_at_ms INTEGER);
    INSERT INTO projects VALUES('p','Keep','{}',3,1,2);
  `,
  )
  using upgraded = openAppStateDatabase(paths)
  expect(
    upgraded.prepare("SELECT name, pinned, position FROM projects").get(),
  ).toEqual({ name: "Keep", pinned: 0, position: 3 })
})

it("rolls back earlier imports when a later source is invalid and retries from the originals", () => {
  const paths = fixture()
  seed(
    join(paths.sessionStoreRoot, "agent-graph.sqlite"),
    `
    CREATE TABLE thread_spawn_edges AS SELECT 'parent' AS parent_thread_id, 'child' AS child_thread_id, 'open' AS status;
  `,
  )
  seed(
    join(paths.rootDir, "external-sessions.sqlite"),
    `
    CREATE TABLE external_sessions(id TEXT, engine_id TEXT, data TEXT);
    INSERT INTO external_sessions VALUES('parent','engine','{}'),('child','engine','{}');
    CREATE TABLE external_events(session_id TEXT, seq INTEGER, data TEXT);
    CREATE TABLE external_requests(session_id TEXT, request_id TEXT, data TEXT);
  `,
  )
  const queue = join(paths.sessionStoreRoot, "input-queue.sqlite")
  seed(queue, "CREATE TABLE unexpected(id)")
  expect(() => openAppStateDatabase(paths)).toThrow(/input-queue\.sqlite/)
  {
    using failed = new DatabaseSync(
      join(paths.sessionStoreRoot, "sessions.sqlite"),
      { readOnly: true },
    )
    expect(
      failed
        .prepare(
          "SELECT name FROM sqlite_schema WHERE name IN ('app_state_import','thread_spawn_edges')",
        )
        .all(),
    ).toEqual([])
  }
  rmSync(queue)
  using retried = openAppStateDatabase(paths)
  expect(
    retried.prepare("SELECT child_thread_id FROM thread_spawn_edges").all(),
  ).toEqual([{ child_thread_id: "child" }])
  expect(readdirSync(paths.rootDir).sort()).toEqual([
    "custom-sessions",
    "external-sessions.sqlite",
  ])
})

it.each([
  "{",
  '{"sections":null,"entries":{}}',
])("opens a fresh session database despite a malformed legacy sidebar (%s)", (raw) => {
  const paths = fixture()
  const file = join(paths.sessionStoreRoot, "session-sidebar.json")
  writeFileSync(file, raw)
  using db = openAppStateDatabase(paths)
  expect(db.prepare("SELECT id FROM sidebar_sections").all()).toEqual([])
  expect(readFileSync(file, "utf8")).toBe(raw)
})

it("opens goals from an already imported database and retains new review settings across restart", () => {
  const paths = fixture()
  {
    using db = openAppStateDatabase(paths)
    db.exec(`DROP TABLE goal_review_state;
      INSERT INTO thread_goals (id, thread_id, objective, status, tokens_used, time_used_seconds, created_at, updated_at)
      VALUES ('goal_old', 'thread_old', 'Keep working', 'paused', 42, 7, '2026-10-01', '2026-10-02')`)
  }
  {
    using db = openAppStateDatabase(paths)
    const goals = new SqliteGoalStore(db)
    expect(goals.read("no_goal")).toBeUndefined()
    const goal = goals.read("thread_old")
    if (!goal) throw new Error("Existing goal was lost")
    expect(goal).toMatchObject({ id: "goal_old", tokensUsed: 42 })
    expect(goal.reviewer).toBeUndefined()
    goals.save({ ...goal, reviewer: { kind: "self" } })
  }
  using db = openAppStateDatabase(paths)
  expect(new SqliteGoalStore(db).read("thread_old")).toMatchObject({
    id: "goal_old",
    reviewer: { kind: "self" },
    tokensUsed: 42,
  })
})

it("upgrades existing sidebar ownership atomically and guards both engines against replacement", () => {
  const paths = fixture()
  const file = join(paths.sessionStoreRoot, "sessions.sqlite")
  using db = new DatabaseSync(file)
  db.exec("PRAGMA foreign_keys=ON")
  initializeSessionJournal(db)
  db.exec(`
    INSERT INTO segments(id,identity) VALUES('old','{}');
    INSERT INTO sessions VALUES('old','old','now');
    CREATE TABLE external_sessions(id TEXT PRIMARY KEY,engine_id TEXT NOT NULL,data TEXT NOT NULL);
    INSERT INTO external_sessions VALUES('remote','fixture','{"updatedAt":17,"binding":{"cwd":"/p"},"projectId":"p","engineTitle":"Imported"}');
    CREATE TABLE sidebar_sections(id TEXT PRIMARY KEY,name TEXT NOT NULL,position INTEGER NOT NULL);
    CREATE TABLE sidebar_entries(thread_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,title TEXT,archived INTEGER,section_id TEXT,section_position INTEGER);
    INSERT INTO sidebar_entries VALUES('old','Keep',1,'pinned',3);
    CREATE TABLE app_state_import(version INTEGER PRIMARY KEY CHECK(version=1));
    INSERT INTO app_state_import VALUES(1);
  `)
  initializeAppStateDatabase(db, paths)
  expect(
    db.prepare("SELECT id,kind FROM session_directory ORDER BY id").all(),
  ).toEqual([
    { id: "old", kind: "native" },
    { id: "remote", kind: "external" },
  ])
  expect(
    db
      .prepare("SELECT title,updated_at,project_id,cwd FROM external_sessions")
      .get(),
  ).toEqual({
    title: "Imported",
    updated_at: 17,
    project_id: "p",
    cwd: "/p",
  })
  for (const conflict of ["REPLACE", "IGNORE"]) {
    expect(() =>
      db.exec(
        `INSERT OR ${conflict} INTO external_sessions(id,engine_id,data) VALUES('old','fixture','{}')`,
      ),
    ).toThrow("identity")
  }
  db.exec(
    "INSERT INTO sidebar_entries VALUES('remote','My title',1,'pinned',5)",
  )
  db.exec("DELETE FROM external_sessions WHERE id='remote'")
  initializeAppStateDatabase(db, paths)
  expect(db.prepare("SELECT * FROM sidebar_entries").all()).toEqual([
    {
      thread_id: "old",
      title: "Keep",
      archived: 1,
      section_id: "pinned",
      section_position: 3,
    },
  ])
})

it("rejects existing cross-engine identity collisions without changing the previous sidebar schema", () => {
  const paths = fixture()
  using db = new DatabaseSync(join(paths.sessionStoreRoot, "sessions.sqlite"))
  initializeSessionJournal(db)
  db.exec(`INSERT INTO segments(id,identity) VALUES('duplicate','{}');
    INSERT INTO sessions VALUES('duplicate','duplicate','now');
    CREATE TABLE external_sessions(id TEXT PRIMARY KEY,engine_id TEXT,data TEXT);
    INSERT INTO external_sessions VALUES('duplicate','fixture','{}');`)
  expect(() => initializeAppStateDatabase(db, paths)).toThrow(
    /unique|identity/i,
  )
  expect(
    db
      .prepare(
        "SELECT name FROM sqlite_schema WHERE name IN ('session_directory','app_state_import','goal_review_state')",
      )
      .all(),
  ).toEqual([])
  expect(db.prepare("SELECT id FROM external_sessions").get()).toEqual({
    id: "duplicate",
  })
})
