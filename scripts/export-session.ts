import { once } from "node:events"
import { parseArgs } from "node:util"
import { openReadOnlySqliteDatabase } from "../src/kernel/sqlite.ts"
import { SqliteSessionJournal } from "../src/core/sqlite-session-journal.ts"
import type { StoredRolloutItem } from "../src/core/rollout.ts"

const { values } = parseArgs({
  options: {
    database: { type: "string" },
    session: { type: "string" },
    format: { type: "string", default: "jsonl" },
    help: { type: "boolean" },
  },
})
const usage =
  "pnpm session:export --database <sessions.sqlite> --session <session-id> [--format jsonl|markdown]"
if (values.help) console.log(usage)
else {
  if (
    !values.database ||
    !values.session ||
    !["jsonl", "markdown"].includes(values.format)
  )
    throw new Error(usage)
  using db = openReadOnlySqliteDatabase(values.database)
  db.exec("BEGIN")
  const journal = new SqliteSessionJournal(db)
  const head = journal.head(values.session)
  if (!head) throw new Error("Session not found.")
  const thread = journal.read(head.rolloutId)
  const sidebarTitle =
    values.format === "markdown" &&
    db.prepare("SELECT 1 FROM sqlite_schema WHERE name='sidebar_entries'").get()
      ? db
          .prepare("SELECT title FROM sidebar_entries WHERE thread_id=?")
          .get(values.session)?.title
      : undefined
  db.exec("COMMIT")
  for (const record of thread.rollout) {
    const line =
      values.format === "jsonl"
        ? JSON.stringify(record)
        : markdown(
            record,
            typeof sidebarTitle === "string" ? sidebarTitle : undefined,
          )
    if (!process.stdout.write(`${line}\n`)) await once(process.stdout, "drain")
  }
}
function markdown({ seq, item }: StoredRolloutItem, title?: string) {
  if (item.type === "session_meta")
    return `# ${title ?? item.metadata.title ?? item.metadata.id}\n\nSession \`${item.metadata.id}\` · rollout \`${item.metadata.rolloutId}\`\n`
  if (item.type === "response_item" || item.type === "agent_message") {
    const message = item.item.item
    return `## ${seq}. ${message.role}\n\n${"content" in message ? message.content.map((part) => ("text" in part ? part.text : JSON.stringify(part))).join("\n") : JSON.stringify(message)}\n`
  }
  const body = JSON.stringify(item, null, 2)
  const fence = "`".repeat(
    Array.from(body.matchAll(/`+/g)).reduce(
      (width, match) => Math.max(width, match[0].length + 1),
      3,
    ),
  )
  return `## ${seq}. ${item.type}\n\n${fence}json\n${body}\n${fence}\n`
}
