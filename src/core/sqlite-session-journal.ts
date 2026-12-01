import { createHash } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import { migrateSqliteDatabase } from "../kernel/sqlite.ts"
import type {
  StoredRolloutItem,
  StoredThread,
  ThreadMetadata,
} from "./rollout.ts"
import { isStoredRolloutItem, isThreadMetadata } from "./rollout-schema.ts"

type SegmentRow = {
  id: string
  identity: string
  parent: string | null
  inherit_end: number | null
  previous: string | null
  updated_at: string | null
}

const segmentSelect = `
  SELECT s.id, s.identity, s.parent, s.inherit_end, v.previous, h.updated_at
  FROM segments s LEFT JOIN session_versions v ON v.segment_id = s.id
  LEFT JOIN sessions h ON h.segment_id = s.id
`

export class SqliteSessionJournal {
  readonly #db: DatabaseSync
  constructor(db: DatabaseSync) {
    this.#db = db
    migrateSqliteDatabase(db, [
      `
        CREATE TABLE segments (
          id TEXT PRIMARY KEY, identity TEXT NOT NULL,
          parent TEXT REFERENCES segments(id), inherit_end INTEGER,
          CHECK ((parent IS NULL AND inherit_end IS NULL) OR
                 (parent IS NOT NULL AND inherit_end IS NOT NULL AND inherit_end > 1))
        ) STRICT;
        CREATE TABLE sessions (
          id TEXT PRIMARY KEY, segment_id TEXT UNIQUE NOT NULL REFERENCES segments(id),
          updated_at TEXT NOT NULL
        ) STRICT;
        CREATE TABLE session_versions (
          thread_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          segment_id TEXT PRIMARY KEY REFERENCES segments(id),
          previous TEXT REFERENCES segments(id)
        ) STRICT;
        CREATE INDEX versions_by_thread ON session_versions(thread_id);
        CREATE TABLE segment_paths (
          segment_id TEXT NOT NULL REFERENCES segments(id) ON DELETE CASCADE,
          ancestor_id TEXT NOT NULL REFERENCES segments(id) ON DELETE CASCADE,
          end_seq INTEGER NOT NULL,
          PRIMARY KEY (segment_id, ancestor_id)
        ) STRICT;
        CREATE TABLE instruction_blobs (hash TEXT PRIMARY KEY, text TEXT NOT NULL) STRICT;
        CREATE TABLE session_events (
          segment_id TEXT NOT NULL REFERENCES segments(id) ON DELETE CASCADE,
          seq INTEGER NOT NULL CHECK (seq > 0), created_at TEXT NOT NULL,
          payload TEXT NOT NULL, instruction_hash TEXT REFERENCES instruction_blobs(hash),
          PRIMARY KEY (segment_id, seq)
        ) STRICT;
      `,
    ])
  }

  transaction<T>(write: () => T): T {
    this.#db.exec("BEGIN IMMEDIATE")
    try {
      const result = write()
      this.#db.exec("COMMIT")
      return result
    } finally {
      if (this.#db.isTransaction) this.#db.exec("ROLLBACK")
    }
  }

  ids(): string[] {
    return this.#db
      .prepare("SELECT id FROM sessions ORDER BY id")
      .all()
      .map((row) => String(row.id))
  }

  isCurrentSegment(id: string): boolean {
    return (
      this.#db.prepare("SELECT 1 FROM sessions WHERE segment_id=?").get(id) !==
      undefined
    )
  }

  hasSegment(id: string): boolean {
    return (
      this.#db.prepare("SELECT 1 FROM segments WHERE id=?").get(id) !==
      undefined
    )
  }

  heads(): ThreadMetadata[] {
    const rows = this.#db
      .prepare(`${segmentSelect} WHERE h.id IS NOT NULL ORDER BY h.id`)
      .all() as unknown as SegmentRow[]
    return rows.map((row) => segmentMetadata(row, true))
  }

  head(id: string): ThreadMetadata | undefined {
    const row = this.#db.prepare(`${segmentSelect} WHERE h.id=?`).get(id) as
      | SegmentRow
      | undefined
    return row && segmentMetadata(row, true)
  }

  // Caller owns the transaction through the first suffix append or the head switch.
  createSegment(metadata: ThreadMetadata) {
    const { rolloutId, historyBase, previousRolloutId, ...identity } = metadata
    this.#db
      .prepare("INSERT INTO segments VALUES (?,?,?,?)")
      .run(
        rolloutId,
        JSON.stringify(identity),
        historyBase?.rolloutId ?? null,
        historyBase?.endSeqExclusive ?? null,
      )
    if (historyBase) {
      // Anchoring at the last physical event puts all of its segment's
      // inherited ranges entirely inside the selected prefix.
      this.#db
        .prepare(`INSERT INTO segment_paths SELECT ?, ancestor_id, end_seq
        FROM segment_paths WHERE segment_id=?`)
        .run(rolloutId, historyBase.rolloutId)
      this.#db
        .prepare("INSERT INTO segment_paths VALUES (?,?,?)")
        .run(rolloutId, historyBase.rolloutId, historyBase.endSeqExclusive)
    }
    if (previousRolloutId === undefined) {
      this.#db
        .prepare("INSERT INTO sessions VALUES (?,?,?)")
        .run(metadata.id, rolloutId, metadata.updatedAt)
    } else {
      const change = this.#db
        .prepare(`UPDATE sessions SET segment_id=?, updated_at=?
        WHERE id=? AND segment_id=?`)
        .run(rolloutId, metadata.updatedAt, metadata.id, previousRolloutId)
      if (change.changes !== 1)
        throw new Error("Thread rollout changed before revert.")
    }
    this.#db
      .prepare("INSERT INTO session_versions VALUES (?,?,?)")
      .run(metadata.id, rolloutId, previousRolloutId ?? null)
  }

  append(records: readonly StoredRolloutItem[]) {
    const last = records.at(-1)
    if (!last) return
    const insert = this.#db.prepare(
      "INSERT INTO session_events VALUES (?,?,?,?,?)",
    )
    const blob = this.#db.prepare(
      "INSERT INTO instruction_blobs VALUES (?,?) ON CONFLICT(hash) DO NOTHING",
    )
    for (const { rolloutId, seq, createdAt, item } of records) {
      let payload: string
      let hash: string | null = null
      if (item.type === "turn_context") {
        const configuration = item.context.configuration
        const { text, ...baseInstructions } = configuration.baseInstructions
        hash = createHash("sha256").update(text).digest("hex")
        blob.run(hash, text)
        payload = JSON.stringify({
          ...item,
          context: {
            ...item.context,
            configuration: { ...configuration, baseInstructions },
          },
        })
      } else {
        payload = JSON.stringify(item)
      }
      insert.run(rolloutId, seq, createdAt, payload, hash)
    }
    this.#db
      .prepare("UPDATE sessions SET updated_at=? WHERE segment_id=?")
      .run(last.createdAt, last.rolloutId)
  }

  read(rolloutId: string): StoredThread {
    const row = this.#db
      .prepare(`${segmentSelect} WHERE s.id=?`)
      .get(rolloutId) as SegmentRow | undefined
    if (!row) throw new Error(`Missing rollout ${rolloutId}.`)
    const metadata = segmentMetadata(row)
    const records = [sessionHeader(metadata)]
    const rows = this.#db
      .prepare(`
      WITH ranges(id, cutoff) AS (
        SELECT ancestor_id, end_seq FROM segment_paths WHERE segment_id=?
        UNION ALL SELECT ?, NULL
      )
      SELECT e.segment_id, e.seq, e.created_at, json_extract(s.identity,'$.id') AS thread_id,
        CASE WHEN e.instruction_hash IS NULL THEN e.payload
             ELSE json_set(e.payload,'$.context.configuration.baseInstructions.text',b.text) END AS item
      FROM ranges r JOIN session_events e ON e.segment_id=r.id AND (r.cutoff IS NULL OR e.seq<r.cutoff)
      JOIN segments s ON s.id=e.segment_id LEFT JOIN instruction_blobs b ON b.hash=e.instruction_hash
      ORDER BY e.seq
    `)
      .iterate(rolloutId, rolloutId)
    for (const row of rows) {
      const record = {
        threadId: row.thread_id,
        rolloutId: row.segment_id,
        seq: row.seq,
        createdAt: row.created_at,
        item: JSON.parse(String(row.item)),
      }
      if (
        !isStoredRolloutItem(record) ||
        record.seq !== records.length ||
        record.item.type === "session_meta"
      )
        throw new Error(
          `Invalid event in rollout ${rolloutId} at sequence ${row.seq}.`,
        )
      records.push(record)
    }
    if (records.length < (metadata.historyBase?.endSeqExclusive ?? 1))
      throw new Error(`Incomplete history prefix for rollout ${rolloutId}.`)
    return {
      metadata: {
        ...metadata,
        updatedAt: row.updated_at ?? metadata.updatedAt,
      },
      rollout: records,
    }
  }

  versions(threadId: string): StoredThread[] {
    const versions: StoredThread[] = []
    const seen = new Set<string>()
    let id = this.head(threadId)?.rolloutId
    while (id !== undefined) {
      if (seen.has(id)) throw new Error("Thread versions contain a cycle.")
      seen.add(id)
      const version = this.read(id)
      if (version.metadata.id !== threadId)
        throw new Error("Version belongs to a different Thread.")
      versions.push(version)
      id = version.metadata.previousRolloutId
    }
    return versions
  }

  delete(id: string) {
    this.transaction(() => {
      this.#db.prepare("DELETE FROM sessions WHERE id=?").run(id)
      // A fork retains its visible ancestors. Only the original session owns
      // the old versions on its revert chain.
      this.#db.exec(`
        DELETE FROM segments WHERE id NOT IN (
          SELECT segment_id FROM session_versions UNION
          SELECT p.ancestor_id FROM segment_paths p JOIN session_versions v USING(segment_id)
        );
        DELETE FROM instruction_blobs WHERE hash NOT IN (
          SELECT instruction_hash FROM session_events WHERE instruction_hash IS NOT NULL
        );
      `)
    })
  }
}

function segmentMetadata(row: SegmentRow, current = false): ThreadMetadata {
  const metadata = { ...JSON.parse(row.identity), rolloutId: row.id }
  if (!isThreadMetadata(metadata))
    throw new Error(`Invalid metadata for rollout ${row.id}.`)
  return {
    ...metadata,
    ...(current && row.updated_at ? { updatedAt: row.updated_at } : {}),
    ...(row.parent === null
      ? {}
      : {
          historyBase: {
            rolloutId: row.parent,
            endSeqExclusive: Number(row.inherit_end),
          },
        }),
    ...(row.previous === null ? {} : { previousRolloutId: row.previous }),
  }
}

export function sessionHeader(metadata: ThreadMetadata): StoredRolloutItem {
  return {
    threadId: metadata.id,
    rolloutId: metadata.rolloutId,
    seq: 0,
    createdAt: metadata.createdAt,
    item: { type: "session_meta", metadata },
  }
}
