import {
  ChevronRight,
  Folder,
  FolderOpen,
  RefreshCw,
  Search,
  X,
} from "lucide-react"
import { memo, useEffect, useRef, useState } from "react"
import type {
  WorkspaceFindFilesResponse,
  WorkspaceListResponse,
} from "../../protocol/workspace.ts"
import { translate, useTranslation } from "../i18n/use-translation.ts"
import { getAppRpcClient } from "../lib/rpc-client.ts"
import { useSessionStore } from "../store/renderer-stores.ts"
import { FileGlyph } from "./file-glyph.tsx"
import "./workspace-file-tree.css"

type TreeProps = Readonly<{
  cwd: string
  apiBase: string
  onOpenFile: (path: string) => void
}>

export function WorkspaceFileTree(props: TreeProps) {
  return <FileTree key={`${props.apiBase}:${props.cwd}`} {...props} />
}

function FileTree(props: TreeProps) {
  const { t } = useTranslation()
  const filterInputRef = useRef<HTMLInputElement>(null)
  const [query, setQuery] = useState("")
  const [refresh, setRefresh] = useState(0)
  const activeTurnId = useSessionStore((state) => state.execution.activeTurnId)
  const revision = `${refresh}:${activeTurnId ?? ""}`
  const term = query.trim()
  const [result, setResult] = useState<WorkspaceFindFilesResponse>()
  const [error, setError] = useState<string>()
  const [loading, setLoading] = useState(false)
  useEffect(() => {
    const invalidate = () => setRefresh((value) => value + 1)
    window.addEventListener("focus", invalidate)
    window.addEventListener("yakitori:workspace-file-saved", invalidate)
    return () => {
      window.removeEventListener("focus", invalidate)
      window.removeEventListener("yakitori:workspace-file-saved", invalidate)
    }
  }, [])
  // biome-ignore lint/correctness/useExhaustiveDependencies: revision refreshes the filesystem search.
  useEffect(() => {
    let current = true
    setResult(undefined)
    setError(undefined)
    setLoading(term !== "")
    if (term === "") return
    const timer = window.setTimeout(() => {
      void getAppRpcClient(props.apiBase)
        .request("workspace/findFiles", {
          cwd: props.cwd,
          query: term,
        })
        .then(
          (response) => {
            if (current) {
              setResult(response)
              setLoading(false)
            }
          },
          (cause: unknown) => {
            if (current) {
              setError(
                cause instanceof Error
                  ? cause.message
                  : t("Could not find files."),
              )
              setLoading(false)
            }
          },
        )
    }, 180)
    return () => {
      current = false
      window.clearTimeout(timer)
    }
  }, [props.apiBase, props.cwd, term, revision])
  const rootName = props.cwd.replace(/\/$/, "").split("/").at(-1) || props.cwd
  return (
    <section className="workspace-file-tree" aria-label={t("Project files")}>
      <div className="file-tree-toolbar">
        <label
          className="file-tree-filter"
          title={t("Ignored files are excluded.")}
        >
          <Search size={13} aria-hidden="true" />
          <input
            ref={filterInputRef}
            aria-label={t("Find files")}
            placeholder={t("Find files…")}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") setQuery("")
            }}
          />
          {query !== "" ? (
            <button
              type="button"
              aria-label={t("Clear file filter")}
              onClick={() => setQuery("")}
            >
              <X size={13} />
            </button>
          ) : null}
        </label>
        <button
          type="button"
          className="file-tree-refresh"
          aria-label={t("Refresh files")}
          onClick={() => setRefresh((value) => value + 1)}
        >
          <RefreshCw size={13} />
        </button>
      </div>
      <div className="file-tree-scroll">
        <ul className="file-tree-root" hidden={term !== ""}>
          <Directory
            {...props}
            path="."
            name={rootName}
            revision={revision}
            onFocusSearch={() => filterInputRef.current?.focus()}
          />
        </ul>
        {term !== "" ? (
          <>
            {loading ? (
              <p className="file-tree-hint" role="status">
                {t("Finding files…")}
              </p>
            ) : null}
            {error ? (
              <p className="file-tree-hint" role="alert">
                {error}
              </p>
            ) : null}
            <ul className="file-tree-results" aria-label={t("Matching files")}>
              {result?.paths.map((path) => (
                <li key={path}>
                  <button
                    type="button"
                    className="file-tree-row"
                    title={path}
                    onClick={() => props.onOpenFile(path)}
                  >
                    <FileGlyph path={path} />
                    <span className="file-tree-match">
                      <span>{path.split("/").at(-1)}</span>
                      <small>{path}</small>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
            {result && (result.paths.length === 0 || result.truncated) ? (
              <p className="file-tree-hint">
                {result.paths.length === 0
                  ? t("No files found.")
                  : t("More files may match. Narrow the filter.")}
              </p>
            ) : null}
          </>
        ) : null}
      </div>
    </section>
  )
}

const Directory = memo(function Directory({
  path,
  name,
  revision,
  onFocusSearch,
  ...props
}: TreeProps &
  Readonly<{
    path: string
    name: string
    revision: string
    onFocusSearch(): void
  }>) {
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(path === ".")
  const [listing, setListing] = useState<WorkspaceListResponse>()
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string>()
  // biome-ignore lint/correctness/useExhaustiveDependencies: revision invalidates each expanded directory.
  useEffect(() => {
    if (!expanded) return
    let current = true
    setLoading(true)
    setError(undefined)
    void getAppRpcClient(props.apiBase)
      .request("workspace/list", { cwd: props.cwd, path })
      .then(
        (response) => {
          if (current) {
            setListing(response)
            setLoading(false)
          }
        },
        (cause: unknown) => {
          if (current) {
            setError(
              cause instanceof Error
                ? cause.message
                : translate("Could not list files."),
            )
            setLoading(false)
          }
        },
      )
    return () => {
      current = false
    }
  }, [props.apiBase, props.cwd, path, expanded, revision])
  const Icon = expanded ? FolderOpen : Folder
  return (
    <li>
      <button
        type="button"
        className="file-tree-row file-tree-directory"
        aria-expanded={expanded}
        title={path === "." ? props.cwd : path}
        onClick={() => setExpanded((value) => !value)}
      >
        <ChevronRight
          size={12}
          className="file-tree-chevron"
          aria-hidden="true"
        />
        <Icon size={15} className="file-tree-folder" aria-hidden="true" />
        <span>{name}</span>
      </button>
      {expanded ? (
        <ul className="file-tree-children">
          {listing?.entries.map((entry) =>
            entry.kind === "directory" ? (
              <Directory
                key={entry.path}
                {...props}
                path={entry.path}
                name={entry.name}
                revision={revision}
                onFocusSearch={onFocusSearch}
              />
            ) : (
              <li key={entry.path}>
                <button
                  type="button"
                  className="file-tree-row file-tree-file"
                  disabled={entry.kind === "other"}
                  title={entry.path}
                  onClick={() => props.onOpenFile(entry.path)}
                >
                  <FileGlyph
                    path={entry.path}
                    symlink={entry.kind === "symlink"}
                  />
                  <span>{entry.name}</span>
                </button>
              </li>
            ),
          )}
          {loading ? (
            <li className="file-tree-hint" role="status">
              {t("Loading files…")}
            </li>
          ) : null}
          {error ? (
            <li className="file-tree-hint" role="alert">
              {error}
            </li>
          ) : null}
          {!loading && listing?.entries.length === 0 ? (
            <li className="file-tree-hint">{t("This directory is empty.")}</li>
          ) : null}
          {listing?.truncated ? (
            <li className="file-tree-hint">
              <button
                type="button"
                className="inline-flex items-center gap-1 text-left underline-offset-2 hover:text-foreground hover:underline"
                onClick={onFocusSearch}
              >
                <Search size={11} aria-hidden="true" />
                {t("Partial listing · Find files")}
              </button>
            </li>
          ) : null}
        </ul>
      ) : null}
    </li>
  )
})
