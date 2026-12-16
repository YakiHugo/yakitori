import { Brain, ChevronRight, LoaderCircle, Monitor, Wrench } from "lucide-react"
import { type ReactNode, useId } from "react"
import {
  type ActivityBatchEntry,
  isComputerToolEntry,
  rawReasoningPreview,
  summarizeToolBatch,
} from "../conversation-activity.ts"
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
  const { grouped, open, onOpenChange, explicitlyClosed } =
    useActivityBatchDisclosure(entries)
  const contentId = useId()
  const tools = entries.filter((entry) => entry.kind === "tool")
  const hosted = entries.filter((entry) => entry.kind === "hosted_tool")
  const streamingReasoning = entries.findLast(
    (entry) => entry.kind === "reasoning" && entry.status === "streaming",
  )
  const preview =
    !open && !explicitlyClosed && streamingReasoning
      ? rawReasoningPreview(streamingReasoning)
      : undefined
  const active =
    streamingReasoning !== undefined ||
    tools.some((entry) => entry.state === "requested") ||
    hosted.some(({ tool }) => tool.status === "running")
  const failed =
    tools.some(
      (entry) => entry.state === "failed" || entry.resultError === true,
    ) || hosted.some(({ tool }) => tool.status === "failed")
  const interrupted =
    tools.some((entry) => entry.state === "interrupted") ||
    hosted.some(({ tool }) => tool.status === "interrupted")
  const hasProblem = failed || interrupted
  const summary =
    [
      tools.length > 0 ? summarizeToolBatch(tools) : undefined,
      hosted.length > 0
        ? `${hosted.length} hosted ${hosted.length === 1 ? "call" : "calls"}`
        : undefined,
    ]
      .filter(Boolean)
      .join(", ") || "Reasoning"
  const computerOnly =
    hosted.length === 0 && tools.length > 0 && tools.every(isComputerToolEntry)
  const Icon = active
    ? LoaderCircle
    : computerOnly
      ? Monitor
      : tools.length + hosted.length > 0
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
              {failed ? "Failed" : "Interrupted"}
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
          aria-label={grouped ? "Activity details" : undefined}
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
