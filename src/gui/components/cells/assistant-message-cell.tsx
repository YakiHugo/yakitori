import { useTranslation } from "../../i18n/use-translation.ts"
import { useId } from "react"
import { citationURL } from "../../../shared/citation-sources.ts"
import { contextSourceAttributes } from "../../conversation-context.ts"
import type { ExecutionEntry } from "../../../shared/execution-view.ts"
import { cn } from "../../lib/utils.ts"
import { MarkdownView } from "../markdown.tsx"
import type { VisualizationPlacement } from "../inline-visualization.tsx"
import { openCitationLink } from "../markdown-citation.tsx"
import { LiveTextNotice } from "./live-text-notice.tsx"

export function AssistantMessageCell({
  entry,
  workspaceRoot,
  sessionId,
  apiBase,
  className,
  sourceLabel = "Assistant message",
  placements,
}: Readonly<{
  entry: Extract<ExecutionEntry, { kind: "assistant" }>
  workspaceRoot?: string | undefined
  sessionId: string | undefined
  apiBase: string
  className?: string
  sourceLabel?: string
  placements?: VisualizationPlacement | undefined
}>) {
  const { t } = useTranslation()
  const citationListId = useId()
  return (
    <div
      className={cn(
        entry.refusal && "border-s-2 border-muted-foreground/35 ps-3",
      )}
      {...contextSourceAttributes(
        sessionId
          ? {
              kind: "message",
              label: sourceLabel,
              messageId: entry.itemId,
              sessionId,
            }
          : undefined,
      )}
    >
      <LiveTextNotice entry={entry} />
      {entry.refusal ? (
        <p className="mb-1 text-caption font-medium text-muted-foreground">
          {t("Provider refusal")}
        </p>
      ) : null}
      <MarkdownView
        placements={placements}
        apiBase={apiBase}
        compactImages
        className={cn(
          className,
          entry.purpose === "commentary" && "assistant-commentary",
        )}
        text={entry.text}
        streaming={entry.status === "streaming"}
        workspaceRoot={workspaceRoot}
        imageScope="conversation"
        sessionId={sessionId}
        sources={entry.sources}
        citationListId={citationListId}
      />
      {entry.sources?.length ? (
        <section
          aria-label={t("Sources")}
          className="mt-3 text-caption text-muted-foreground"
        >
          <div className="mb-1 font-medium">{t("Sources")}</div>
          <ol className="flex flex-wrap gap-x-4 gap-y-1">
            {entry.sources.map((source, index) => {
              const url = citationURL(source.url)
              return (
                <li
                  key={source.id}
                  id={`${citationListId}-${index + 1}`}
                  tabIndex={-1}
                  className="rounded-sm focus-visible:outline-2 focus-visible:outline-ring"
                >
                  {url === undefined ? (
                    <span>{source.label}</span>
                  ) : (
                    <a
                      href={url}
                      className="break-words underline underline-offset-2"
                      onClick={openCitationLink}
                    >
                      {source.label}
                    </a>
                  )}
                  {source.location ? <span> · {source.location}</span> : null}
                  {source.citedTexts?.length ? (
                    <details className="mt-1">
                      <summary className="cursor-pointer">
                        {t("Cited text")}
                      </summary>
                      {source.citedTexts.map((text) => (
                        <blockquote
                          key={text}
                          className="mt-1 max-w-prose whitespace-pre-wrap border-s ps-2"
                        >
                          {text}
                        </blockquote>
                      ))}
                    </details>
                  ) : null}
                </li>
              )
            })}
          </ol>
        </section>
      ) : null}
    </div>
  )
}
