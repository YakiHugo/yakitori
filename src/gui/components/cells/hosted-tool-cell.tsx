import {
  ChevronRight,
  CircleAlert,
  Code2,
  Globe,
  Image,
  LoaderCircle,
  type LucideIcon,
  Search,
  Wrench,
} from "lucide-react"
import { useId } from "react"
import type { HostedToolBlock } from "../../../protocol/hosted-tool.ts"
import type { ExecutionEntry } from "../../../shared/execution-view.ts"
import type { Message } from "../../i18n/messages.ts"
import { useTranslation } from "../../i18n/use-translation.ts"
import { openUrlTarget } from "../../lib/open-resource.ts"
import { cn } from "../../lib/utils.ts"
import { useActivityDetail } from "../activity-disclosure.ts"
import { spinActivityIcon, sweepActivityLabel } from "../activity-motion.ts"
import { SourceCode } from "../source-code.tsx"
import { TranscriptDisclosureContent } from "../transcript-disclosure.tsx"
import { Collapsible, CollapsibleTrigger } from "../ui/collapsible.tsx"
import "../activity-timeline.css"

const toolPresentation: Record<
  HostedToolBlock["kind"],
  Readonly<{ icon: LucideIcon; verb: Message; activeVerb: Message }>
> = {
  web_search: {
    icon: Globe,
    verb: "Search web",
    activeVerb: "Searching web",
  },
  web_fetch: {
    icon: Globe,
    verb: "Fetch page",
    activeVerb: "Fetching",
  },
  file_search: {
    icon: Search,
    verb: "Search files",
    activeVerb: "Searching",
  },
  code_execution: {
    icon: Code2,
    verb: "Run code",
    activeVerb: "Running",
  },
  mcp: {
    icon: Wrench,
    verb: "Remote tool",
    activeVerb: "Running",
  },
  image_generation: {
    icon: Image,
    verb: "Generate image",
    activeVerb: "Creating",
  },
  lookup: {
    icon: Search,
    verb: "Look up information",
    activeVerb: "Searching",
  },
}

export function HostedToolCell({
  entry,
}: Readonly<{
  entry: Extract<ExecutionEntry, { kind: "hosted_tool" }>
}>) {
  const { t } = useTranslation()
  const { tool } = entry
  const { open, onOpenChange } = useActivityDetail(entry)
  const contentId = useId()
  const active = tool.status === "running"
  const failed = tool.status === "failed"
  const interrupted = tool.status === "interrupted"
  const web = tool.kind === "web_search" || tool.kind === "web_fetch"
  const resultLines = web
    ? [
        ...new Set([
          ...(tool.kind === "web_fetch" &&
          tool.label !== undefined &&
          webUrl(tool.label) !== undefined
            ? [tool.label]
            : []),
          ...(tool.detail
            ?.split("\n")
            .map((line) => line.trim())
            .filter(Boolean) ?? []),
        ]),
      ]
    : []
  const config = toolPresentation[tool.kind]
  const Icon = active ? LoaderCircle : failed ? CircleAlert : config.icon
  const statusLabel = failed
    ? t("Failed")
    : interrupted
      ? t("Interrupted")
      : undefined
  const rawSubject = tool.label?.trim() ?? ""
  const subject =
    rawSubject !== "" && tool.kind === "web_search"
      ? `“${rawSubject}”`
      : rawSubject
  const hasDetails =
    Boolean(tool.detail) ||
    tool.sourceCode !== undefined ||
    resultLines.length > 0

  const rowBody = (
    <>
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
            {t(active ? config.activeVerb : config.verb)}
          </span>
          {subject === "" ? null : (
            <span
              title={subject}
              className={cn(
                "tool-subject",
                (tool.kind === "web_fetch" || tool.kind === "code_execution") &&
                  "font-mono",
              )}
            >
              {subject}
            </span>
          )}
        </span>
        {statusLabel === undefined ? null : (
          <span className="tool-meta">
            <span className="tool-state">{statusLabel}</span>
          </span>
        )}
      </span>
    </>
  )

  if (!hasDetails) {
    return (
      <div
        className="tool-cell"
        data-status={
          failed ? "failed" : interrupted ? "interrupted" : tool.status
        }
      >
        <div className="tool-header">
          <div className="tool-trigger">{rowBody}</div>
        </div>
      </div>
    )
  }

  return (
    <Collapsible
      open={open}
      onOpenChange={onOpenChange}
      className="group/tool tool-cell"
      data-status={
        failed ? "failed" : interrupted ? "interrupted" : tool.status
      }
    >
      <div className="tool-header">
        <CollapsibleTrigger aria-controls={contentId} className="tool-trigger">
          {rowBody}
          <ChevronRight aria-hidden="true" className="tool-chevron" />
        </CollapsibleTrigger>
      </div>
      <TranscriptDisclosureContent
        id={contentId}
        open={open}
        className="tool-details"
      >
        <div className="tool-detail-surface">
          {tool.sourceCode === undefined ? null : (
            <SourceCode
              code={tool.sourceCode}
              path="hosted.py"
              className="mt-2 max-h-64 overflow-auto"
            />
          )}
          {resultLines.length > 0 ? (
            <ul
              className="max-h-64 space-y-1 overflow-auto text-detail"
              aria-label={t("Hosted web results")}
            >
              {resultLines.map((line) => {
                const url = webUrl(line)
                return (
                  <li key={line} className="break-all">
                    {url === undefined ? (
                      line
                    ) : (
                      <a
                        href={url}
                        target="_blank"
                        rel="noreferrer"
                        className="underline"
                        onClick={(event) => {
                          if (window.yakitoriDesktop === undefined) return
                          event.preventDefault()
                          void openUrlTarget({ kind: "url", url })
                        }}
                      >
                        {line}
                      </a>
                    )}
                  </li>
                )
              })}
            </ul>
          ) : tool.detail ? (
            <pre className="tool-output max-h-64">{tool.detail}</pre>
          ) : null}
        </div>
      </TranscriptDisclosureContent>
    </Collapsible>
  )
}

function webUrl(text: string): string | undefined {
  if (/\s/u.test(text)) return undefined
  const url = URL.parse(text)
  return url !== null &&
    (url.protocol === "https:" || url.protocol === "http:") &&
    !url.username &&
    !url.password
    ? url.href
    : undefined
}
