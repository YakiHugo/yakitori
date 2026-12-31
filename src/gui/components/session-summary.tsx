import {
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  FileText,
  Folder,
  Image,
  List,
  Server,
  Users,
} from "lucide-react"
import { Suspense, useEffect, useId, useMemo, useRef, useState } from "react"
import { createPortal } from "react-dom"
import type { UserAttachment } from "../../protocol/asset-types.ts"
import { assetSourceKey } from "../../protocol/asset-types.ts"
import type {
  ExecutionEntry,
  TurnTiming,
} from "../../protocol/execution-view.ts"
import type { ContextExcerpt } from "../../protocol/input-context.ts"
import type { SessionCacheExpiry } from "../../protocol/session-cache-expiry.ts"
import { attachmentUrl } from "../composer-attachments.ts"
import { executionEntries } from "../../shared/execution-view.ts"
import { useSessionAgents } from "../hooks/use-session-agents.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { isUnmodifiedEscape } from "../lib/escape-key.ts"
import { getAppRpcClient } from "../lib/rpc-client.ts"
import { useEngineStore } from "../store/engine-store.ts"
import { useSessionStore, useSidebarStore } from "../store/renderer-stores.ts"
import { useWorkspaceStore } from "../store/workspace-store.ts"
import { formatContextTokens } from "../usage-format.ts"
import { scrollToContextSource } from "./excerpt-source.tsx"
import { PdfAttachmentCard } from "./pdf-attachment.tsx"
import { VideoAttachmentCard } from "./video-attachment.tsx"
import { TelemetryRail } from "./telemetry-rail.tsx"
import { useDeveloperPlugins } from "./workspace-views.ts"
import "./session-summary.css"

const emptyEntries: readonly ExecutionEntry[] = []

function formatExpiryClock(expiresAtMs: number, nowMs: number, locale: string) {
  const clock = new Date(expiresAtMs).toLocaleTimeString(locale, {
    hour: "2-digit",
    minute: "2-digit",
  })
  const remainingMs = expiresAtMs - nowMs
  if (remainingMs <= 0) return clock
  if (remainingMs < 60_000) return `<1m · ${clock}`
  if (remainingMs >= 3_600_000) {
    const hours = Math.round(remainingMs / 3_600_000)
    return `~${hours}h · ${clock}`
  }
  const minutes = Math.ceil(remainingMs / 60_000)
  return `~${minutes}m · ${clock}`
}

function externalEngineCacheExpiry(
  engineId: string | undefined,
  engineLabel: string | undefined,
  turnTimings: Readonly<Record<string, TurnTiming>> | undefined,
): SessionCacheExpiry | undefined {
  if (!engineId || !turnTimings) return undefined
  let latestCompletedAt: string | undefined
  let latestMs = Number.NEGATIVE_INFINITY
  for (const timing of Object.values(turnTimings)) {
    if (timing.outcome?.status !== "completed" || !timing.completedAt) continue
    const parsed = Date.parse(timing.completedAt)
    if (Number.isFinite(parsed) && parsed > latestMs) {
      latestMs = parsed
      latestCompletedAt = timing.completedAt
    }
  }
  if (!latestCompletedAt || !Number.isFinite(latestMs)) return undefined

  const normalized = engineId.toLowerCase()
  const provider = engineLabel || engineId
  if (normalized.includes("codex")) {
    return {
      provider,
      lastTurnCompletedAt: latestCompletedAt,
      ttlDescription: "At least 30 minutes after last use",
      expiresAt: new Date(latestMs + 30 * 60_000).toISOString(),
      status: "minimum",
    }
  }
  if (normalized.includes("claude")) {
    return {
      provider,
      lastTurnCompletedAt: latestCompletedAt,
      ttlDescription: "Estimated ~5 minutes after last use",
      expiresAt: new Date(latestMs + 5 * 60_000).toISOString(),
      status: "estimated",
    }
  }
  if (normalized.includes("gemini")) {
    return {
      provider,
      lastTurnCompletedAt: latestCompletedAt,
      ttlDescription: "Estimated ~5 minutes (implicit cache)",
      expiresAt: new Date(latestMs + 5 * 60_000).toISOString(),
      status: "estimated",
    }
  }
  if (normalized.includes("grok")) {
    return {
      provider,
      lastTurnCompletedAt: latestCompletedAt,
      ttlDescription: "Estimated ~5 minutes (may be evicted earlier)",
      expiresAt: new Date(latestMs + 5 * 60_000).toISOString(),
      status: "estimated",
    }
  }
  return undefined
}

export function SessionSummary({
  onOpenChange,
}: Readonly<{ onOpenChange?(open: boolean): void }> = {}) {
  const externalEngine = useEngineStore((state) => state.engineId)
  const external = externalEngine !== undefined
  const externalSessionId = useEngineStore((state) => state.sessionId)
  const externalCwd = useEngineStore(
    (state) =>
      (state.snapshot?.session.id === state.sessionId
        ? state.snapshot?.session.cwd
        : undefined) ??
      state.sessions.find(({ id }) => id === state.sessionId)?.cwd,
  )
  const externalProjectId = useEngineStore(
    (state) =>
      (state.snapshot?.session.id === state.sessionId
        ? state.snapshot?.session.projectId
        : undefined) ??
      state.sessions.find(({ id }) => id === state.sessionId)?.projectId,
  )
  const draftProjectId = useEngineStore((state) => state.draftProjectId)
  const draftCwd = useEngineStore((state) => state.draftCwd)
  const externalEntries = useEngineStore(
    (state) => state.view?.executionView.entries ?? emptyEntries,
  )
  const externalUsage = useEngineStore((state) => state.view?.chrome.usage)
  const externalTurnTimings = useEngineStore(
    (state) => state.view?.executionView.turnTimings,
  )
  const externalEngineLabel = useEngineStore(
    (state) =>
      state.engines.find((engine) => engine.id === state.engineId)?.label,
  )

  const nativeSessionId = useSessionStore((state) => state.selection.sessionId)
  const selectedSession = useSessionStore((state) => state.selectedSession)
  const executionCwd = useSessionStore(
    (state) => state.execution.workingDirectory,
  )
  const nativeEntries = useSessionStore((state) =>
    executionEntries(state.execution),
  )
  const apiBase = useSessionStore((state) => state.apiBase)
  const projects = useSidebarStore((state) => state.projects)
  const currentProject = useSidebarStore((state) => state.currentProject)

  // Avoid flashing the previous session's context while switching sessions.
  if (
    !external &&
    nativeSessionId !== undefined &&
    selectedSession?.id !== nativeSessionId
  )
    return null

  const loadedNativeSessionId =
    !external &&
    nativeSessionId !== undefined &&
    selectedSession?.id === nativeSessionId
      ? nativeSessionId
      : undefined
  const cwd = external
    ? externalSessionId === undefined
      ? draftCwd
      : externalCwd
    : loadedNativeSessionId !== undefined
      ? (executionCwd ?? selectedSession?.workingDirectory)
      : projects.find((project) => project.id === currentProject)?.roots[0]

  const activeSessionId = external ? externalSessionId : loadedNativeSessionId
  if (activeSessionId === undefined && cwd === undefined) return null

  const projectId = external
    ? externalSessionId === undefined
      ? draftProjectId
      : externalProjectId
    : loadedNativeSessionId !== undefined
      ? selectedSession?.projectId
      : currentProject
  const projectName = projects.find((project) => project.id === projectId)?.name
  const externalCacheExpiry = external
    ? externalEngineCacheExpiry(
        externalEngine,
        externalEngineLabel,
        externalTurnTimings,
      )
    : undefined

  return (
    <SummaryPopover
      key={`${external ? `ext:${externalEngine}:${externalSessionId ?? "draft"}` : `nat:${loadedNativeSessionId ?? "draft"}`}:${apiBase}:${cwd ?? ""}`}
      cwd={cwd}
      projectName={projectName}
      apiBase={apiBase}
      gitInfo={loadedNativeSessionId ? selectedSession?.gitInfo : undefined}
      cacheExpiry={
        loadedNativeSessionId
          ? selectedSession?.cacheExpiry
          : externalCacheExpiry
      }
      entries={
        external
          ? externalSessionId
            ? externalEntries
            : emptyEntries
          : loadedNativeSessionId
            ? nativeEntries
            : emptyEntries
      }
      nativeSessionId={loadedNativeSessionId}
      externalUsage={external && externalSessionId ? externalUsage : undefined}
      onOpenChange={onOpenChange}
    />
  )
}

function SummaryPopover({
  cwd,
  projectName,
  apiBase,
  gitInfo,
  cacheExpiry,
  entries,
  nativeSessionId: sessionId,
  externalUsage,
  onOpenChange,
}: Readonly<{
  cwd: string | undefined
  projectName?: string | undefined
  apiBase: string
  gitInfo?: import("../../protocol/session-metadata.ts").GitInfo | undefined
  cacheExpiry?: SessionCacheExpiry | undefined
  entries: readonly ExecutionEntry[]
  nativeSessionId?: string | undefined
  externalUsage?: Readonly<{ used: number; size: number }> | undefined
  onOpenChange?: ((open: boolean) => void) | undefined
}>) {
  const { locale, t } = useTranslation()
  const id = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const [anchor, setAnchor] = useState<{ top: number; right: number }>()
  const [now, setNow] = useState(() => Date.now())
  const [latestCacheExpiry, setLatestCacheExpiry] = useState(cacheExpiry)
  const [cacheReadFailed, setCacheReadFailed] = useState(false)
  const completedTurns = useSessionStore(
    (state) => state.execution.telemetry.turns,
  )
  const open = anchor !== undefined
  const setClosed = () => {
    setAnchor(undefined)
    onOpenChange?.(false)
  }
  const plugins = useDeveloperPlugins()
  const rolloutId = useSessionStore((state) => state.selectedSession?.rolloutId)
  const agents = useSessionAgents(apiBase, sessionId, open)
  const completedAgents = agents.agents.filter(
    (agent) => typeof agent.status === "object" && "completed" in agent.status,
  ).length
  const runningAgents = agents.agents.filter(
    (agent) => agent.status === "running" || agent.status === "pending_init",
  ).length
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(
    new URL(apiBase, window.location.href).hostname,
  )
  const sources = useMemo(() => {
    const attachments = new Map<string, UserAttachment>()
    const excerpts = new Map<string, ContextExcerpt>()
    for (const entry of entries) {
      if (entry.kind !== "user_input") continue
      for (const attachment of entry.content.attachments)
        attachments.set(assetSourceKey(attachment.file), attachment)
      for (const excerpt of entry.contextAttachments ?? [])
        excerpts.set(excerpt.id, excerpt)
    }
    return {
      attachments: [...attachments.values()],
      excerpts: [...excerpts.values()],
    }
  }, [entries])
  const sourceCount = sources.attachments.length + sources.excerpts.length
  const expiresAt = latestCacheExpiry?.expiresAt
    ? Date.parse(latestCacheExpiry.expiresAt)
    : undefined
  const expired = expiresAt !== undefined && now >= expiresAt
  const showCacheSection =
    cacheReadFailed ||
    (latestCacheExpiry !== undefined &&
      (latestCacheExpiry.status !== "unknown" ||
        latestCacheExpiry.ttlDescription !== "Cache lifetime unknown"))

  useEffect(() => setLatestCacheExpiry(cacheExpiry), [cacheExpiry])

  // The selected detail is projected from live events without the provider
  // selection recorded in the rollout. Refresh its server-owned cache summary
  // when a turn completes or the user opens Context after a completed turn.
  // biome-ignore lint/correctness/useExhaustiveDependencies: completedTurns invalidates the server-owned cache projection.
  useEffect(() => {
    if (!open || !sessionId) return
    let current = true
    setCacheReadFailed(false)
    void getAppRpcClient(apiBase)
      .request("session/turns/list", {
        sessionId,
        view: "outline",
        limit: 1,
        ...(rolloutId === undefined ? {} : { rolloutId }),
      })
      .then(
        (response) => {
          if (
            current &&
            (rolloutId === undefined || response.rolloutId === rolloutId)
          )
            setLatestCacheExpiry(response.cacheExpiry)
        },
        () => {
          if (current) setCacheReadFailed(true)
        },
      )
    return () => {
      current = false
    }
  }, [apiBase, completedTurns, open, rolloutId, sessionId])

  useEffect(() => {
    if (!open || expiresAt === undefined || expiresAt <= now) return
    const timer = window.setTimeout(
      () => setNow(Date.now()),
      Math.min(expiresAt - now + 100, 2_147_483_647),
    )
    return () => window.clearTimeout(timer)
  }, [open, expiresAt, now])

  useEffect(() => {
    if (!open) return
    panel.current?.focus()
    const inside = (target: EventTarget | null) =>
      target instanceof Node &&
      (panel.current?.contains(target) || trigger.current?.contains(target))
    const dismissOutside = (event: Event) => {
      if (!inside(event.target)) {
        setAnchor(undefined)
        onOpenChange?.(false)
      }
    }
    const dismissEscape = (event: KeyboardEvent) => {
      if (!isUnmodifiedEscape(event)) return
      event.preventDefault()
      event.stopPropagation()
      setAnchor(undefined)
      onOpenChange?.(false)
      trigger.current?.focus()
    }
    const dismissResize = () => {
      setAnchor(undefined)
      onOpenChange?.(false)
    }
    document.addEventListener("pointerdown", dismissOutside)
    document.addEventListener("focusin", dismissOutside)
    document.addEventListener("keydown", dismissEscape)
    window.addEventListener("resize", dismissResize)
    return () => {
      document.removeEventListener("pointerdown", dismissOutside)
      document.removeEventListener("focusin", dismissOutside)
      document.removeEventListener("keydown", dismissEscape)
      window.removeEventListener("resize", dismissResize)
    }
  }, [open, onOpenChange])

  const workspaceLabel =
    projectName || cwd?.split(/[\\/]/).filter(Boolean).at(-1) || cwd
  const workspaceInfo = (
    <>
      <div className="session-summary-group-head">
        <h3>{t("Workspace")}</h3>
      </div>
      {cwd && (
        <div className="session-summary-static-row" title={cwd}>
          <Folder size={14} className="session-summary-row-icon" aria-hidden="true" />
          <span className="session-summary-row-label">{workspaceLabel}</span>
        </div>
      )}
    </>
  )

  const showRuntimeGroup =
    Boolean(sessionId) ||
    Boolean(externalUsage && externalUsage.size > 0) ||
    showCacheSection
  const usagePercent =
    externalUsage && externalUsage.size > 0
      ? Math.min(100, Math.round((externalUsage.used / externalUsage.size) * 100))
      : undefined
  const cacheTone =
    expiresAt === undefined
      ? "uncertain"
      : latestCacheExpiry?.status === "minimum"
        ? expired
          ? "uncertain"
          : "warm"
        : expired
          ? "cold"
          : "warm"
  const cacheStatusLabel =
    expiresAt === undefined
      ? t("Provider cache")
      : latestCacheExpiry?.status === "minimum"
        ? expired
          ? t("Cache uncertain")
          : t("Cache warm")
        : expired
          ? t("Likely expired")
          : t("Possibly cached")
  const compactTtl = latestCacheExpiry
    ? /at least 30 minutes/i.test(latestCacheExpiry.ttlDescription)
      ? t("≥30 min")
      : /~5 minutes/i.test(latestCacheExpiry.ttlDescription)
        ? t("~5 min")
        : latestCacheExpiry.ttlDescription
    : undefined
  const cacheTooltip = latestCacheExpiry
    ? [
        `${t("Last turn:")} ${latestCacheExpiry.provider} · ${new Date(latestCacheExpiry.lastTurnCompletedAt).toLocaleString(locale)}`,
        latestCacheExpiry.ttlDescription,
        latestCacheExpiry.lastRequestStartedAt
          ? `${t("Last model request started:")} ${new Date(latestCacheExpiry.lastRequestStartedAt).toLocaleString(locale)}`
          : undefined,
        expiresAt !== undefined
          ? `${latestCacheExpiry.status === "minimum" ? t("Estimated earliest expiry") : t("Estimated expiry")}: ${new Date(expiresAt).toLocaleString(locale)}`
          : undefined,
      ]
        .filter(Boolean)
        .join("\n")
    : undefined

  return (
    <>
      <button
        ref={trigger}
        type="button"
        className="sidebar-icon session-summary-trigger"
        aria-label={t("Session context")}
        title={t("Session context")}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => {
          if (open) return setClosed()
          setNow(Date.now())
          const rect = trigger.current?.getBoundingClientRect()
          if (rect) {
            onOpenChange?.(true)
            setAnchor({
              top: rect.bottom + 8,
              right: Math.min(
                Math.max(12, window.innerWidth - rect.right),
                Math.max(12, window.innerWidth - 312),
              ),
            })
          }
        }}
      >
        <List size={16} aria-hidden="true" />
      </button>
      {anchor
        ? createPortal(
            <div
              ref={panel}
              id={id}
              role="dialog"
              aria-label={t("Session context")}
              tabIndex={-1}
              className="session-summary-popover"
              style={{
                top: anchor.top,
                right: anchor.right,
                maxHeight: `calc(100dvh - ${anchor.top + 12}px)`,
              }}
            >
              {(cwd || !local) && (
                <section className="session-summary-group">
                  {cwd && plugins ? (
                    <Suspense fallback={workspaceInfo}>
                      <plugins.changes.Summary
                        cwd={cwd}
                        apiBase={apiBase}
                        workspaceLabel={workspaceLabel ?? cwd}
                        defaultBranch={gitInfo?.branch}
                        onClose={setClosed}
                      />
                    </Suspense>
                  ) : workspaceInfo}
                  {!local ? (
                    <div className="session-summary-static-row">
                      <Server
                        size={14}
                        className="session-summary-row-icon"
                        aria-hidden="true"
                      />
                      <span className="session-summary-row-label session-summary-row-muted">
                        {new URL(apiBase).host}
                      </span>
                    </div>
                  ) : null}
                </section>
              )}

              {showRuntimeGroup ? (
                <section className="session-summary-group">
                  {showCacheSection ? (
                    <div className="session-summary-cache" title={cacheTooltip}>
                      {cacheReadFailed ? (
                        <p className="session-summary-empty">
                          {t("Could not refresh cache status.")}
                        </p>
                      ) : latestCacheExpiry ? (
                        <div className="session-summary-cache-line">
                          <span
                            className="session-summary-cache-dot"
                            data-tone={cacheTone}
                            aria-hidden="true"
                          />
                          <span className="session-summary-row-label">
                            <span className="session-summary-row-primary">
                              {cacheStatusLabel}
                            </span>
                            <span className="session-summary-row-muted">
                              {" · "}
                              {latestCacheExpiry.provider}
                              {compactTtl ? ` · ${compactTtl}` : ""}
                            </span>
                          </span>
                          {expiresAt !== undefined ? (
                            <span className="session-summary-row-trail session-summary-mono">
                              {formatExpiryClock(expiresAt, now, locale)}
                            </span>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                  {sessionId ? (
                    <div className="session-summary-telemetry">
                      <TelemetryRail />
                    </div>
                  ) : externalUsage && externalUsage.size > 0 ? (
                    <div className="session-summary-usage">
                      <div className="session-summary-usage-row">
                        <span>{t("Context window")}</span>
                        <strong>
                          {formatContextTokens(externalUsage.used)} /{" "}
                          {formatContextTokens(externalUsage.size)} ·{" "}
                          {usagePercent}%
                        </strong>
                      </div>
                      <div
                        className="session-summary-usage-track"
                        aria-hidden="true"
                      >
                        <div
                          className="session-summary-usage-fill"
                          style={{ width: `${usagePercent ?? 0}%` }}
                        />
                      </div>
                    </div>
                  ) : null}
                </section>
              ) : null}

              {sessionId && agents.agents.length > 0 ? (
                <section className="session-summary-group">
                  <button
                    type="button"
                    className="session-summary-row"
                    onClick={() => {
                      useWorkspaceStore.getState().openAgents(sessionId)
                      setClosed()
                      trigger.current?.focus()
                    }}
                  >
                    <Users
                      size={14}
                      className="session-summary-row-icon"
                      aria-hidden="true"
                    />
                    <span className="session-summary-row-label">
                      <span className="session-summary-row-primary">
                        {agents.agents.length === 1
                          ? t("1 subagent")
                          : t("{0} subagents", agents.agents.length)}
                      </span>
                      <span className="session-summary-row-muted">
                        {" · "}
                        {t("{0} working", runningAgents)} ·{" "}
                        {t("{0} completed", completedAgents)}
                      </span>
                    </span>
                    <ChevronRight
                      size={13}
                      className="session-summary-row-icon"
                      aria-hidden="true"
                    />
                  </button>
                </section>
              ) : null}

              {sourceCount > 0 ? (
                <section className="session-summary-group">
                  <div className="session-summary-group-head">
                    <h3>{t("Sources")}</h3>
                    <span className="session-summary-group-count">
                      {sourceCount}
                    </span>
                  </div>
                  <div className="session-summary-sources">
                    {sources.excerpts.map((excerpt) => (
                      <details key={excerpt.id}>
                        <summary className="session-summary-row">
                          <FileText
                            size={14}
                            className="session-summary-row-icon"
                            aria-hidden="true"
                          />
                          <span className="session-summary-row-label">
                            {excerpt.source.label}
                          </span>
                          <ChevronDown
                            size={12}
                            className="session-summary-row-icon"
                            aria-hidden="true"
                          />
                        </summary>
                        <div className="session-summary-source-body">
                          {excerpt.source.kind !== "message" ? (
                            <p className="session-summary-source-location">
                              {excerpt.source.kind === "file"
                                ? excerpt.source.path
                                : excerpt.source.kind === "browser"
                                  ? excerpt.source.url
                                  : ""}
                            </p>
                          ) : null}
                          <blockquote>{excerpt.text}</blockquote>
                          {excerpt.comment ? (
                            <p className="session-summary-annotation">
                              {excerpt.comment}
                            </p>
                          ) : null}
                          <button
                            type="button"
                            className="session-summary-source-jump"
                            onClick={() => {
                              setClosed()
                              scrollToContextSource(excerpt.source, {
                                behavior: "smooth",
                                block: "center",
                              })
                            }}
                          >
                            <span>{t("Jump to source")}</span>
                            <ArrowUpRight size={12} aria-hidden="true" />
                          </button>
                        </div>
                      </details>
                    ))}
                    {sources.attachments.map((attachment) => (
                      <details key={assetSourceKey(attachment.file)}>
                        <summary className="session-summary-row">
                          <Image
                            size={14}
                            className="session-summary-row-icon"
                            aria-hidden="true"
                          />
                          <span className="session-summary-row-label">
                            {attachment.name}
                          </span>
                          <ChevronDown
                            size={12}
                            className="session-summary-row-icon"
                            aria-hidden="true"
                          />
                        </summary>
                        <div className="session-summary-source-body">
                          {"storyboard" in attachment ? (
                            <VideoAttachmentCard
                              attachment={attachment}
                              apiBase={apiBase}
                            />
                          ) : attachment.mediaType === "application/pdf" ? (
                            <PdfAttachmentCard
                              attachment={attachment}
                              apiBase={apiBase}
                            />
                          ) : (
                            <img
                              src={attachmentUrl(attachment, apiBase)}
                              alt={attachment.name}
                              loading="lazy"
                            />
                          )}
                        </div>
                      </details>
                    ))}
                  </div>
                </section>
              ) : null}
            </div>,
            document.body,
          )
        : null}
    </>
  )
}
