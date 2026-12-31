import { FileCode2, Save, WrapText } from "lucide-react"
import {
  lazy,
  Suspense,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from "react"
import type { ConfigFileSnapshot } from "../../protocol/configuration.ts"
import type { WorkspaceReadForEditResponse } from "../../protocol/workspace.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { ApiRequestError, getAppRpcClient } from "../lib/rpc-client.ts"
import { CopyIconButton } from "./response-actions.tsx"
import "./workspace-files.css"

const CodeEditor = lazy(() =>
  import("./code-editor.tsx").then((module) => ({
    default: module.CodeEditor,
  })),
)

export function FileEditor({
  enabled,
  cwd,
  path,
  apiBase,
  onClose,
  onDirtyChange,
}: Readonly<{
  enabled: boolean
  cwd: string
  path: string
  apiBase: string
  onClose(): void
  onDirtyChange?(dirty: boolean): void
}>) {
  const client = getAppRpcClient(apiBase)
  return (
    <DocumentEditor<WorkspaceReadForEditResponse>
      key={JSON.stringify([apiBase, cwd, path])}
      enabled={enabled}
      path={path}
      onClose={onClose}
      onDirtyChange={onDirtyChange}
      read={() => client.request("workspace/readForEdit", { cwd, path })}
      write={async (file, content) => ({
        ...(await client.request("workspace/write", {
          cwd,
          path: file.path,
          content,
          expectedSha256: file.sha256,
        })),
        content,
      })}
    />
  )
}

export function ConfigFileEditor({
  apiBase,
  cwd,
  projectId,
  onDirtyChange,
}: Readonly<{
  apiBase: string
  cwd?: string | undefined
  projectId?: string | undefined
  onDirtyChange(dirty: boolean): void
}>) {
  const client = getAppRpcClient(apiBase)
  const { t } = useTranslation()
  return (
    <DocumentEditor<ConfigFileSnapshot>
      key={JSON.stringify([apiBase, cwd, projectId])}
      config={{
        apiBase,
        label: t(cwd ? "Project configuration" : "User configuration"),
      }}
      path="config.toml"
      onDirtyChange={onDirtyChange}
      read={async () => {
        const file = await client.request("config/readFile", cwd ? { cwd } : {})
        return cwd && (!projectId || !file.userVersion)
          ? { ...file, readOnly: true }
          : file
      }}
      write={async (file, content) => {
        const result = await client.request("config/writeFile", {
          content,
          expectedVersion: file.version,
          ...(cwd && projectId && file.userVersion
            ? { cwd, projectId, expectedUserVersion: file.userVersion }
            : {}),
        })
        window.dispatchEvent(new Event("yakitori:config-file-saved"))
        return { ...file, content, version: result.version }
      }}
    />
  )
}

function DocumentEditor<
  T extends { path: string; content: string; readOnly?: boolean },
>({
  enabled = true,
  path,
  config,
  onClose,
  onDirtyChange,
  read,
  write,
}: Readonly<{
  enabled?: boolean
  path: string
  config?: { apiBase: string; label: string }
  onClose?(): void
  onDirtyChange?: ((dirty: boolean) => void) | undefined
  read(): Promise<T>
  write(file: T, content: string): Promise<T>
}>) {
  const { t } = useTranslation()
  const [loaded, setLoaded] = useState<T>()
  const [value, setValue] = useState("")
  const [error, setError] = useState<string>()
  const [conflict, setConflict] = useState(false)
  const [saving, setSaving] = useState(false)
  const [revision, setRevision] = useState(0)
  const [wrap, setWrap] = useState(false)
  const [discarding, setDiscarding] = useState(false)
  const [saved, setSaved] = useState(false)
  const active = useRef(true)
  const inFlight = useRef(false)
  const notify = useRef(onDirtyChange)
  notify.current = onDirtyChange
  const dirty = loaded !== undefined && value !== loaded.content
  const close = useEffectEvent(() => onClose?.())
  useEffect(() => {
    if (!enabled && !dirty && !saving) close()
  }, [enabled, dirty, saving])
  useEffect(() => {
    active.current = true
    return () => {
      active.current = false
      notify.current?.(false)
    }
  }, [])
  useEffect(() => {
    notify.current?.(dirty || saving)
    if (!dirty && !saving) return
    const beforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = ""
    }
    window.addEventListener("beforeunload", beforeUnload)
    return () => window.removeEventListener("beforeunload", beforeUnload)
  }, [dirty, saving])
  const canLoad = useEffectEvent(() => enabled)
  const load = useEffectEvent(read)
  // biome-ignore lint/correctness/useExhaustiveDependencies: explicit reload discards the draft only after the user chooses it.
  useEffect(() => {
    if (!canLoad()) return
    let current = true
    setLoaded(undefined)
    setError(undefined)
    setConflict(false)
    setSaved(false)
    void load().then(
      (result) => {
        if (!current) return
        setLoaded(result)
        setValue(result.content)
      },
      (cause: unknown) => {
        if (current)
          setError(
            cause instanceof Error
              ? cause.message
              : t("Could not open file for editing."),
          )
      },
    )
    return () => {
      current = false
    }
  }, [revision])
  const configApiBase = config?.apiBase
  useEffect(() => {
    if (!configApiBase || !loaded || dirty || saving) return
    // The adjacent form can update this file. Ignore an older read as soon
    // as a later notification arrives or the user starts editing.
    let request = 0
    const unsubscribe = getAppRpcClient(configApiBase).subscribeToConfigChanges(
      () => {
        const id = ++request
        void load().then(
          (next) => {
            if (id !== request || inFlight.current) return
            setLoaded(next)
            setValue(next.content)
            setSaved(false)
            setError(undefined)
            setConflict(false)
          },
          (cause: unknown) => {
            if (id === request && cause instanceof Error)
              setError(cause.message)
          },
        )
      },
    )
    return () => {
      request++
      unsubscribe()
    }
  }, [configApiBase, loaded, dirty, saving])
  const save = async () => {
    if (!loaded || loaded.readOnly || !dirty || inFlight.current || conflict)
      return
    inFlight.current = true
    setSaving(true)
    setError(undefined)
    try {
      const result = await write(loaded, value)
      if (!active.current) return
      setLoaded(result)
      setSaved(true)
      // File and Git views already refresh on focus. Invalidate them after an
      // in-app save too, without remounting this editor or losing undo history.
      window.dispatchEvent(new Event("yakitori:workspace-file-saved"))
    } catch (cause) {
      if (!active.current) return
      const changed =
        cause instanceof ApiRequestError && cause.code === "conflict"
      setConflict(changed)
      setError(
        changed
          ? t(
              "This file changed on disk. Your edits are kept here. Copy them or reload the latest file before saving.",
            )
          : cause instanceof Error
            ? cause.message
            : t("Could not save file."),
      )
    } finally {
      inFlight.current = false
      if (active.current) setSaving(false)
    }
  }
  const requestClose = () => {
    if (inFlight.current) return
    if (dirty) setDiscarding(true)
    else onClose?.()
  }
  const displayPath = config ? loaded?.path : path
  const actions = (
    <div className="file-preview-actions">
      <button
        type="button"
        aria-label={t("Wrap lines")}
        title={t("Wrap lines")}
        aria-pressed={wrap}
        className="file-editor-icon"
        onClick={() => setWrap(!wrap)}
      >
        <WrapText size={15} />
      </button>
      <CopyIconButton text={value} label="file content" />
    </div>
  )
  return (
    <div className="workspace-file-preview file-editor flex min-h-0 flex-1 flex-col">
      <div className="file-preview-heading">
        <FileCode2 size={18} className="shrink-0 text-muted-foreground" />
        <div className="file-preview-identity">
          <strong>
            {config?.label ?? path.split("/").at(-1)}
            {dirty ? (
              <>
                {" •"}
                <span className="sr-only">{t("Unsaved changes")}</span>
              </>
            ) : null}
          </strong>
          {config && displayPath ? (
            <div className="file-editor-path">
              <span title={displayPath}>
                <bdi>{displayPath}</bdi>
              </span>
              <CopyIconButton text={displayPath} label="path" />
            </div>
          ) : (
            <span title={displayPath}>{displayPath}</span>
          )}
        </div>
        {config && loaded && actions}
        {loaded?.readOnly ? (
          <span className="text-xs text-muted-foreground">
            {t("Read only")}
          </span>
        ) : (
          <button
            type="button"
            className="file-editor-save"
            title={`${t("Save")} (⌘S)`}
            disabled={!dirty || saving || conflict}
            onClick={() => void save()}
          >
            <Save size={13} />{" "}
            {saving ? t("Saving…") : saved && !dirty ? t("Saved") : t("Save")}
          </button>
        )}
      </div>
      {onClose && (
        <div className="file-preview-toolbar">
          <button
            type="button"
            disabled={saving}
            className="file-editor-back"
            onClick={requestClose}
          >
            {t("Back to preview")}
          </button>
          {actions}
        </div>
      )}
      {!enabled && (dirty || saving) && (
        <p role="status" className="px-3 py-2 text-xs text-muted-foreground">
          {t(
            "Developer tools are off. Save or discard your edits to return to the preview.",
          )}
        </p>
      )}
      {error ? (
        <div className="file-editor-error" role="alert">
          <p>{error}</p>
          {conflict ? (
            <button
              type="button"
              onClick={() =>
                enabled ? setRevision(revision + 1) : onClose?.()
              }
            >
              {t("Reload and discard edits")}
            </button>
          ) : null}
        </div>
      ) : null}
      {loaded ? (
        <Suspense
          fallback={
            <p role="status" className="p-4 text-xs text-muted-foreground">
              {t("Loading editor…")}
            </p>
          }
        >
          <CodeEditor
            key={revision}
            value={value}
            path={path}
            readOnly={loaded.readOnly === true}
            wrap={wrap}
            onChange={(next) => {
              setValue(next)
              setSaved(false)
              if (!conflict) setError(undefined)
            }}
            onSave={() => void save()}
          />
        </Suspense>
      ) : !error ? (
        <p role="status" className="p-4 text-xs text-muted-foreground">
          {t("Loading complete file…")}
        </p>
      ) : null}
      {discarding && onClose ? (
        <DiscardFileDialog
          name={path.split("/").at(-1) ?? path}
          onCancel={() => setDiscarding(false)}
          onDiscard={onClose}
        />
      ) : null}
    </div>
  )
}

function showDialog(dialog: HTMLDialogElement | null) {
  if (!dialog) return
  dialog.showModal()
  // Close before React removes the node so the browser restores keyboard focus.
  return () => dialog.close()
}

export function DiscardFileDialog({
  name,
  onCancel,
  onDiscard,
}: Readonly<{
  name: string
  onCancel(): void
  onDiscard(): void
}>) {
  const { t } = useTranslation()
  return (
    <dialog
      ref={showDialog}
      className="file-discard-dialog"
      aria-labelledby="discard-file-title"
      onCancel={(event) => {
        event.preventDefault()
        onCancel()
      }}
    >
      <h2
        id="discard-file-title"
        className="text-base font-semibold wrap-anywhere"
      >
        {t("Discard changes to {0}?", name)}
      </h2>
      <p className="mt-2 text-sm text-muted-foreground">
        {t("Your unsaved edits will be lost.")}
      </p>
      <div className="mt-5 flex justify-end gap-2">
        <button
          type="button"
          className="rounded-lg border px-3 py-2 text-sm"
          onClick={onCancel}
        >
          {t("Keep editing")}
        </button>
        <button
          type="button"
          className="rounded-lg bg-danger-fill px-3 py-2 text-sm text-danger-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          onClick={onDiscard}
        >
          {t("Discard changes")}
        </button>
      </div>
    </dialog>
  )
}
