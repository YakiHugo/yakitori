import {
  ArrowDown,
  ArrowUp,
  Clock3,
  ChevronRight,
  Folder,
  FolderOpen,
  FolderPlus,
  ListFilter,
  Pencil,
  Pin,
  Search,
  SquarePen,
  X,
} from "lucide-react"
import {
  lazy,
  type ReactNode,
  Suspense,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react"
import type { ApiProject } from "../../protocol/application.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { hasActiveSessions } from "../lib/sidebar-activity.ts"
import { cn } from "../lib/utils.ts"
import { startNewEngineSession, useEngineStore } from "../store/engine-store.ts"
import { useSessionStore, useSidebarStore } from "../store/renderer-stores.ts"
import {
  allSessionsListKey,
  needsInitialSessionPage,
  sessionListKey,
  sidebarLists,
} from "../store/sidebar-store.ts"
import { EngineIcon } from "./engine-icon.tsx"
import { MateEntry } from "./mate-workspace.tsx"
import { SidebarActivityView } from "./sidebar-activity-view.tsx"
import { AddProjectButton } from "./sidebar-add-project.tsx"
import { SidebarDragKind } from "./sidebar-drag.tsx"
import { SidebarGroups, SidebarOptions } from "./sidebar-groups.tsx"
import { useSidebarMotion } from "./sidebar-motion.ts"
import { SessionItems } from "./sidebar-sessions.tsx"
import { SidebarDialog, SidebarMenu } from "./sidebar-surfaces.tsx"
import { Button } from "./ui/button.tsx"
import { Collapsible, CollapsibleContent } from "./ui/collapsible.tsx"
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip.tsx"

const Automations = lazy(() => import("./automations.tsx"))

export function Sidebar({ onSearch }: Readonly<{ onSearch(): void }>) {
  const [automations, setAutomations] = useState(false)
  const { t } = useTranslation()
  const navRef = useSidebarMotion()
  const dragging = useContext(SidebarDragKind)
  const emptyPinned = useSidebarStore((state) => {
    const list =
      state.sessionPages[sessionListKey(undefined, { sectionId: "pinned" })]
    return (
      list !== undefined &&
      !list.initialPagePending &&
      !list.error &&
      !list.nextCursor &&
      list.ids.every((id) => state.deletingSessionIds.has(id)) &&
      !state.projects.some((project) => project.pinned)
    )
  })
  const activityView = useSidebarStore((state) => state.activityView)
  const showPinTarget =
    !activityView &&
    emptyPinned &&
    (dragging === "session" || dragging === "project")
  const toggleActivityView = useSidebarStore(
    (state) => state.toggleActivityView,
  )
  const hasActive = useSidebarStore(
    (state) =>
      !state.activityView &&
      hasActiveSessions(sidebarLists(state), state.deletingSessionIds),
  )
  const activityButtonLabel = activityView
    ? t("Turn off activity view")
    : hasActive
      ? t("View activity, active sessions")
      : t("Activity view")
  const projects = useSidebarStore((state) => state.projects)
  const collapsed = useSidebarStore((state) => state.collapsedProjects)
  // Activity and pinning can remount a project without collapsing it.
  const [ranges, setRanges] = useState<ReadonlyMap<string, number>>(
    () => new Map(),
  )
  const openProjects = new Set(
    projects.filter(({ id }) => !collapsed[id]).map(({ id }) => id),
  )
  const retained = [...ranges].filter(([id]) => openProjects.has(id))
  if (retained.length !== ranges.size) setRanges(new Map(retained))
  const renderProject = (project: ApiProject) => (
    <ProjectItem
      key={project.id}
      project={project}
      collapsed={!!collapsed[project.id]}
    >
      <SessionItems
        projectId={project.id}
        visibleCount={ranges.get(project.id)}
        onReveal={(count) => {
          if (collapsed[project.id]) return
          setRanges((current) =>
            (current.get(project.id) ?? 0) >= count
              ? current
              : new Map(current).set(project.id, count),
          )
        }}
      />
    </ProjectItem>
  )
  const [showAll, setShowAll] = useState(false)
  const loadSessions = useSidebarStore((state) => state.loadSessions)
  const allList = useSidebarStore(
    (state) => state.sessionPages[allSessionsListKey],
  )
  // Boot chooses the first list after projects load. An explicit expansion
  // or an interrupted/seeded default list can request the global page here.
  const needsAllPage =
    !activityView &&
    (showAll || (projects.length === 0 && allList !== undefined)) &&
    needsInitialSessionPage(allList)
  useEffect(() => {
    if (needsAllPage) void loadSessions(undefined)
  }, [needsAllPage, loadSessions])
  return (
    <>
      <div className="sidebar-heading group">
        <h1 className="sr-only">Yakitori</h1>
        <SidebarOptions />
        <div className="flex items-center gap-1">
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                aria-label={activityButtonLabel}
                aria-pressed={activityView}
                data-active={activityView}
                data-attention={hasActive}
                className="sidebar-icon sidebar-activity-toggle"
                onClick={toggleActivityView}
              >
                <span className="sidebar-activity-action-icon">
                  <ListFilter size={16} />
                  {hasActive && (
                    <span
                      className="sidebar-activity-unread-badge"
                      aria-hidden="true"
                    />
                  )}
                </span>
              </button>
            </TooltipTrigger>
            <TooltipContent side="bottom" sideOffset={6}>
              <span className="sidebar-tooltip-content">
                <span>
                  {activityView
                    ? t("Turn off activity view")
                    : t("Activity view")}
                </span>
                <kbd className="sidebar-tooltip-kbd">⌥⌘U</kbd>
              </span>
            </TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                aria-label={t("Search sessions")}
                className="sidebar-icon"
                onClick={onSearch}
              >
                <Search size={16} />
              </button>
            </TooltipTrigger>
            <TooltipContent side="bottom" sideOffset={6}>
              <span className="sidebar-tooltip-content">
                <span>{t("Search sessions")}</span>
                <kbd className="sidebar-tooltip-kbd">⌘K</kbd>
              </span>
            </TooltipContent>
          </Tooltip>
        </div>
      </div>
      <div className="px-2 pb-2"></div>
      <div className="relative px-2 pb-3">
        <button
          type="button"
          aria-label={t("New session")}
          className={cn("sidebar-row w-full", showPinTarget && "invisible")}
          onClick={() => startNewEngineSession()}
        >
          <SquarePen size={16} />
          <span className="flex-1 text-left">{t("New session")}</span>
          <span className="text-xs text-muted-foreground">⌘ N</span>
        </button>
        <button
          type="button"
          className="sidebar-row w-full"
          onClick={() => setAutomations(true)}
        >
          <Clock3 size={16} />
          <span>{t("Automations")}</span>
        </button>
        <MateEntry />
        {automations && (
          <Suspense fallback={null}>
            <Automations onClose={() => setAutomations(false)} />
          </Suspense>
        )}
        {showPinTarget && (
          <div
            className="sidebar-row absolute inset-x-2 top-0"
            data-sidebar-drop="section"
            data-drop-id="pinned"
            data-drop-label={t("Pinned")}
          >
            <Pin size={16} />
            <span>{t("Drop here to pin")}</span>
          </div>
        )}
      </div>
      <div
        className="sidebar-scroll min-h-0 flex-1 overflow-y-auto"
        data-sidebar-scroll-viewport
      >
        <nav ref={navRef} aria-label={t("Sessions")} className="px-2 pb-4">
          {activityView ? (
            <SidebarActivityView />
          ) : (
            <>
              <SidebarGroups
                emptyPinned={emptyPinned}
                pinnedProjects={projects
                  .filter((project) => project.pinned)
                  .map(renderProject)}
              />
              <ProjectsSection>
                {projects
                  .filter((project) => !project.pinned)
                  .map(renderProject)}
              </ProjectsSection>
              {projects.length === 0 ? (
                <SessionItems projectId={undefined} />
              ) : (
                <div className="mt-4">
                  <button
                    type="button"
                    className="sidebar-row w-full text-muted-foreground"
                    data-sidebar-drop="default"
                    data-drop-label="All sessions"
                    aria-expanded={showAll}
                    onClick={() => setShowAll(!showAll)}
                  >
                    <ChevronRight
                      size={14}
                      className={cn("sidebar-chevron", showAll && "rotate-90")}
                    />
                    {t("All sessions")}
                  </button>
                  {showAll && <SessionItems projectId={undefined} />}
                </div>
              )}
            </>
          )}
        </nav>
      </div>
    </>
  )
}

function ProjectsSection({ children }: Readonly<{ children: ReactNode }>) {
  const { t } = useTranslation()
  const projectsError = useSidebarStore((state) => state.projectsError)
  const loadProjects = useSidebarStore((state) => state.loadProjects)

  return (
    <div className="flex flex-col gap-1">
      <div
        className="flex items-center justify-between px-2 py-1"
        data-sidebar-drop="default"
        data-drop-label="Projects"
      >
        <span className="text-xs font-medium text-muted-foreground">
          {t("Projects")}
        </span>
        <AddProjectButton />
      </div>
      {projectsError !== undefined && (
        <div className="sidebar-list-note">
          <p>{projectsError}</p>
          <button type="button" onClick={() => void loadProjects()}>
            {t("Retry")}
          </button>
        </div>
      )}
      {children}
    </div>
  )
}

function ProjectItem({
  project,
  collapsed,
  children,
}: Readonly<{ project: ApiProject; collapsed: boolean; children: ReactNode }>) {
  const { t } = useTranslation()
  const needsPage = useSidebarStore((state) =>
    needsInitialSessionPage(state.sessionPages[sessionListKey(project.id)]),
  )
  const projects = useSidebarStore((state) => state.projects)
  const moveProject = useSidebarStore((state) => state.moveProject)
  const siblings = projects.filter((entry) => entry.pinned === project.pinned)
  const index = siblings.findIndex((entry) => entry.id === project.id)
  const toggleProject = useSidebarStore((state) => state.toggleProject)
  const toggleProjectPinned = useSidebarStore(
    (state) => state.toggleProjectPinned,
  )
  const engines = useEngineStore((state) => state.engines).filter(
    (engine) => engine.available && !engine.preferredEngineId,
  )
  const loadSessions = useSidebarStore((state) => state.loadSessions)
  const [editing, setEditing] = useState(false)
  useEffect(() => {
    if (!collapsed && needsPage) void loadSessions(project.id)
  }, [collapsed, needsPage, loadSessions, project.id])

  return (
    <Collapsible
      open={!collapsed}
      className="mb-2"
      data-sidebar-layout={`project:${project.id}`}
    >
      <div
        className="sidebar-project group"
        data-sidebar-drop="project"
        data-drop-id={project.id}
        data-drop-label={projectLabel(project)}
      >
        <SidebarMenu
          label={t("Project actions for {0}", projectLabel(project))}
          items={[
            ...(index > 0
              ? [
                  {
                    label: t("Move project up"),
                    icon: <ArrowUp size={15} />,
                    action: () =>
                      void moveProject(
                        project.id,
                        siblings[index - 1]?.id as string,
                        false,
                      ),
                  },
                ]
              : []),
            ...(index < siblings.length - 1
              ? [
                  {
                    label: t("Move project down"),
                    icon: <ArrowDown size={15} />,
                    action: () =>
                      void moveProject(
                        project.id,
                        siblings[index + 1]?.id as string,
                        true,
                      ),
                  },
                ]
              : []),
            {
              label: project.pinned ? t("Unpin") : t("Pin"),
              icon: <Pin size={15} />,
              action: () => void toggleProjectPinned(project.id),
            },
            {
              label: t("Edit project"),
              icon: <Pencil size={15} />,
              action: () => setEditing(true),
            },
            {
              label: t("New session"),
              icon: <SquarePen size={15} />,
              ...(engines.some((engine) => engine.kind !== "native")
                ? {
                    items: engines.map((engine) => ({
                      id: engine.id,
                      label: engine.label,
                      icon: <EngineIcon engine={engine} />,
                      action: () =>
                        startNewEngineSession(
                          { projectId: project.id },
                          engine.id,
                        ),
                    })),
                  }
                : {
                    action: () =>
                      startNewEngineSession({ projectId: project.id }),
                  }),
            },
          ]}
        >
          <button
            type="button"
            data-sidebar-drag="project"
            data-drag-id={project.id}
            data-drag-label={projectLabel(project)}
            title={project.roots[0] ?? project.name}
            aria-expanded={!collapsed}
            onClick={() => void toggleProject(project.id)}
            className="sidebar-row min-w-0 flex-1"
          >
            <span className="sidebar-folder">
              {collapsed ? <Folder size={16} /> : <FolderOpen size={16} />}
              <ChevronRight
                size={14}
                className={cn("sidebar-chevron", !collapsed && "rotate-90")}
              />
            </span>
            <span className="min-w-0 flex-1 truncate text-left">
              {projectLabel(project)}
            </span>
            {project.pinned && <Pin size={12} />}
          </button>
          <button
            type="button"
            aria-label={t("New session in {0}", projectLabel(project))}
            className="sidebar-icon sidebar-row-action"
            onClick={() => startNewEngineSession({ projectId: project.id })}
          >
            <SquarePen size={15} />
          </button>
        </SidebarMenu>
      </div>
      <CollapsibleContent className="sidebar-project-content">
        {children}
      </CollapsibleContent>
      {editing && (
        <EditProjectDialog
          project={project}
          onClose={() => setEditing(false)}
        />
      )}
    </Collapsible>
  )
}

function EditProjectDialog({
  project,
  onClose,
}: {
  readonly project: ApiProject
  readonly onClose: () => void
}) {
  const { t } = useTranslation()
  const busy = useSessionStore((state) => state.busy)
  const updateProject = useSidebarStore((state) => state.updateProject)
  const removeProject = useSidebarStore((state) => state.removeProject)
  const [name, setName] = useState(project.name)
  const [roots, setRoots] = useState<string[]>([...project.roots])
  const [rootDraft, setRootDraft] = useState("")
  const [confirmingRemove, setConfirmingRemove] = useState(false)
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const trimmedName = name.trim()
  const rootsChanged =
    roots.length !== project.roots.length ||
    roots.some((root, index) => project.roots[index] !== root)
  const changed = trimmedName !== project.name || rootsChanged
  const canSave = trimmedName !== "" && roots.length > 0 && changed && !busy

  const save = async () => {
    const completed = await updateProject(project.id, {
      ...(trimmedName === project.name ? {} : { name: trimmedName }),
      ...(rootsChanged ? { roots } : {}),
    })
    if (completed && mounted.current) onClose()
  }

  return (
    <SidebarDialog
      title={t("Edit project {0}", projectLabel(project))}
      onClose={onClose}
    >
      <div className="flex flex-col gap-4">
        <input
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder={t("Project name")}
          aria-label={t("Project name")}
          data-autofocus
          className="h-9 rounded-md border bg-transparent px-3 text-sm outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
        />
        <div className="flex flex-col gap-1">
          <span className="text-xs font-medium text-muted-foreground">
            {t("Source folders")}
          </span>
          <div className="flex flex-col rounded-md border">
            {roots.map((root, index) => (
              <div
                key={root}
                className="flex items-center gap-2 border-b px-3 py-2 last:border-b-0"
              >
                <Folder className="size-4 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate text-sm" title={root}>
                  {root}
                </span>
                <button
                  type="button"
                  aria-label={t("Remove folder {0}", root)}
                  disabled={roots.length <= 1}
                  onClick={() =>
                    setRoots((current) => current.filter((_, i) => i !== index))
                  }
                  className="rounded-md p-1 text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
                >
                  <X className="size-3.5" />
                </button>
              </div>
            ))}
            <form
              className="flex items-center gap-2 px-3 py-2"
              onSubmit={(event) => {
                event.preventDefault()
                const path = rootDraft.trim()
                if (path === "" || roots.includes(path)) return
                setRoots((current) => [...current, path])
                setRootDraft("")
              }}
            >
              <FolderPlus className="size-4 shrink-0 text-muted-foreground" />
              <input
                value={rootDraft}
                onChange={(event) => setRootDraft(event.target.value)}
                placeholder={t("Add folder (absolute path)")}
                aria-label={t("Add folder")}
                className="h-6 min-w-0 flex-1 bg-transparent text-sm outline-none"
              />
            </form>
          </div>
        </div>
        <div className="flex items-center justify-between gap-2">
          {confirmingRemove ? (
            <div className="flex items-center gap-2">
              <span className="text-xs text-muted-foreground">
                {t("Remove this project? Sessions are kept.")}
              </span>
              <Button
                type="button"
                variant="destructive"
                size="sm"
                disabled={busy}
                onClick={() => {
                  void removeProject(project.id).then((completed) => {
                    if (completed) onClose()
                  })
                }}
              >
                {t("Confirm")}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setConfirmingRemove(false)}
              >
                {t("Keep")}
              </Button>
            </div>
          ) : (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setConfirmingRemove(true)}
              className="text-destructive hover:bg-destructive/10 hover:text-destructive"
            >
              {t("Remove project")}
            </Button>
          )}
          <div className="flex items-center gap-2">
            <Button type="button" variant="ghost" size="sm" onClick={onClose}>
              {t("Cancel")}
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={!canSave}
              onClick={() => void save()}
            >
              {t("Save")}
            </Button>
          </div>
        </div>
      </div>
    </SidebarDialog>
  )
}

// Projects are named on creation (default: the first root's basename); an
// empty name falls back to the root path.
function projectLabel(project: ApiProject): string {
  if (project.name.trim() !== "") return project.name
  const root = project.roots[0]
  if (root === undefined) return project.id
  return basename(root)
}

function basename(path: string): string {
  return path.split("/").filter(Boolean).at(-1) ?? path
}
