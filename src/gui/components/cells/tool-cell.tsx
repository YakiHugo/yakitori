import {
  ArrowRightLeft,
  ArrowUpRight,
  ChartNoAxesCombined,
  Check,
  ChevronRight,
  CircleAlert,
  Code2,
  Copy,
  ExternalLink,
  FilePenLine,
  FileText,
  Folder,
  Globe,
  Image,
  LoaderCircle,
  type LucideIcon,
  MessageSquare,
  Monitor,
  Package,
  Search,
  Terminal,
  Trash2,
  Users,
  Wrench,
} from "lucide-react"
import { useId, useState } from "react"
import { computerUseServerName } from "../../../protocol/connections.ts"
import { parseUserQuestions } from "../../../protocol/user-interaction.ts"
import type { ComputerAppContext } from "../../computer-activity.ts"
import type { ExecutionEntry } from "../../../shared/execution-view.ts"
import { useTranslation } from "../../i18n/use-translation.ts"
import {
  fileActionLabel,
  openFileTarget,
  openUrlTarget,
} from "../../lib/open-resource.ts"
import { cn } from "../../lib/utils.ts"
import { useSessionStore } from "../../store/renderer-stores.ts"
import {
  presentTool,
  type ToolIconName,
  type ToolTarget,
} from "../../tool-presentation.ts"
import { useActivityDetail } from "../activity-disclosure.ts"
import { spinActivityIcon, sweepActivityLabel } from "../activity-motion.ts"
import { useComputerActivityContext } from "../computer-activity-context.ts"
import { useConversationScope } from "../conversation-scope.tsx"
import { TranscriptDisclosureContent } from "../transcript-disclosure.tsx"
import { TranscriptPresenterSlot } from "../transcript-presenters.tsx"
import { Collapsible, CollapsibleTrigger } from "../ui/collapsible.tsx"
import { UserQuestionsCell } from "./session-progress-cell.tsx"
import { ToolDetailView, ToolFileLocations } from "./tool-detail.tsx"
import { ToolResultParts } from "./tool-result-parts.tsx"
import "../activity-timeline.css"

type ToolEntry = Extract<ExecutionEntry, { readonly kind: "tool" }>

const toolIcons: Readonly<Record<ToolIconName, LucideIcon>> = {
  terminal: Terminal,
  code: Code2,
  file_read: FileText,
  folder: Folder,
  image: Image,
  file_edit: FilePenLine,
  file_delete: Trash2,
  file_move: ArrowRightLeft,
  search: Search,
  globe: Globe,
  skill: Package,
  users: Users,
  thread: MessageSquare,
  monitor: Monitor,
  tool: Wrench,
  visualization: ChartNoAxesCombined,
}

export function ToolCell({
  entry,
  workspaceRoot,
  onOpenSession,
  separateMedia = false,
  apiBase: apiBaseOverride,
  computerContext: computerContextOverride,
}: Readonly<{
  entry: ToolEntry
  workspaceRoot?: string | undefined
  onOpenSession?: ((sessionId: string) => Promise<void>) | undefined
  separateMedia?: boolean
  apiBase?: string | undefined
  computerContext?: ComputerAppContext | undefined
}>) {
  const { t } = useTranslation()
  const storeApiBase = useSessionStore((state) => state.apiBase)
  const apiBase = apiBaseOverride ?? storeApiBase
  const computerContextFromTree = useComputerActivityContext()
  const presentation = presentTool(
    entry,
    t,
    computerContextOverride ?? computerContextFromTree,
  )
  const resultParts = separateMedia
    ? entry.resultContent?.filter((part) => part.type === "text")
    : entry.resultContent
  const collaboration =
    presentation.detail?.kind === "collaboration"
      ? presentation.detail
      : undefined
  const { interactiveQuestions, capabilities } = useConversationScope()
  const { open, onOpenChange } = useActivityDetail(entry)
  const active = entry.state === "requested"
  const contentId = useId()
  const failed = entry.state === "failed" || entry.resultError === true
  const interrupted = entry.state === "interrupted"
  const subject =
    presentation.target?.kind === "file" &&
    presentation.subject === presentation.target.path
      ? (presentation.subject.split(/[\\/]/).filter(Boolean).at(-1) ??
        presentation.subject)
      : presentation.subject
  const statusLabel = failed
    ? t("Failed")
    : interrupted
      ? t("Interrupted")
      : entry.state === "skipped"
        ? t("Skipped")
        : undefined
  const triggerLabel =
    subject === presentation.subject
      ? undefined
      : [
          active ? presentation.activeVerb : presentation.verb,
          presentation.subject,
          statusLabel,
          ...presentation.meta,
        ]
          .filter(Boolean)
          .join(" ")
  const isComputer =
    entry.execution.type === "mcp_tool_call" &&
    entry.execution.server === computerUseServerName
  const Icon = active
    ? LoaderCircle
    : failed
      ? CircleAlert
      : toolIcons[presentation.icon]

  const hasResourceAction =
    presentation.target !== undefined &&
    (presentation.target.kind !== "session" || onOpenSession !== undefined)
  const hasIconAction =
    hasResourceAction &&
    (presentation.target.kind === "file" || presentation.target.kind === "url")

  if (!entry.resultError && entry.output !== undefined) {
    if (
      interactiveQuestions &&
      capabilities.historyOwnership === "canonical" &&
      entry.execution.name === "request_user_input_async"
    ) {
      const request = parseUserQuestions(entry.output)
      if (request)
        return (
          <UserQuestionsCell
            key={entry.toolCallId}
            request={request}
            toolCallId={entry.toolCallId}
            itemId={entry.execution.itemId}
          />
        )
    }
  }

  return (
    <Collapsible
      open={open}
      onOpenChange={onOpenChange}
      className={cn(
        "group/tool",
        "tool-cell",
        collaboration !== undefined && "agent-collaboration",
      )}
      data-status={
        failed ? "failed" : interrupted ? "interrupted" : entry.state
      }
      data-origin={entry.origin ?? "local"}
      data-computer={isComputer ? "true" : undefined}
      data-notice={presentation.hasNotice || undefined}
    >
      <div className="tool-header">
        <CollapsibleTrigger
          aria-controls={contentId}
          aria-label={triggerLabel}
          data-has-icon-action={hasIconAction || undefined}
          className="tool-trigger"
        >
          <Icon
            aria-hidden="true"
            ref={active ? spinActivityIcon : undefined}
            className="tool-icon"
          />
          <span className="tool-summary">
            <span className="tool-title">
              <span
                ref={active ? sweepActivityLabel : undefined}
                className={cn("tool-verb", active && "tool-running-label")}
              >
                {active ? presentation.activeVerb : presentation.verb}
              </span>
              {presentation.subject === "" ? null : (
                <span
                  title={presentation.subject}
                  className={cn(
                    "tool-subject",
                    presentation.subjectTone === "code" && "font-mono",
                  )}
                >
                  {subject}
                </span>
              )}
            </span>
            {statusLabel ||
            (collaboration === undefined && presentation.meta.length > 0) ? (
              <span className="tool-meta">
                {statusLabel ? (
                  <span className="tool-state" title={entry.resultErrorMessage}>
                    {statusLabel}
                  </span>
                ) : null}
                {(collaboration === undefined ? presentation.meta : []).map(
                  (part) => (
                    <span key={part}>{part}</span>
                  ),
                )}
              </span>
            ) : null}
          </span>
          <ChevronRight aria-hidden="true" className="tool-chevron" />
        </CollapsibleTrigger>
        {!hasResourceAction ? null : (
          <ResourceAction
            target={presentation.target}
            recipient={collaboration?.receivers[0]?.path}
            compact={collaboration !== undefined}
            workspaceRoot={workspaceRoot}
            onOpenSession={onOpenSession}
          />
        )}
      </div>
      {collaboration === undefined ||
      collaboration.receivers.length < 2 ? null : (
        <div className="agent-collaboration-recipients">
          {collaboration.receivers.map((receiver) => (
            <div
              key={receiver.sessionId}
              className="agent-collaboration-recipient"
            >
              {onOpenSession === undefined ? (
                <span
                  className="truncate text-muted-foreground"
                  title={receiver.path}
                >
                  {receiver.path}
                </span>
              ) : (
                <ResourceAction
                  target={{ kind: "session", sessionId: receiver.sessionId }}
                  recipient={receiver.path}
                  onOpenSession={onOpenSession}
                />
              )}
            </div>
          ))}
        </div>
      )}
      <TranscriptDisclosureContent
        id={contentId}
        open={open}
        className="tool-details"
      >
        <div className="tool-detail-surface">
          {entry.resultErrorMessage === undefined ||
          presentation.detail?.kind === "command" ||
          entry.resultText?.includes(entry.resultErrorMessage) ? null : (
            <p className="tool-error">{entry.resultErrorMessage}</p>
          )}
          {collaboration?.request === undefined ? null : (
            <p className="tool-collaboration-request">
              {collaboration.request}
            </p>
          )}
          <ToolFileLocations
            locations={entry.locations}
            workspaceRoot={workspaceRoot}
          />
          <TranscriptPresenterSlot
            name="tool_detail"
            context={{ entry, presentation }}
            fallback={
              entry.resultContent?.some((part) => part.type !== "text") &&
              resultParts !== undefined &&
              resultParts.length > 0 ? (
                <ToolResultParts
                  parts={resultParts}
                  toolCallId={entry.toolCallId}
                  apiBase={apiBase}
                />
              ) : (
                <ToolDetailView
                  detail={presentation.detail}
                  pending={active}
                  workspaceRoot={workspaceRoot}
                />
              )
            }
          />
        </div>
      </TranscriptDisclosureContent>
    </Collapsible>
  )
}

function ResourceAction({
  target,
  workspaceRoot,
  onOpenSession,
  recipient,
  compact = false,
}: Readonly<{
  target: ToolTarget
  workspaceRoot?: string | undefined
  onOpenSession?: ((sessionId: string) => Promise<void>) | undefined
  recipient?: string | undefined
  compact?: boolean
}>) {
  const { t } = useTranslation()
  const [error, setError] = useState<string>()
  const [copiedPath, setCopiedPath] = useState<string>()
  const fileKey =
    target.kind === "file" ? `${target.path}:${target.line ?? ""}` : undefined
  const rawFileLabel =
    target.kind === "file"
      ? fileActionLabel(target.path, workspaceRoot)
      : undefined
  const isCopyPath = rawFileLabel === "Copy path"
  const label =
    rawFileLabel !== undefined
      ? t(rawFileLabel)
      : target.kind === "url"
        ? t("Open in browser")
        : recipient === undefined
          ? t("View trace")
          : t("View trace for {0}", recipient)
  const copied = isCopyPath && copiedPath === fileKey
  const iconOnly =
    (target.kind === "file" || target.kind === "url") &&
    !copied &&
    error === undefined
  const Icon = copied
    ? Check
    : isCopyPath
      ? Copy
      : target.kind === "file"
        ? FileText
        : ExternalLink
  return (
    <button
      type="button"
      aria-label={label}
      aria-description={error}
      title={error ?? label}
      data-icon-only={iconOnly || undefined}
      className={cn(
        target.kind === "session" ? "agent-trace-link" : "tool-resource-action",
        "text-muted-foreground hover:text-foreground",
        error !== undefined && "text-destructive hover:text-destructive",
      )}
      onClick={async (event) => {
        setError(undefined)
        setCopiedPath(undefined)
        const action =
          target.kind === "file"
            ? openFileTarget(target, workspaceRoot, event)
            : target.kind === "url"
              ? openUrlTarget(target)
              : onOpenSession?.(target.sessionId)
        if (action === undefined) {
          setError(t("Child task is not available"))
          return
        }
        await action
          .then(() => {
            if (isCopyPath) setCopiedPath(fileKey)
          })
          .catch((reason: unknown) => {
            setError(
              reason instanceof Error ? reason.message : t("Could not open"),
            )
          })
      }}
    >
      {target.kind === "session" ? (
        <>
          <span>
            {compact ? t("View trace") : (recipient ?? t("View trace"))}
          </span>
          <ArrowUpRight className="size-3.5" />
        </>
      ) : (
        <>
          <Icon aria-hidden="true" className="size-3.5" />
          <span aria-live="polite" className={iconOnly ? "sr-only" : undefined}>
            {error === undefined ? (copied ? t("Copied") : label) : t("Retry")}
          </span>
        </>
      )}
    </button>
  )
}
