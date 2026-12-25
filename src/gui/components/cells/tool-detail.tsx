import { useTranslation } from "../../i18n/use-translation.ts"
import { Copy, ExternalLink } from "lucide-react"
import { useState } from "react"
import {
  fileActionLabel,
  openFileTarget,
  openUrlTarget,
} from "../../lib/open-resource.ts"
import { cn } from "../../lib/utils.ts"
import type { FileTarget, ToolDetail } from "../../tool-presentation.ts"
import { DiffView } from "./diff-view.tsx"

export function ToolDetailView({
  detail,
  workspaceRoot,
  pending = false,
}: Readonly<{
  detail?: ToolDetail | undefined
  workspaceRoot?: string | undefined
  pending?: boolean
}>) {
  const { t } = useTranslation()
  if (detail === undefined) {
    return (
      <p className="text-caption text-muted-foreground">
        {pending ? t("Waiting for a result…") : t("No output returned.")}
      </p>
    )
  }
  switch (detail.kind) {
    case "file_excerpt":
      return (
        <div className="space-y-2">
          <FileLink
            target={{
              kind: "file",
              path: detail.path,
              ...(detail.startLine === undefined
                ? {}
                : { line: detail.startLine }),
            }}
            workspaceRoot={workspaceRoot}
          />
          <pre
            className={
              detail.truncated
                ? "tool-output max-h-96 [mask-image:linear-gradient(to_bottom,black_84%,transparent)]"
                : "tool-output max-h-96"
            }
          >
            {detail.content}
          </pre>
        </div>
      )
    case "file_matches":
      return (
        <div
          className={
            detail.truncated
              ? "space-y-3 [mask-image:linear-gradient(to_bottom,black_88%,transparent)]"
              : "space-y-3"
          }
        >
          {detail.groups.map((group) => (
            <div key={group.path} className="space-y-1">
              <FileLink
                target={{ kind: "file", path: group.path }}
                workspaceRoot={workspaceRoot}
              />
              <div className="space-y-0.5 font-mono text-code">
                {group.matches.map((match) => (
                  <FileMatchRow
                    key={`${match.line ?? "line"}:${match.text ?? ""}`}
                    path={group.path}
                    line={match.line}
                    text={match.text}
                    workspaceRoot={workspaceRoot}
                  />
                ))}
              </div>
            </div>
          ))}
        </div>
      )
    case "file_list":
      return (
        <div
          className={
            detail.truncated
              ? "space-y-0.5 [mask-image:linear-gradient(to_bottom,black_88%,transparent)]"
              : "space-y-0.5"
          }
        >
          {detail.paths.map((path) => (
            <FileLink
              key={path}
              target={{ kind: "file", path }}
              workspaceRoot={workspaceRoot}
            />
          ))}
        </div>
      )
    case "diff":
      return (
        <div className="space-y-2">
          {detail.path === undefined ? null : (
            <FileLink
              target={{ kind: "file", path: detail.path }}
              workspaceRoot={workspaceRoot}
            />
          )}
          <DiffView
            diff={detail.diff}
            {...(detail.path === undefined ? {} : { path: detail.path })}
          />
        </div>
      )
    case "file_changes":
      return (
        <div className="space-y-4">
          {detail.errorText === undefined ? null : (
            <TextOutput text={detail.errorText} />
          )}
          {detail.changes.map((change) => (
            <div key={`${change.kind}:${change.path}`} className="space-y-2">
              <div className="flex items-center gap-2">
                <span className="text-caption font-medium tracking-wide text-muted-foreground uppercase">
                  {change.kind}
                </span>
                <FileLink
                  target={{ kind: "file", path: change.path }}
                  workspaceRoot={workspaceRoot}
                />
                {change.kind !== "update" ||
                change.movePath === undefined ? null : (
                  <>
                    <span className="text-muted-foreground">→</span>
                    <FileLink
                      target={{ kind: "file", path: change.movePath }}
                      workspaceRoot={workspaceRoot}
                    />
                  </>
                )}
              </div>
              {change.diff === undefined ? null : (
                <DiffView diff={change.diff} path={change.path} />
              )}
            </div>
          ))}
        </div>
      )
    case "command":
      return (
        <CommandOutput
          command={detail.command}
          resultText={detail.resultText}
          errorMessage={detail.errorMessage}
        />
      )
    case "links":
      return detail.links.length === 0 ? (
        <TextOutput text={detail.fallbackText ?? t("No links returned.")} />
      ) : (
        <div className="space-y-2">
          {detail.summary ? <TextOutput text={detail.summary} /> : null}
          {detail.links.map((link) => (
            <UrlLink key={link.url} title={link.title} url={link.url} />
          ))}
        </div>
      )
    case "collaboration":
      return detail.text === undefined ? (
        <p className="text-caption text-muted-foreground">
          {pending ? t("Waiting for a result…") : t("No output returned.")}
        </p>
      ) : (
        <TextOutput text={detail.text} />
      )
    case "text":
      return <TextOutput text={detail.text} />
  }
}

export function ToolFileLocations({
  locations,
  workspaceRoot,
}: Readonly<{
  locations: readonly Readonly<Omit<FileTarget, "kind">>[] | undefined
  workspaceRoot?: string | undefined
}>) {
  const { t } = useTranslation()
  if (!locations?.length) return null
  return (
    <section aria-label={t("Tool file locations")} className="space-y-0.5">
      {locations.map((location) => (
        <FileLink
          key={JSON.stringify(location)}
          target={{ kind: "file", ...location }}
          label={
            location.line === undefined
              ? location.path
              : `${location.path}:${location.line}`
          }
          workspaceRoot={workspaceRoot}
        />
      ))}
    </section>
  )
}

function FileLink({
  target,
  label = target.path,
  workspaceRoot,
}: {
  readonly target: FileTarget
  readonly label?: string
  readonly workspaceRoot?: string | undefined
}) {
  const { t } = useTranslation()
  const rawAction = fileActionLabel()
  return (
    <ActionButton
      label={label}
      title={t(rawAction)}
      copyIcon={rawAction === "Copy path"}
      mono
      action={() => openFileTarget(target, workspaceRoot)}
    />
  )
}

function FileMatchRow({
  path,
  line,
  text,
  workspaceRoot,
}: {
  readonly path: string
  readonly line?: number | undefined
  readonly text?: string | undefined
  readonly workspaceRoot?: string | undefined
}) {
  const { t } = useTranslation()
  const rawAction = fileActionLabel()
  return (
    <ActionButton
      label={text ?? ""}
      title={t(rawAction)}
      copyIcon={rawAction === "Copy path"}
      mono
      mutedPrefix={line === undefined ? undefined : String(line)}
      action={() =>
        openFileTarget(
          { kind: "file", path, ...(line === undefined ? {} : { line }) },
          workspaceRoot,
        )
      }
    />
  )
}

function UrlLink({
  title,
  url,
}: {
  readonly title: string
  readonly url: string
}) {
  const { t } = useTranslation()
  return (
    <ActionButton
      label={title}
      secondary={displayUrl(url)}
      title={t("Open in browser")}
      action={() => openUrlTarget({ kind: "url", url })}
    />
  )
}

function ActionButton({
  label,
  secondary,
  title,
  copyIcon = false,
  mono = false,
  mutedPrefix,
  action,
}: {
  readonly label: string
  readonly secondary?: string | undefined
  readonly title?: string | undefined
  readonly copyIcon?: boolean | undefined
  readonly mono?: boolean | undefined
  readonly mutedPrefix?: string | undefined
  readonly action: () => Promise<void>
}) {
  const { t } = useTranslation()
  const [error, setError] = useState<string>()
  const Icon = copyIcon ? Copy : ExternalLink
  return (
    <button
      type="button"
      title={error ?? title}
      className={cn(
        "group/action flex w-full min-w-0 items-baseline gap-2 rounded-sm px-1 py-0.5 text-left text-caption outline-none hover:bg-background/65 focus-visible:bg-background/80",
        mono && "font-mono text-code",
        error !== undefined && "text-destructive",
      )}
      onClick={() => {
        setError(undefined)
        void action().catch((reason: unknown) => {
          setError(
            reason instanceof Error ? reason.message : t("Could not open"),
          )
        })
      }}
    >
      {mutedPrefix === undefined ? null : (
        <span className="w-8 shrink-0 text-right text-muted-foreground">
          {mutedPrefix}
        </span>
      )}
      <span
        className={cn(
          "min-w-0 truncate",
          error === undefined
            ? "text-(--conversation-detail-foreground) group-hover/action:text-foreground"
            : "text-destructive",
        )}
      >
        {error ?? label}
      </span>
      {secondary === undefined ? null : (
        <span className="ml-auto hidden shrink-0 text-caption text-muted-foreground sm:inline">
          {secondary}
        </span>
      )}
      <Icon
        aria-hidden="true"
        className="size-3 shrink-0 self-center text-muted-foreground opacity-60 group-hover/action:opacity-100 group-focus-visible/action:opacity-100"
      />
    </button>
  )
}

function TextOutput({ text }: { readonly text: string }) {
  return <pre className="tool-output max-h-96">{text}</pre>
}

function CommandOutput({
  command,
  resultText,
  errorMessage,
}: Readonly<{
  command: string
  resultText?: string | undefined
  errorMessage?: string | undefined
}>) {
  return (
    <pre className="tool-output max-h-96">
      {`$ ${command}`}
      {resultText === undefined ? "" : `\n${resultText}`}
      {errorMessage === undefined || errorMessage === resultText ? null : (
        <span className="block text-destructive">{errorMessage}</span>
      )}
    </pre>
  )
}

function displayUrl(value: string): string {
  try {
    const url = new URL(value)
    return url.hostname
  } catch {
    return value
  }
}
