import { Brain, ChevronRight, LoaderCircle, Monitor, Wrench } from "lucide-react"
import { type ReactNode, useId } from "react"
import {
  type ActivityActionEntry,
  type ActivityBatchEntry,
  isComputerToolEntry,
  rawReasoningPreview,
  summarizeToolBatch,
} from "../conversation-activity.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { cn } from "../lib/utils.ts"
import {
  SingleActivityToggle,
  useActivityBatchDisclosure,
} from "./activity-disclosure.ts"
import { spinActivityIcon, sweepActivityLabel } from "./activity-motion.ts"
import { TranscriptDisclosureContent } from "./transcript-disclosure.tsx"
import { Collapsible, CollapsibleTrigger } from "./ui/collapsible.tsx"

export function ActivityBatch({
  entries,
  children,
}: Readonly<{
  children: ReactNode
  entries: readonly [ActivityBatchEntry, ...ActivityBatchEntry[]]
}>) {
  const { t } = useTranslation()
  const { grouped, open, onOpenChange, explicitlyClosed } =
    useActivityBatchDisclosure(entries)
  const contentId = useId()
  const actions = entries.filter(
    (entry): entry is ActivityActionEntry =>
      entry.kind === "tool" || entry.kind === "hosted_tool",
  )
  const streamingReasoning = entries.findLast(
    (entry) => entry.kind === "reasoning" && entry.status === "streaming",
  )
  const preview =
    !open && !explicitlyClosed && streamingReasoning
      ? rawReasoningPreview(streamingReasoning)
      : undefined
  const active =
    streamingReasoning !== undefined ||
    actions.some((entry) =>
      entry.kind === "tool"
        ? entry.state === "requested"
        : entry.tool.status === "running",
    )
  const failed = actions.some((entry) =>
    entry.kind === "tool"
      ? entry.state === "failed" || entry.resultError === true
      : entry.tool.status === "failed",
  )
  const interrupted = actions.some((entry) =>
    entry.kind === "tool"
      ? entry.state === "interrupted"
      : entry.tool.status === "interrupted",
  )
  const hasProblem = failed || interrupted
  const summary =
    actions.length > 0 ? summarizeToolBatch(actions, t) : t("Reasoning")
  const computerOnly =
    actions.length > 0 &&
    actions.every(
      (entry) => entry.kind === "tool" && isComputerToolEntry(entry),
    )
  const Icon = active
    ? LoaderCircle
    : computerOnly
      ? Monitor
      : actions.length > 0
        ? Wrench
        : Brain

  return (
    <Collapsible
      open={open}
      onOpenChange={onOpenChange}
      className="activity-batch group/activity-batch"
      data-grouped={grouped}
    >
      {grouped ? (
        <CollapsibleTrigger
          aria-controls={contentId}
          className={cn(
            "activity-batch-trigger text-muted-foreground hover:text-foreground",
            hasProblem && "text-destructive hover:text-destructive",
          )}
        >
          <Icon
            aria-hidden="true"
            ref={active ? spinActivityIcon : undefined}
            className="size-4 shrink-0"
          />
          <span
            ref={active ? sweepActivityLabel : undefined}
            className={cn(
              "min-w-0 truncate",
              preview && "max-w-1/2 shrink-0",
              active && "tool-running-label",
            )}
          >
            {summary}
          </span>
          {hasProblem ? (
            <span className="shrink-0 text-caption">
              {failed ? t("Failed") : t("Interrupted")}
            </span>
          ) : null}
          <ChevronRight
            aria-hidden="true"
            className="size-3.5 shrink-0 transition-transform group-data-[state=open]/activity-batch:rotate-90"
          />
          {preview ? (
            <span
              aria-hidden="true"
              className="min-w-0 truncate text-muted-foreground"
            >
              {preview}
            </span>
          ) : null}
        </CollapsibleTrigger>
      ) : null}
      <TranscriptDisclosureContent
        id={contentId}
        open={open}
        className="activity-batch-content"
      >
        <section
          className="activity-batch-viewport"
          aria-label={grouped ? t("Activity details") : undefined}
          tabIndex={grouped ? 0 : undefined}
        >
          <SingleActivityToggle.Provider
            value={grouped ? undefined : onOpenChange}
          >
            {children}
          </SingleActivityToggle.Provider>
        </section>
      </TranscriptDisclosureContent>
    </Collapsible>
  )
}
