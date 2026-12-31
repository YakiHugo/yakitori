import { MoreHorizontal, Package, Trash2, X } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import type {
  ExtensionScopeParams,
  ExtensionSkillSummary,
  ExtensionSkillsListResponse,
} from "../../protocol/extensions.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { writeClipboardText } from "../lib/clipboard.ts"
import { openFileExternally, openFileTarget } from "../lib/open-resource.ts"
import { getAppRpcClient } from "../lib/rpc-client.ts"
import { Button } from "./ui/button.tsx"

function skillDisplayName(name: string): string {
  return name
    .split(/[-_]+/)
    .filter(Boolean)
    .map((word) => word.slice(0, 1).toUpperCase() + word.slice(1))
    .join(" ")
}

export function SkillsSettings({
  apiBase,
  scope,
  query,
  openAdd,
  onAddHandled,
  onCountChange,
  onConfigureMcp,
}: Readonly<{
  apiBase: string
  scope: ExtensionScopeParams
  query: string
  openAdd: boolean
  onAddHandled(): void
  onCountChange(count: number | undefined): void
  onConfigureMcp(serverName: string): void
}>) {
  const { t } = useTranslation()
  const [data, setData] = useState<ExtensionSkillsListResponse>()
  const [error, setError] = useState<string>()
  const [pending, setPending] = useState<string>()
  const [selected, setSelected] = useState<ExtensionSkillSummary>()
  const [addingDir, setAddingDir] = useState(false)
  const [revision, setRevision] = useState(0)

  const scopeKey = JSON.stringify(scope)
  // biome-ignore lint/correctness/useExhaustiveDependencies: Explicit reload or scope change refetches skills.
  useEffect(() => {
    let active = true
    void getAppRpcClient(apiBase)
      .request("extensions/skills/list", scope)
      .then(
        (result) => {
          if (!active) return
          setData(result)
          setError(undefined)
        },
        (cause) => {
          if (!active) return
          setError(
            cause instanceof Error ? cause.message : t("Could not load skills."),
          )
        },
      )
    return () => {
      active = false
    }
  }, [apiBase, scopeKey, revision])

  useEffect(() => {
    onCountChange(data?.skills.length)
  }, [data?.skills.length, onCountChange])

  useEffect(() => {
    if (!openAdd) return
    setAddingDir(true)
    onAddHandled()
  }, [openAdd, onAddHandled])

  const selectedPath = selected?.path
  const activeSkill = selectedPath
    ? data?.skills.find((skill) => skill.path === selectedPath)
    : undefined

  async function toggleSkill(skill: ExtensionSkillSummary) {
    if (!data || pending) return
    setPending(`toggle:${skill.path}`)
    setError(undefined)
    try {
      const next = await getAppRpcClient(apiBase).request(
        "extensions/skills/toggle",
        {
          ...scope,
          path: skill.path,
          enabled: !skill.enabled,
          expectedUserVersion: data.userConfigVersion,
        },
      )
      setData(next)
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : t("Could not save skill settings."),
      )
    } finally {
      setPending(undefined)
    }
  }

  async function savePaths(paths: readonly string[]) {
    if (!data || pending) return false
    setPending("paths")
    setError(undefined)
    try {
      const next = await getAppRpcClient(apiBase).request(
        "extensions/skills/paths/write",
        {
          ...scope,
          paths,
          expectedUserVersion: data.userConfigVersion,
        },
      )
      setData(next)
      return true
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : t("Could not save skill settings."),
      )
      return false
    } finally {
      setPending(undefined)
    }
  }

  const term = query.trim().toLowerCase()
  const filtered = (data?.skills ?? []).filter(
    (skill) =>
      !term ||
      skill.name.toLowerCase().includes(term) ||
      skillDisplayName(skill.name).toLowerCase().includes(term) ||
      skill.description.toLowerCase().includes(term),
  )
  const busy = pending !== undefined

  return (
    <>
      {error && (
        <div className="mb-3 flex items-center justify-between gap-2">
          <p role="alert">{error}</p>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setRevision((n) => n + 1)}
          >
            {t("Reload settings")}
          </Button>
        </div>
      )}
      {!data && !error && <p role="status">{t("Loading skills…")}</p>}
      {data && data.skills.length === 0 && (
        <p className="ext-empty">{t("No skills found.")}</p>
      )}
      {data && data.skills.length > 0 && filtered.length === 0 && (
        <p className="ext-empty">{t("No matching skills")}</p>
      )}
      {filtered.length > 0 && (
        <ul className="ext-list" aria-label={t("Skills")}>
          {filtered.map((skill) => (
            <li key={skill.path} className="ext-row">
              <button
                type="button"
                className="ext-row-button"
                onClick={() => setSelected(skill)}
              >
                <Package size={17} className="ext-row-icon" aria-hidden />
                <span className="ext-lead">
                  <span className="ext-name">
                    {skillDisplayName(skill.name)}
                  </span>
                  <span className="ext-meta ext-truncate">
                    {skill.description}
                  </span>
                </span>
              </button>
              <div className="ext-row-actions">
                <span className="ext-scope">
                  {skill.scope === "repo" ? t("Project") : t("Personal")}
                </span>
                <input
                  type="checkbox"
                  role="switch"
                  aria-checked={skill.enabled}
                  aria-label={t("Enable {0}", skill.name)}
                  disabled={busy}
                  className="settings-switch"
                  checked={skill.enabled}
                  onChange={() => void toggleSkill(skill)}
                />
              </div>
            </li>
          ))}
        </ul>
      )}
      {data && data.extraPaths.length > 0 && !term && (
        <section>
          <h3 className="mcp-group">{t("Skill directories")}</h3>
          <ul aria-label={t("Skill directories")}>
            {data.extraPaths.map((dir) => (
              <li key={dir} className="ext-row">
                <div className="ext-lead">
                  <code className="ext-meta">{dir}</code>
                </div>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t("Remove")}
                  disabled={busy}
                  onClick={() =>
                    void savePaths(data.extraPaths.filter((p) => p !== dir))
                  }
                >
                  <Trash2 size={15} />
                </Button>
              </li>
            ))}
          </ul>
        </section>
      )}
      {data && data.diagnostics.length > 0 && (
        <details className="ext-diagnostics">
          <summary>
            {t("{0} discovery warnings", data.diagnostics.length)}
          </summary>
          {data.diagnostics.map((item) => (
            <p key={`${item.path}:${item.message}`}>
              <code>{item.path}</code> — {item.message}
            </p>
          ))}
        </details>
      )}
      {activeSkill && (
        <SkillDetailDialog
          apiBase={apiBase}
          scope={scope}
          skill={activeSkill}
          busy={busy}
          onToggle={() => void toggleSkill(activeSkill)}
          onConfigureMcp={(name) => {
            setSelected(undefined)
            onConfigureMcp(name)
          }}
          onClose={() => setSelected(undefined)}
        />
      )}
      {addingDir && data && (
        <AddSkillDirectoryDialog
          saving={busy}
          onClose={() => setAddingDir(false)}
          onSave={async (dir) => {
            const ok = await savePaths([...data.extraPaths, dir])
            if (ok) setAddingDir(false)
          }}
        />
      )}
    </>
  )
}

function SkillDetailDialog({
  apiBase,
  scope,
  skill,
  busy,
  onToggle,
  onConfigureMcp,
  onClose,
}: Readonly<{
  apiBase: string
  scope: ExtensionScopeParams
  skill: ExtensionSkillSummary
  busy: boolean
  onToggle(): void
  onConfigureMcp(serverName: string): void
  onClose(): void
}>) {
  const { t } = useTranslation()
  const dialogRef = useRef<HTMLDialogElement>(null)
  const [content, setContent] = useState<string>()
  const [readError, setReadError] = useState<string>()
  const [menuOpen, setMenuOpen] = useState(false)
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    const dialog = dialogRef.current
    if (dialog && !dialog.open) dialog.showModal()
    return () => dialog?.close()
  }, [])

  const scopeKey = JSON.stringify(scope)
  // biome-ignore lint/correctness/useExhaustiveDependencies: Reload content when skill path or scope changes.
  useEffect(() => {
    let active = true
    setContent(undefined)
    setReadError(undefined)
    void getAppRpcClient(apiBase)
      .request("extensions/skills/read", {
        ...scope,
        path: skill.path,
        limit: 400,
      })
      .then(
        (result) => {
          if (active) setContent(result.content)
        },
        (cause) => {
          if (active)
            setReadError(
              cause instanceof Error
                ? cause.message
                : t("Could not load skill content."),
            )
        },
      )
    return () => {
      active = false
    }
  }, [apiBase, scopeKey, skill.path])

  const missingDeps = skill.mcpDependencies.filter(
    (dep) => dep.status !== "available",
  )

  return (
    <dialog
      ref={dialogRef}
      className="ext-dialog"
      aria-label={skillDisplayName(skill.name)}
      onCancel={(event) => {
        event.preventDefault()
        onClose()
      }}
    >
      <div className="ext-dialog-top">
        <h3>{skillDisplayName(skill.name)}</h3>
        <div className="ext-row-actions">
          <input
            type="checkbox"
            role="switch"
            aria-checked={skill.enabled}
            aria-label={t("Enable {0}", skill.name)}
            disabled={busy}
            className="settings-switch"
            checked={skill.enabled}
            onChange={onToggle}
          />
          <div className="ext-more-wrap">
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={t("More options")}
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen((open) => !open)}
            >
              <MoreHorizontal size={16} />
            </Button>
            {menuOpen && (
              <div className="ext-add-menu">
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false)
                    onClose()
                    void openFileTarget({ path: skill.path })
                  }}
                >
                  {t("Open file")}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false)
                    void openFileExternally({ path: skill.path })
                  }}
                >
                  {t("Open externally")}
                </button>
                {content !== undefined && (
                  <button
                    type="button"
                    onClick={() => {
                      setMenuOpen(false)
                      void writeClipboardText(content).then(() =>
                        setCopied(true),
                      )
                    }}
                  >
                    {copied ? t("Copied") : t("Copy Markdown")}
                  </button>
                )}
              </div>
            )}
          </div>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={t("Close")}
            onClick={onClose}
          >
            <X size={16} />
          </Button>
        </div>
      </div>
      <p className="ext-dialog-subtitle">
        {skill.scope === "repo" ? t("Project") : t("Personal")} ·{" "}
        <code>{skill.path}</code>
        {!skill.allowImplicitInvocation &&
          ` · ${t("Explicit $ invocation only")}`}
      </p>
      {readError ? (
        <p role="alert">{readError}</p>
      ) : content === undefined ? (
        <p role="status" className="ext-meta">
          {t("Loading skill content…")}
        </p>
      ) : (
        <pre>{content}</pre>
      )}
      {missingDeps.map((dep) => (
        <p key={dep.name} className="ext-dialog-note">
          {dep.status === "missing"
            ? t("Requires MCP server {0} (missing).", dep.name)
            : t("Requires MCP server {0} (disabled).", dep.name)}{" "}
          <Button
            variant="link"
            size="sm"
            className="h-auto p-0"
            onClick={() => onConfigureMcp(dep.name)}
          >
            {t("Configure")}
          </Button>
        </p>
      ))}
      <footer>
        <Button variant="outline" size="sm" onClick={onClose}>
          {t("Close")}
        </Button>
      </footer>
    </dialog>
  )
}

function AddSkillDirectoryDialog({
  saving,
  onClose,
  onSave,
}: Readonly<{
  saving: boolean
  onClose(): void
  onSave(path: string): Promise<void>
}>) {
  const { t } = useTranslation()
  const dialogRef = useRef<HTMLDialogElement>(null)
  const [path, setPath] = useState("")
  const [error, setError] = useState<string>()

  useEffect(() => {
    const dialog = dialogRef.current
    if (dialog && !dialog.open) dialog.showModal()
    return () => dialog?.close()
  }, [])

  return (
    <dialog
      ref={dialogRef}
      className="ext-dialog ext-dialog-narrow"
      aria-label={t("Add skill directory")}
      onCancel={(event) => {
        event.preventDefault()
        onClose()
      }}
    >
      <div className="ext-dialog-top">
        <h3>{t("Add skill directory")}</h3>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={t("Close")}
          onClick={onClose}
        >
          <X size={16} />
        </Button>
      </div>
      <form
        className="ext-form"
        onSubmit={(event) => {
          event.preventDefault()
          const trimmed = path.trim()
          if (!trimmed) {
            setError(t("Enter a directory path."))
            return
          }
          setError(undefined)
          void onSave(trimmed)
        }}
      >
        <label>
          {t("Directory path")}
          <input
            type="text"
            value={path}
            placeholder="~/skills"
            onChange={(event) => setPath(event.target.value)}
          />
        </label>
        {error && <p role="alert">{error}</p>}
        <footer>
          <Button variant="outline" size="sm" type="button" onClick={onClose}>
            {t("Cancel")}
          </Button>
          <Button size="sm" type="submit" disabled={saving}>
            {t("Add")}
          </Button>
        </footer>
      </form>
    </dialog>
  )
}
