import { Folder, FolderPlus, Plus, X } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import {
  defaultProjectsDirectory,
  isProjectFolderName,
} from "../../shared/project-folder.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { startNewEngineSession } from "../store/engine-store.ts"
import { useSessionStore, useSidebarStore } from "../store/renderer-stores.ts"
import { sessionTaskError } from "../store/session-state.ts"
import { SidebarDialog } from "./sidebar-surfaces.tsx"

export function AddProjectButton() {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  return (
    <>
      <button
        type="button"
        aria-label={t("Add project")}
        title={t("Add project")}
        onClick={() => setOpen(true)}
        className="sidebar-icon size-6"
      >
        <Plus size={15} />
      </button>
      <CreateProjectDialog open={open} onClose={() => setOpen(false)} />
    </>
  )
}

export function CreateProjectDialog({
  open,
  onClose,
}: Readonly<{ open: boolean; onClose(): void }>) {
  const { t } = useTranslation()
  const addProject = useSidebarStore((state) => state.addProject)
  const [name, setName] = useState("")
  const [path, setPath] = useState("")
  const [error, setError] = useState<string>()
  const [pending, setPending] = useState(false)
  const projectName = name.trim()
  const usesDefaultFolder = path.trim() === ""
  const invalidName =
    usesDefaultFolder && projectName !== "" && !isProjectFolderName(projectName)
  const canCreate = projectName !== "" && !invalidName && !pending
  const defaultParent = `~/${defaultProjectsDirectory}/`
  const folderName = invalidName ? "" : projectName
  const defaultPath = defaultParent + folderName
  const active = useRef(false)
  const focusAfterDialog = useRef(false)
  useEffect(() => {
    if (open || !focusAfterDialog.current) return
    focusAfterDialog.current = false
    // The modal must release focus before the new project's composer can take it.
    useSessionStore.setState((state) => ({
      composerFocusRevision: state.composerFocusRevision + 1,
    }))
  }, [open])
  const close = () => {
    setName("")
    setPath("")
    setError(undefined)
    onClose()
  }
  const choose = async () => {
    if (active.current || !window.yakitoriDesktop) return
    active.current = true
    setPending(true)
    setError(undefined)
    try {
      const folder = await window.yakitoriDesktop.pickProjectFolder()
      if (folder !== null) {
        setPath(folder)
        setName(
          (current) =>
            current || folder.split("/").filter(Boolean).at(-1) || folder,
        )
      }
    } catch (error) {
      // Report native dialog/IPC failures at the UI boundary and permit retry.
      setError(
        error instanceof Error
          ? error.message
          : t("Could not open the folder picker."),
      )
    } finally {
      active.current = false
      setPending(false)
    }
  }
  return open ? (
    <SidebarDialog
      title={t("Create project")}
      className="create-project-dialog"
      dismissible={!pending}
      onClose={close}
    >
      <form
        className="create-project-form"
        aria-busy={pending}
        onSubmit={(event) => {
          event.preventDefault()
          if (active.current || !canCreate) return
          active.current = true
          setPending(true)
          setError(undefined)
          void addProject(path, name)
            .then((projectId) => {
              if (projectId !== undefined) {
                startNewEngineSession({ projectId })
                focusAfterDialog.current = true
                close()
              } else {
                setError(
                  sessionTaskError(useSessionStore.getState()) ??
                    t("Could not create the project. Try again."),
                )
              }
            })
            .finally(() => {
              active.current = false
              setPending(false)
            })
        }}
      >
        <div className="create-project-name">
          <span aria-hidden="true">
            <Folder size={18} />
          </span>
          <input
            data-autofocus
            aria-label={t("Project name")}
            aria-invalid={invalidName}
            aria-describedby={
              invalidName
                ? "project-folder-error"
                : window.yakitoriDesktop && usesDefaultFolder
                  ? "project-folder-preview"
                  : undefined
            }
            placeholder={t("Project name")}
            autoComplete="off"
            value={name}
            disabled={pending}
            onChange={(event) => {
              setName(event.target.value)
              setError(undefined)
            }}
          />
        </div>
        <div className="create-project-source">
          <h3>{t("Source folder (optional)")}</h3>
          {window.yakitoriDesktop ? (
            !usesDefaultFolder ? (
              <div className="create-project-folder">
                <Folder size={20} aria-hidden="true" />
                <button
                  type="button"
                  className="create-project-folder-path"
                  title={path}
                  aria-label={t("Change source folder")}
                  disabled={pending}
                  onClick={() => void choose()}
                >
                  <strong>
                    {path.split("/").filter(Boolean).at(-1) || path}
                  </strong>
                  <span>{path}</span>
                </button>
                <button
                  type="button"
                  className="sidebar-icon"
                  aria-label={t("Remove source folder")}
                  disabled={pending}
                  onClick={() => {
                    setPath("")
                    setError(undefined)
                  }}
                >
                  <X size={16} />
                </button>
              </div>
            ) : (
              <button
                type="button"
                className="create-project-choose"
                aria-label={t("Add a folder Yakitori can read and edit")}
                aria-describedby="project-folder-preview"
                title={defaultPath}
                disabled={pending}
                onClick={() => void choose()}
              >
                <FolderPlus size={22} aria-hidden="true" />
                <span
                  id="project-folder-preview"
                  className="max-w-full truncate"
                >
                  <span className="text-muted-foreground">{defaultParent}</span>
                  {folderName}
                </span>
              </button>
            )
          ) : (
            <div className="create-project-path">
              <FolderPlus size={22} aria-hidden="true" />
              <input
                aria-label={t("Project path")}
                placeholder={defaultPath}
                title={t("Absolute path to an existing folder")}
                autoComplete="off"
                spellCheck={false}
                value={usesDefaultFolder ? "" : path}
                disabled={pending}
                aria-invalid={!!error}
                aria-describedby={error ? "project-folder-error" : undefined}
                onChange={(event) => {
                  setPath(event.target.value)
                  setError(undefined)
                }}
              />
            </div>
          )}
        </div>
        {(invalidName || error) && (
          <p
            id="project-folder-error"
            role="alert"
            className="text-sm text-destructive"
          >
            {invalidName
              ? t("Enter a valid folder name or choose a source folder.")
              : error}
          </p>
        )}
        <div className="create-project-actions">
          <button type="button" disabled={pending} onClick={close}>
            {t("Cancel")}
          </button>
          <button type="submit" disabled={!canCreate}>
            {pending ? t("Creating…") : t("Create project")}
          </button>
        </div>
      </form>
    </SidebarDialog>
  ) : null
}
