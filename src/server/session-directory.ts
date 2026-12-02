import type { DatabaseSync } from "node:sqlite"

// Install each source when its owning schema exists. A standalone native store
// can later be opened by the application with external history in the same DB.
// The caller owns the startup transaction, including any legacy import.
export function initializeSessionDirectory(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS session_directory (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('native','external'))
  ) STRICT`)
  const exists = db.prepare(
    "SELECT 1 FROM sqlite_schema WHERE type=? AND name=?",
  )
  for (const [source, kind] of [
    ["sessions", "native"],
    ["external_sessions", "external"],
  ] as const) {
    if (
      !exists.get("table", source) ||
      exists.get("trigger", `directory_add_${kind}`)
    )
      continue
    // Plain INSERT makes an existing cross-engine identity collision abort
    // the entire migration without associating its presentation with either owner.
    db.exec(`
      INSERT INTO session_directory(id,kind) SELECT id,'${kind}' FROM ${source};
      CREATE TRIGGER directory_guard_${kind} BEFORE INSERT ON ${source}
      WHEN EXISTS(SELECT 1 FROM session_directory WHERE id=NEW.id)
      BEGIN SELECT RAISE(ABORT,'Session identity already exists'); END;
      CREATE TRIGGER directory_identity_${kind} BEFORE UPDATE OF id ON ${source}
      WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'Session identity is immutable'); END;
      CREATE TRIGGER directory_add_${kind} AFTER INSERT ON ${source}
      BEGIN INSERT INTO session_directory(id,kind) VALUES(NEW.id,'${kind}'); END;
      CREATE TRIGGER directory_remove_${kind} AFTER DELETE ON ${source}
      BEGIN DELETE FROM session_directory WHERE id=OLD.id AND kind='${kind}'; END;
    `)
  }
}

export function initializeSidebarTables(db: DatabaseSync): void {
  initializeSessionDirectory(db)
  const previous = db
    .prepare("PRAGMA foreign_key_list(sidebar_entries)")
    .all()
    .some((row) => row.table === "sessions")
  if (previous)
    db.exec("ALTER TABLE sidebar_entries RENAME TO previous_sidebar_entries")
  db.exec(`CREATE TABLE IF NOT EXISTS sidebar_sections(id TEXT PRIMARY KEY,name TEXT NOT NULL,position INTEGER NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS sidebar_entries(thread_id TEXT PRIMARY KEY REFERENCES session_directory(id) ON DELETE CASCADE,title TEXT,archived INTEGER CHECK(archived IN (0,1)),section_id TEXT,section_position INTEGER) STRICT;`)
  if (previous)
    db.exec(`INSERT INTO sidebar_entries(thread_id,title,archived,section_id,section_position)
    SELECT thread_id,title,archived,section_id,section_position FROM previous_sidebar_entries;
    DROP TABLE previous_sidebar_entries;`)
}
