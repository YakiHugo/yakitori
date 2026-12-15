import type { ExecutionEntry } from "../execution-view.ts"
import { LiveTextNotice } from "./cells/live-text-notice.tsx"
import { useConversationScope } from "./conversation-scope.tsx"
import { MarkdownView } from "./markdown.tsx"

export function reasoningSections(text: string): {
  line: number
  summary?: string
  body: string
}[] {
  const sections: { line: number; summary?: string; body: string }[] = []
  let current: { line: number; summary?: string; body: string } = {
    line: 0,
    body: "",
  }
  let fence: string | undefined
  const lines = text.trim().split("\n")
  for (const [index, line] of lines.entries()) {
    const trimmed = line.trim()
    const marker = /^(`{3,}|~{3,})/.exec(trimmed)?.[1]
    const insideFence = fence !== undefined
    if (marker) {
      if (!fence) fence = marker
      else if (marker[0] === fence[0] && marker.length >= fence.length)
        fence = undefined
    }
    const heading =
      insideFence || marker
        ? undefined
        : /^(?:\*\*(.+?)\*\*|#{1,6}[ \t]+(.+?))[ \t]*$/.exec(trimmed)
    // OpenAI can deliver several summary parts in one reasoning item. Keep
    // each title separate, including the unfinished final streaming title.
    const summary =
      heading?.[1] ??
      heading?.[2]?.replace(/[ \t]+#+$/, "") ??
      (!insideFence && index === lines.length - 1
        ? /^\*\*([^*]*)$/.exec(trimmed)?.[1]
        : undefined)
    if (summary !== undefined) {
      if (current.summary || current.body.trim()) sections.push(current)
      current = {
        line: index,
        summary: summary.replace(/\*\*|__|`/g, "").trim(),
        body: "",
      }
    } else current.body += `${line}\n`
  }
  if (current.summary || current.body.trim()) sections.push(current)
  return sections
}

export function ReasoningTrace({
  entries,
  active,
  workspaceRoot,
  apiBase,
}: Readonly<{
  entries: readonly Extract<ExecutionEntry, { kind: "reasoning" }>[]
  active: boolean
  workspaceRoot: string | undefined
  apiBase?: string | undefined
}>) {
  const { sessionId } = useConversationScope()
  return (
    <div className="reasoning-trace text-detail text-muted-foreground">
      {entries.map((entry) => {
        if (!entry.text.trim() && !entry.incomplete) return null
        const sections =
          entry.format === "summary"
            ? reasoningSections(entry.text)
            : [{ line: 0, summary: undefined, body: entry.text }]
        return (
          <div key={entry.itemId} className="reasoning-entry">
            <LiveTextNotice entry={entry} />
            {sections.map(({ line, summary, body }) => (
              <section key={line} className="reasoning-entry">
                {summary === undefined ? null : (
                  <h4 className="font-medium">{summary}</h4>
                )}
                {body.trim() ? (
                  <MarkdownView
                    text={body}
                    compactImages
                    streaming={active && entry.status === "streaming"}
                    className="markdown-compact"
                    workspaceRoot={workspaceRoot}
                    imageContext={{
                      kind: "conversation",
                      workspaceRoot,
                      sessionId,
                    }}
                    apiBase={apiBase}
                  />
                ) : null}
              </section>
            ))}
          </div>
        )
      })}
    </div>
  )
}
