import { useTranslation } from "../../i18n/use-translation.ts"
import { ChevronRight } from "lucide-react"
import { useId } from "react"
import type { ExecutionEntry } from "../../../shared/execution-view.ts"
import { formatElapsed } from "../../lib/format.ts"
import { rawReasoningPreview } from "../../conversation-activity.ts"
import { useActivityDetail } from "../activity-disclosure.ts"
import { ReasoningTrace, reasoningSections } from "../reasoning-trace.tsx"
import { TranscriptDisclosureContent } from "../transcript-disclosure.tsx"
import { Collapsible, CollapsibleTrigger } from "../ui/collapsible.tsx"

export function ReasoningCell({
  entry,
  workspaceRoot,
  apiBase,
}: Readonly<{
  entry: Extract<ExecutionEntry, { kind: "reasoning" }>
  workspaceRoot?: string | undefined
  apiBase?: string | undefined
}>) {
  const { t } = useTranslation()
  const { open, onOpenChange } = useActivityDetail(entry)
  const preview = open ? undefined : rawReasoningPreview(entry)
  const contentId = useId()
  if (!entry.incomplete && !entry.text.trim()) return null
  const summary = entry.format === "summary"
  const streaming = entry.status === "streaming"
  const sections = summary ? reasoningSections(entry.text) : []
  if (
    !entry.incomplete &&
    sections.length > 0 &&
    sections.every((section) => !section.body.trim())
  )
    return (
      <div className="reasoning-trace text-detail text-muted-foreground">
        {sections.map((section) => (
          <p key={section.line} className="font-medium">
            {section.summary}
          </p>
        ))}
      </div>
    )
  const elapsed =
    entry.durationMs === undefined
      ? undefined
      : entry.durationMs < 1000
        ? t("<1s")
        : formatElapsed(Math.floor(entry.durationMs / 1000), t)
  const label = summary
    ? streaming
      ? t("Reasoning summary…")
      : t("Reasoning summary")
    : streaming
      ? t("Reasoning…")
      : elapsed !== undefined
        ? t("Thought for {0}", elapsed)
        : t("Reasoning")
  return (
    <Collapsible
      open={open}
      onOpenChange={onOpenChange}
      className="group/reasoning"
    >
      <CollapsibleTrigger
        aria-controls={contentId}
        className="reasoning-trigger transition-colors hover:text-foreground"
      >
        <span>{label}</span>
        <ChevronRight className="size-3 transition-transform group-data-[state=open]/reasoning:rotate-90" />
      </CollapsibleTrigger>
      {preview ? (
        <p className="line-clamp-2 max-w-prose break-words whitespace-pre-wrap text-detail text-muted-foreground [mask-image:linear-gradient(#000_65%,transparent)]">
          {preview}
        </p>
      ) : null}
      <TranscriptDisclosureContent
        id={contentId}
        open={open}
        className="reasoning-content"
      >
        <ReasoningTrace
          apiBase={apiBase}
          entries={[entry]}
          active={entry.status === "streaming"}
          workspaceRoot={workspaceRoot}
        />
      </TranscriptDisclosureContent>
    </Collapsible>
  )
}
