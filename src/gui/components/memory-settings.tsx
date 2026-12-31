import {
  ArrowLeftRight,
  Folder,
  Pin,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  X,
} from "lucide-react"
import { type FormEvent, useEffect, useMemo, useRef, useState } from "react"
import {
  MEMORY_ENTRY_MAX_BYTES,
  type MemoryEntry,
  type MemoryForgetReason,
  type MemoryKind,
  type MemoryOrigin,
  type MemoryScope,
  memoryKinds,
} from "../../protocol/memory.ts"
import type {
  MemoryListParams,
  MemoryListResponse,
} from "../../protocol/rpc-memory.ts"
import type { Message, Translate } from "../i18n/messages.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { getAppRpcClient } from "../lib/rpc-client.ts"
import { useSessionStore } from "../store/renderer-stores.ts"
import { MemoryTransferDialog } from "./memory-transfer-dialog.tsx"
import { Button } from "./ui/button.tsx"
import { Select } from "./ui/select.tsx"
import "./memory-settings.css"

type MemoryTab = "global" | "project" | "observations" | "archived" | "forgotten"

type EditorState = Readonly<{
  mode: "create" | "edit"
  entryId?: string
  expectedRevision?: number
  scope: MemoryScope
  kind: MemoryKind
  title: string
  body: string
  pinned: boolean
}>

const utf8Encoder = new TextEncoder()

function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).length
}

function formatKb(bytes: number): string {
  return (bytes / 1024).toFixed(1)
}

function usageRatio(bytes: number, maxBytes: number): number {
  if (maxBytes <= 0) return 0
  return Math.min(100, Math.round((bytes / maxBytes) * 100))
}

function formatRelativeAge(timestampMs: number, t: Translate): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - timestampMs) / 1000))
  if (diffSec < 60) return t("Just now")
  if (diffSec < 3600) return t("{0}m ago", Math.floor(diffSec / 60))
  if (diffSec < 86400) return t("{0}h ago", Math.floor(diffSec / 3600))
  return t("{0}d ago", Math.floor(diffSec / 86400))
}

const kindLabels: Record<MemoryKind, Message> = {
  profile: "Profile",
  preference: "Preference",
  feedback: "Feedback",
  project: "Project",
  reference: "Reference",
  procedure: "Procedure",
}

const originLabels: Record<MemoryOrigin, Message> = {
  user: "User",
  imported: "Imported",
  extracted: "Extracted",
  consolidated: "Consolidated",
}

const forgetReasonLabels: Record<MemoryForgetReason, Message> = {
  user_forget: "Forgotten by user",
  superseded: "Superseded",
  source_deleted: "Source deleted",
  privacy: "Privacy",
}

export function MemorySettings() {
  const apiBase = useSessionStore((state) => state.apiBase)
  const cwd = useSessionStore(
    (state) => state.selectedSession?.workingDirectory,
  )
  const projectId = useSessionStore(
    (state) => state.selectedSession?.projectId,
  )

  return (
    <MemorySettingsView
      key={`${apiBase}:${cwd ?? ""}:${projectId ?? ""}`}
      apiBase={apiBase}
      cwd={cwd}
      projectId={projectId}
    />
  )
}

function MemorySettingsView({
  apiBase,
  cwd,
  projectId,
}: Readonly<{
  apiBase: string
  cwd: string | undefined
  projectId: string | undefined
}>) {
  const { t } = useTranslation()
  const [tab, setTab] = useState<MemoryTab>("global")
  const [query, setQuery] = useState("")
  const [debouncedQuery, setDebouncedQuery] = useState("")
  const [data, setData] = useState<MemoryListResponse>()
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string>()
  const [notice, setNotice] = useState<string>()
  const [syncing, setSyncing] = useState(false)
  const [toggling, setToggling] = useState(false)
  const [busyId, setBusyId] = useState<string>()
  const [confirmForgetId, setConfirmForgetId] = useState<string>()
  const [editor, setEditor] = useState<EditorState>()
  const [formError, setFormError] = useState<string>()
  const [saving, setSaving] = useState(false)
  const [refreshToken, setRefreshToken] = useState(0)
  const [transferring, setTransferring] = useState(false)
  const requestSeq = useRef(0)

  const workspaceParams = useMemo(
    () => ({
      ...(cwd === undefined ? {} : { cwd }),
      ...(projectId === undefined ? {} : { projectId }),
    }),
    [cwd, projectId],
  )

  useEffect(() => {
    if (query === debouncedQuery) return
    const timer = window.setTimeout(() => {
      setDebouncedQuery(query)
    }, 200)
    return () => window.clearTimeout(timer)
  }, [query, debouncedQuery])

  useEffect(() => {
    const client = getAppRpcClient(apiBase)
    const unsubscribe = client.subscribeToConfigChanges?.(() => {
      setRefreshToken((value) => value + 1)
    })
    return () => unsubscribe?.()
  }, [apiBase])

  // biome-ignore lint/correctness/useExhaustiveDependencies: refreshToken explicitly triggers a reload.
  useEffect(() => {
    let active = true
    const currentSeq = ++requestSeq.current
    setLoading(true)
    const trimmed = debouncedQuery.trim()
    const params: MemoryListParams =
      tab === "global"
        ? {
            scope: "global",
            status: "active",
            ...workspaceParams,
            ...(trimmed ? { query: trimmed } : {}),
          }
        : tab === "project"
          ? {
              scope: "project",
              status: "active",
              ...workspaceParams,
              ...(trimmed ? { query: trimmed } : {}),
            }
          : tab === "observations"
            ? {
                scope: "all",
                status: "observation",
                ...workspaceParams,
                ...(trimmed ? { query: trimmed } : {}),
              }
            : tab === "archived"
              ? {
                  scope: "all",
                  status: "archived",
                  ...workspaceParams,
                  ...(trimmed ? { query: trimmed } : {}),
                }
              : {
                  scope: "all",
                  includeTombstones: true,
                  ...workspaceParams,
                  ...(trimmed ? { query: trimmed } : {}),
                }

    void getAppRpcClient(apiBase)
      .request("memory/list", params)
      .then(
        (response) => {
          if (!active || requestSeq.current !== currentSeq) return
          setData(response)
          setError(undefined)
          setLoading(false)
        },
        (cause: unknown) => {
          if (!active || requestSeq.current !== currentSeq) return
          setError(
            cause instanceof Error
              ? cause.message
              : t("Could not load memories."),
          )
          setLoading(false)
        },
      )

    return () => {
      active = false
    }
  }, [apiBase, workspaceParams, tab, debouncedQuery, refreshToken, t])

  const projectAvailable =
    data !== undefined
      ? !data.directory.ephemeralWorkspace &&
        Boolean(data.directory.projectKey ?? cwd)
      : Boolean(cwd)

  const projectDisabledReason = data?.directory.ephemeralWorkspace
    ? t("Project memory is unavailable in ephemeral workspaces.")
    : t("Open a workspace folder to view project memory.")

  useEffect(() => {
    if (tab === "project" && data && !projectAvailable) setTab("global")
  }, [tab, data, projectAvailable])

  async function handleToggleEnabled(nextEnabled: boolean) {
    if (toggling) return
    setToggling(true)
    setError(undefined)
    setNotice(undefined)
    try {
      const client = getAppRpcClient(apiBase)
      const snapshot = await client.request(
        "config/read",
        cwd === undefined ? {} : { cwd },
      )
      const userLayer = snapshot.layers.find((layer) => layer.source === "user")
      if (!userLayer)
        throw new Error(t("User configuration file is unavailable."))
      await client.request("config/write", {
        keyPath: ["memory", "enabled"],
        value: nextEnabled,
        expectedVersion: userLayer.version,
        ...(cwd === undefined ? {} : { cwd }),
      })
      setData((prev) => (prev ? { ...prev, enabled: nextEnabled } : prev))
      setRefreshToken((value) => value + 1)
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : t("Could not update memory setting."),
      )
    } finally {
      setToggling(false)
    }
  }

  async function handleSync() {
    if (syncing) return
    setSyncing(true)
    setError(undefined)
    setNotice(undefined)
    try {
      const result = await getAppRpcClient(apiBase).request(
        "memory/sync",
        workspaceParams,
      )
      setData((prev) => (prev ? { ...prev, stats: result.stats } : prev))
      if (result.synced > 0 && result.userModifiedDetected > 0) {
        setNotice(
          t(
            "Synced {0} files ({1} hand-edited).",
            result.synced,
            result.userModifiedDetected,
          ),
        )
      } else if (result.synced > 0) {
        setNotice(t("Synced {0} files.", result.synced))
      } else {
        setNotice(t("Disk is up to date."))
      }
      setRefreshToken((value) => value + 1)
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : t("Could not sync memory files."),
      )
    } finally {
      setSyncing(false)
    }
  }

  function openCreateForm() {
    const defaultScope: MemoryScope =
      tab === "project" && projectAvailable ? "project" : "global"
    setFormError(undefined)
    setConfirmForgetId(undefined)
    setEditor({
      mode: "create",
      scope: defaultScope,
      kind: defaultScope === "project" ? "project" : "preference",
      title: "",
      body: "",
      pinned: false,
    })
  }

  function openEditForm(entry: MemoryEntry) {
    setFormError(undefined)
    setConfirmForgetId(undefined)
    setEditor({
      mode: "edit",
      entryId: entry.id,
      expectedRevision: entry.revision,
      scope: entry.scope,
      kind: entry.kind,
      title: entry.title,
      body: entry.body,
      pinned: entry.pinned,
    })
  }

  async function handleSubmitEditor(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!editor || saving) return
    const title = editor.title.trim()
    const body = editor.body.trim()
    const bodyBytes = utf8ByteLength(editor.body)
    if (!title) {
      setFormError(t("Enter a title."))
      return
    }
    if (!body) {
      setFormError(t("Enter memory content."))
      return
    }
    if (bodyBytes > MEMORY_ENTRY_MAX_BYTES) {
      setFormError(
        t("Body exceeds the {0} B limit.", MEMORY_ENTRY_MAX_BYTES.toLocaleString()),
      )
      return
    }

    setSaving(true)
    setFormError(undefined)
    setError(undefined)
    setNotice(undefined)
    try {
      const client = getAppRpcClient(apiBase)
      if (editor.mode === "create") {
        const result = await client.request("memory/create", {
          scope: editor.scope,
          kind: editor.kind,
          title,
          body: editor.body,
          pinned: editor.pinned,
          ...workspaceParams,
        })
        setEditor(undefined)
        const targetTab: MemoryTab =
          result.entry.scope === "project" && projectAvailable
            ? "project"
            : "global"
        if (tab === targetTab) {
          setData((prev) =>
            prev
              ? {
                  ...prev,
                  entries: [
                    result.entry,
                    ...prev.entries.filter((item) => item.id !== result.entry.id),
                  ],
                  stats: result.stats,
                }
              : prev,
          )
        } else {
          setTab(targetTab)
        }
      } else if (editor.entryId) {
        const result = await client.request("memory/update", {
          id: editor.entryId,
          ...(editor.expectedRevision === undefined
            ? {}
            : { expectedRevision: editor.expectedRevision }),
          kind: editor.kind,
          title,
          body: editor.body,
          pinned: editor.pinned,
          ...workspaceParams,
        })
        setEditor(undefined)
        setData((prev) =>
          prev
            ? {
                ...prev,
                entries: prev.entries.map((item) =>
                  item.id === result.entry.id ? result.entry : item,
                ),
                stats: result.stats,
              }
            : prev,
        )
      }
    } catch (cause) {
      setFormError(
        cause instanceof Error ? cause.message : t("Could not save memory."),
      )
    } finally {
      setSaving(false)
    }
  }

  async function handleTogglePin(entry: MemoryEntry) {
    if (busyId) return
    setBusyId(entry.id)
    setError(undefined)
    try {
      const result = await getAppRpcClient(apiBase).request("memory/update", {
        id: entry.id,
        expectedRevision: entry.revision,
        pinned: !entry.pinned,
        ...workspaceParams,
      })
      setData((prev) =>
        prev
          ? {
              ...prev,
              entries: prev.entries.map((item) =>
                item.id === result.entry.id ? result.entry : item,
              ),
              stats: result.stats,
            }
          : prev,
      )
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : t("Could not update memory."),
      )
    } finally {
      setBusyId(undefined)
    }
  }

  async function handlePromoteObservation(entry: MemoryEntry) {
    if (busyId) return
    setBusyId(entry.id)
    setError(undefined)
    try {
      const result = await getAppRpcClient(apiBase).request("memory/update", {
        id: entry.id,
        expectedRevision: entry.revision,
        status: "active",
        ...workspaceParams,
      })
      setData((prev) =>
        prev
          ? {
              ...prev,
              entries: prev.entries.filter((item) => item.id !== entry.id),
              stats: result.stats,
            }
          : prev,
      )
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : t("Could not update memory."),
      )
    } finally {
      setBusyId(undefined)
    }
  }

  async function handleArchiveOrRestore(entry: MemoryEntry) {
    if (busyId) return
    setBusyId(entry.id)
    setError(undefined)
    setConfirmForgetId(undefined)
    try {
      const method =
        entry.status === "archived" ? "memory/restore" : "memory/archive"
      const result = await getAppRpcClient(apiBase).request(method, {
        id: entry.id,
        expectedRevision: entry.revision,
        ...workspaceParams,
      })
      setData((prev) =>
        prev
          ? {
              ...prev,
              entries: prev.entries.filter((item) => item.id !== entry.id),
              stats: result.stats,
            }
          : prev,
      )
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : t("Could not update memory."),
      )
    } finally {
      setBusyId(undefined)
    }
  }

  async function handleForget(entry: MemoryEntry) {
    if (busyId) return
    setBusyId(entry.id)
    setError(undefined)
    try {
      const result = await getAppRpcClient(apiBase).request("memory/forget", {
        id: entry.id,
        expectedRevision: entry.revision,
        reason: "user_forget",
        ...workspaceParams,
      })
      setConfirmForgetId(undefined)
      if (editor?.entryId === entry.id) setEditor(undefined)
      setData((prev) =>
        prev
          ? {
              ...prev,
              entries: prev.entries.filter((item) => item.id !== result.entryId),
              stats: result.stats,
            }
          : prev,
      )
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : t("Could not update memory."),
      )
    } finally {
      setBusyId(undefined)
    }
  }

  const stats = data?.stats
  const directory = data?.directory
  const globalRatio = stats
    ? usageRatio(stats.globalBytes, stats.globalMaxBytes)
    : 0
  const projectRatio = stats
    ? usageRatio(stats.projectBytes, stats.projectMaxBytes)
    : 0
  const bodyBytes = editor ? utf8ByteLength(editor.body) : 0
  const bodyOverCap = bodyBytes > MEMORY_ENTRY_MAX_BYTES

  const entries = data?.entries ?? []
  const tombstones = data?.tombstones ?? []

  return (
    <>
      <div className="memory-header">
        <div>
          <h2 className="settings-title">{t("Memory")}</h2>
          <p className="memory-sub">
            {t(
              "Historical references loaded at session start. Put strict project rules in AGENTS.md.",
            )}
          </p>
        </div>
        <div className="memory-header-actions">
          <Button type="button" variant="outline" size="sm" disabled={!data || saving || syncing}
            onClick={() => setTransferring(true)}>
            <ArrowLeftRight size={14} aria-hidden="true" />
            {t("Import / export")}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={syncing}
            onClick={() => void handleSync()}
          >
            <RefreshCw
              size={14}
              aria-hidden="true"
              className={syncing ? "memory-spin" : undefined}
            />
            {syncing ? t("Syncing…") : t("Sync disk")}
          </Button>
          <Button type="button" size="sm" onClick={openCreateForm}>
            <Plus size={14} aria-hidden="true" />
            {t("New memory")}
          </Button>
        </div>
      </div>

      {transferring && directory ? (
        <MemoryTransferDialog apiBase={apiBase} workspace={workspaceParams} directory={directory}
          onClose={() => setTransferring(false)}
          onChange={(scope) => {
            setTab(scope)
            setQuery("")
            setNotice(undefined)
            setRefreshToken(value => value + 1)
          }} />
      ) : null}
      {data && stats && directory ? (
        <div className="memory-status-card">
          <div className="memory-status-top">
            <div className="memory-status-toggle">
              <input
                type="checkbox"
                role="switch"
                className="settings-switch"
                aria-label={t("Enable memory")}
                aria-checked={data.enabled}
                checked={data.enabled}
                disabled={toggling}
                onChange={(event) =>
                  void handleToggleEnabled(event.target.checked)
                }
              />
              <span
                className="memory-status-badge"
                data-enabled={data.enabled ? "true" : "false"}
              >
                {data.enabled ? t("Enabled") : t("Disabled")}
              </span>
            </div>
            <span className="memory-status-active">
              {t("{0} active", stats.activeCount)}
            </span>
          </div>

          <div className="memory-status-metrics">
            <div className="memory-metric">
              <div className="memory-metric-head">
                <span className="memory-metric-label">{t("Global index")}</span>
                <span className="memory-metric-value">
                  {t(
                    "{0} / {1} KB",
                    formatKb(stats.globalBytes),
                    formatKb(stats.globalMaxBytes),
                  )}
                </span>
              </div>
              <div className="memory-bar" aria-hidden="true">
                <div
                  className="memory-bar-fill"
                  data-high={globalRatio >= 90 ? "true" : undefined}
                  style={{ width: `${globalRatio}%` }}
                />
              </div>
            </div>

            <div className="memory-metric">
              <div className="memory-metric-head">
                <span className="memory-metric-label">{t("Project index")}</span>
                {projectAvailable ? (
                  <span className="memory-metric-value">
                    {t(
                      "{0} / {1} KB",
                      formatKb(stats.projectBytes),
                      formatKb(stats.projectMaxBytes),
                    )}
                  </span>
                ) : (
                  <span className="memory-metric-note">
                    {directory.ephemeralWorkspace
                      ? t("Ephemeral workspace")
                      : t("No workspace open")}
                  </span>
                )}
              </div>
              <div className="memory-bar" aria-hidden="true">
                <div
                  className="memory-bar-fill"
                  data-high={
                    projectAvailable && projectRatio >= 90 ? "true" : undefined
                  }
                  style={{ width: `${projectAvailable ? projectRatio : 0}%` }}
                />
              </div>
            </div>
          </div>

          <div className="memory-status-root" title={directory.memoryRoot}>
            <Folder size={13} aria-hidden="true" />
            <span className="sr-only">{t("Memory directory")}</span>
            <code>{directory.memoryRoot}</code>
          </div>
        </div>
      ) : null}

      {notice ? (
        <div role="status" className="memory-banner memory-banner-info">
          <span>{notice}</span>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={t("Dismiss")}
            onClick={() => setNotice(undefined)}
          >
            <X size={14} aria-hidden="true" />
          </Button>
        </div>
      ) : null}

      {error ? (
        <div role="alert" className="memory-banner memory-banner-error">
          <span>{error}</span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => setRefreshToken((value) => value + 1)}
          >
            {t("Retry")}
          </Button>
        </div>
      ) : null}

      <div className="memory-toolbar">
        <div
          className="memory-tabs"
          role="tablist"
          aria-label={t("Memory sections")}
        >
          <button
            type="button"
            role="tab"
            aria-selected={tab === "global"}
            onClick={() => {
              setTab("global")
              setConfirmForgetId(undefined)
            }}
          >
            {t("Global")}
            {stats ? <span aria-hidden="true">{stats.globalCount}</span> : null}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "project"}
            disabled={!projectAvailable}
            title={!projectAvailable ? projectDisabledReason : undefined}
            onClick={() => {
              setTab("project")
              setConfirmForgetId(undefined)
            }}
          >
            {t("Current project")}
            {stats && projectAvailable ? (
              <span aria-hidden="true">{stats.projectCount}</span>
            ) : null}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "observations"}
            onClick={() => {
              setTab("observations")
              setConfirmForgetId(undefined)
            }}
          >
            {t("Observations")}
            {stats ? (
              <span aria-hidden="true">{stats.observationCount}</span>
            ) : null}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "archived"}
            onClick={() => {
              setTab("archived")
              setConfirmForgetId(undefined)
            }}
          >
            {t("Archived")}
            {stats ? (
              <span aria-hidden="true">{stats.archivedCount}</span>
            ) : null}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "forgotten"}
            onClick={() => {
              setTab("forgotten")
              setConfirmForgetId(undefined)
            }}
          >
            {t("Forgotten")}
            {stats ? (
              <span aria-hidden="true">{stats.forgottenCount}</span>
            ) : null}
          </button>
        </div>

        <label className="memory-search">
          <Search size={15} aria-hidden="true" />
          <input
            type="search"
            value={query}
            placeholder={t("Search memories")}
            aria-label={t("Search memories")}
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
      </div>

      {editor ? (
        <form
          className="memory-form-card"
          onSubmit={(event) => void handleSubmitEditor(event)}
        >
          <div className="memory-form-head">
            <h3>
              {editor.mode === "create" ? t("New memory") : t("Edit memory")}
            </h3>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={t("Cancel")}
              onClick={() => {
                setEditor(undefined)
                setFormError(undefined)
              }}
            >
              <X size={15} aria-hidden="true" />
            </Button>
          </div>

          {formError ? (
            <div role="alert" className="memory-banner memory-banner-error">
              <span>{formError}</span>
            </div>
          ) : null}

          <div className="memory-form-grid">
            <div className="memory-field">
              <label htmlFor="memory-form-scope">{t("Scope")}</label>
              <Select
                id="memory-form-scope"
                aria-label={t("Scope")}
                value={editor.scope}
                disabled={editor.mode === "edit"}
                options={[
                  { value: "global", label: t("Global") },
                  {
                    value: "project",
                    label: t("Current project"),
                    disabled: !projectAvailable,
                  },
                ]}
                onValueChange={(scope) =>
                  setEditor((prev) => (prev ? { ...prev, scope } : prev))
                }
              />
            </div>

            <div className="memory-field">
              <label htmlFor="memory-form-kind">{t("Kind")}</label>
              <Select
                id="memory-form-kind"
                aria-label={t("Kind")}
                value={editor.kind}
                options={memoryKinds.map((kind) => ({
                  value: kind,
                  label: t(kindLabels[kind]),
                }))}
                onValueChange={(kind) =>
                  setEditor((prev) => (prev ? { ...prev, kind } : prev))
                }
              />
            </div>
          </div>

          <div className="memory-field">
            <label htmlFor="memory-form-title">{t("Title")}</label>
            <input
              id="memory-form-title"
              type="text"
              className="memory-input"
              placeholder={t("Short title for this memory")}
              value={editor.title}
              onChange={(event) => {
                const title = event.target.value
                setEditor((prev) => (prev ? { ...prev, title } : prev))
              }}
            />
          </div>

          <div className="memory-field">
            <div className="memory-field-head">
              <label htmlFor="memory-form-body">{t("Body")}</label>
              <span
                className="memory-byte-counter"
                data-over={bodyOverCap ? "true" : undefined}
              >
                {t(
                  "{0} / {1} B",
                  bodyBytes.toLocaleString(),
                  MEMORY_ENTRY_MAX_BYTES.toLocaleString(),
                )}
              </span>
            </div>
            <textarea
              id="memory-form-body"
              className="memory-textarea"
              placeholder={t("Write a concise note for future sessions…")}
              value={editor.body}
              onChange={(event) => {
                const body = event.target.value
                setEditor((prev) => (prev ? { ...prev, body } : prev))
              }}
            />
          </div>

          <div className="memory-form-footer">
            <label className="memory-check">
              <input
                type="checkbox"
                checked={editor.pinned}
                onChange={(event) => {
                  const pinned = event.target.checked
                  setEditor((prev) => (prev ? { ...prev, pinned } : prev))
                }}
              />
              <span>{t("Pin to always keep in index")}</span>
            </label>

            <div className="memory-form-actions">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={saving}
                onClick={() => {
                  setEditor(undefined)
                  setFormError(undefined)
                }}
              >
                {t("Cancel")}
              </Button>
              <Button
                type="submit"
                size="sm"
                disabled={saving || bodyOverCap}
              >
                {saving ? t("Saving…") : t("Save")}
              </Button>
            </div>
          </div>
        </form>
      ) : null}

      {loading && !data ? (
        <p role="status" className="memory-empty">
          {t("Loading memories…")}
        </p>
      ) : tab === "forgotten" ? (
        <>
          <p className="memory-tombstone-note">
            {t(
              "Forgotten entries leave tombstones so they are not automatically re-imported or re-extracted.",
            )}
          </p>
          {tombstones.length === 0 ? (
            <div className="memory-empty">{t("No forgotten memories.")}</div>
          ) : (
            <div className="memory-list">
              {tombstones.map((tombstone) => (
                <article key={tombstone.id} className="memory-tombstone">
                  <div className="memory-tombstone-main">
                    <div className="memory-tombstone-id">
                      <code>{tombstone.entryId}</code>
                      <span className="memory-badge">
                        {t(forgetReasonLabels[tombstone.reason])}
                      </span>
                    </div>
                    <div className="memory-tombstone-meta">
                      {tombstone.externalIdentity ? (
                        <span>{tombstone.externalIdentity}</span>
                      ) : null}
                      <span title={tombstone.contentFingerprint}>
                        {tombstone.contentFingerprint.slice(0, 12)}
                      </span>
                    </div>
                  </div>
                  <span className="memory-origin">
                    {formatRelativeAge(tombstone.createdAtMs, t)}
                  </span>
                </article>
              ))}
            </div>
          )}
        </>
      ) : entries.length === 0 ? (
        <div className="memory-empty">
          {debouncedQuery.trim()
            ? t("No matching memories.")
            : t("No memories yet.")}
        </div>
      ) : (
        <div className="memory-list">
          {entries.map((entry) => {
            const busy = busyId === entry.id
            const confirmingForget = confirmForgetId === entry.id
            const showScopeBadge = tab === "observations" || tab === "archived"
            return (
              <article key={entry.id} className="memory-card">
                <div className="memory-card-top">
                  <div className="memory-card-title-row">
                    <h3 className="memory-card-title">{entry.title}</h3>
                    <span className="memory-badge">
                      {t(kindLabels[entry.kind])}
                    </span>
                    {showScopeBadge ? (
                      <span className="memory-badge">
                        {entry.scope === "global"
                          ? t("Global")
                          : t("Project")}
                      </span>
                    ) : null}
                    {entry.pinned ? (
                      <span className="memory-badge memory-badge-pinned">
                        <Pin size={11} aria-hidden="true" />
                        {t("Pinned")}
                      </span>
                    ) : null}
                    {entry.userModified ? (
                      <span className="memory-badge memory-badge-edited">
                        {t("Hand-edited")}
                      </span>
                    ) : null}
                  </div>
                  <span className="memory-origin">
                    {t(originLabels[entry.origin])}
                  </span>
                </div>

                <p className="memory-card-body">
                  {entry.body || entry.summary}
                </p>

                <div className="memory-card-footer">
                  <div className="memory-card-meta">
                    <span>{formatRelativeAge(entry.updatedAtMs, t)}</span>
                    <span>
                      {entry.readCount === 0
                        ? t("Never read")
                        : entry.readCount === 1
                          ? t("{0} read", 1)
                          : t("{0} reads", entry.readCount)}
                    </span>
                    <code className="memory-path" title={entry.relativePath}>
                      {entry.relativePath}
                    </code>
                  </div>

                  <div className="memory-card-actions">
                    {confirmingForget ? (
                      <>
                        <Button
                          type="button"
                          variant="destructive"
                          size="sm"
                          disabled={busy}
                          onClick={() => void handleForget(entry)}
                        >
                          {t("Confirm forget")}
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          disabled={busy}
                          onClick={() => setConfirmForgetId(undefined)}
                        >
                          {t("Cancel")}
                        </Button>
                      </>
                    ) : (
                      <>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          disabled={busy}
                          onClick={() => openEditForm(entry)}
                        >
                          {t("Edit")}
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          disabled={busy}
                          onClick={() => void handleTogglePin(entry)}
                        >
                          {entry.pinned ? t("Unpin") : t("Pin")}
                        </Button>
                        {entry.status === "observation" ? (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            disabled={busy}
                            onClick={() =>
                              void handlePromoteObservation(entry)
                            }
                          >
                            {t("Promote")}
                          </Button>
                        ) : null}
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          disabled={busy}
                          onClick={() => void handleArchiveOrRestore(entry)}
                        >
                          {entry.status === "archived"
                            ? t("Restore")
                            : t("Archive")}
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          disabled={busy}
                          onClick={() => setConfirmForgetId(entry.id)}
                        >
                          <Trash2 size={13} aria-hidden="true" />
                          {t("Forget")}
                        </Button>
                      </>
                    )}
                  </div>
                </div>
              </article>
            )
          })}
        </div>
      )}
    </>
  )
}
