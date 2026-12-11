import {
  Archive,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  FolderPlus,
  Pencil,
  Trash2,
} from "lucide-react"
import { type ReactNode, useEffect, useState } from "react"
import { useTranslation } from "../i18n/use-translation.ts"
import { useSessionStore, useSidebarStore } from "../store/renderer-stores.ts"
import {
  needsInitialSessionPage,
  sessionListKey,
} from "../store/sidebar-store.ts"
import { SidebarNameDialog } from "./sidebar-name-dialog.tsx"
import { SessionItems } from "./sidebar-sessions.tsx"
import { SidebarDialog, SidebarMenu } from "./sidebar-surfaces.tsx"
import { Button } from "./ui/button.tsx"
import { Collapsible, CollapsibleContent } from "./ui/collapsible.tsx"

export function SidebarGroups({
  pinnedProjects,
}: Readonly<{ pinnedProjects: readonly ReactNode[] }>) {
  const { t } = useTranslation()
  const sections = useSidebarStore((state) => state.sidebar.sections)
  return (
    <>
      <SidebarGroup id="pinned" name={t("Pinned")}>
        {pinnedProjects}
      </SidebarGroup>
      {sections.map((section) => (
        <SidebarGroup key={section.id} {...section} />
      ))}
    </>
  )
}

export function SidebarOptions() {
  const { t } = useTranslation()
  const changeSidebar = useSidebarStore((state) => state.changeSidebar)
  const loadSessions = useSidebarStore((state) => state.loadSessions)
  const [creating, setCreating] = useState(false)
  const [archives, setArchives] = useState(false)
  return (
    <>
      <SidebarMenu
        label={t("Sidebar options")}
        triggerContent={
          <>
            <span>Yakitori</span>
            <ChevronDown size={12} />
          </>
        }
        items={[
          {
            label: t("New section"),
            icon: <FolderPlus size={15} />,
            action: () => setCreating(true),
          },
          {
            label: t("Archived conversations"),
            icon: <Archive size={15} />,
            action: () => {
              setArchives(true)
              void loadSessions(undefined, { archived: true })
            },
          },
        ]}
      >
        {null}
      </SidebarMenu>
      {creating && (
        <SidebarNameDialog
          title={t("New section")}
          onClose={() => setCreating(false)}
          onSave={(name) => changeSidebar({ type: "create-section", name })}
        />
      )}
      {archives && (
        <SidebarDialog
          title={t("Archived conversations")}
          onClose={() => setArchives(false)}
        >
          <div className="max-h-[55vh] overflow-y-auto">
            <SessionItems archived onSelect={() => setArchives(false)} />
          </div>
        </SidebarDialog>
      )}
    </>
  )
}

function SidebarGroup({
  id,
  name,
  children,
}: Readonly<{ id: string; name: string; children?: ReactNode }>) {
  const { t } = useTranslation()
  const open = useSidebarStore((state) => !state.collapsedSections[id])
  const setSectionOpen = useSidebarStore((state) => state.setSectionOpen)
  const [renaming, setRenaming] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const key = sessionListKey(undefined, { sectionId: id })
  const needsPage = useSidebarStore((state) =>
    needsInitialSessionPage(state.sessionsByProject[key]),
  )
  const sections = useSidebarStore((state) => state.sidebar.sections)
  const loadSessions = useSidebarStore((state) => state.loadSessions)
  const changeSidebar = useSidebarStore((state) => state.changeSidebar)
  const moveSidebarSection = useSidebarStore(
    (state) => state.moveSidebarSection,
  )
  const pending = useSessionStore((state) =>
    state.inFlightActions.has("sidebar-update"),
  )
  useEffect(() => {
    if ((open || id === "pinned") && needsPage)
      void loadSessions(undefined, { sectionId: id })
  }, [open, needsPage, id, loadSessions])
  const empty = useSidebarStore((state) => {
    const list = state.sessionsByProject[key]
    return (
      list !== undefined &&
      !list.initialPagePending &&
      !list.error &&
      list.sessions.length === 0
    )
  })
  const index = sections.findIndex((section) => section.id === id)
  const toggle = (
    <button
      type="button"
      data-sidebar-drag={id === "pinned" ? undefined : "section"}
      data-drag-id={id}
      data-drag-label={name}
      aria-expanded={open}
      className="sidebar-row min-w-0 flex-1 text-muted-foreground"
      onClick={() => {
        setSectionOpen(id, !open)
      }}
    >
      <ChevronRight
        size={14}
        className={`sidebar-chevron ${open ? "rotate-90" : ""}`}
      />
      <span className="truncate text-xs font-medium">{name}</span>
    </button>
  )
  if (
    id === "pinned" &&
    empty &&
    !(Array.isArray(children) && children.length > 0)
  )
    return null
  return (
    <Collapsible
      open={open}
      className="mb-3"
      data-sidebar-layout={`section:${id}`}
    >
      <div
        className="sidebar-project group"
        data-sidebar-drop="section"
        data-drop-id={id}
        data-drop-label={name}
      >
        {id === "pinned" ? (
          toggle
        ) : (
          <SidebarMenu
            label={t("Section actions for {0}", name)}
            items={[
              {
                label: t("Rename section"),
                icon: <Pencil size={15} />,
                action: () => setRenaming(true),
              },
              ...(index > 0
                ? [
                    {
                      label: t("Move section up"),
                      icon: <ChevronUp size={15} />,
                      action: () => void moveSidebarSection(id, "up"),
                    },
                  ]
                : []),
              ...(index < sections.length - 1
                ? [
                    {
                      label: t("Move section down"),
                      icon: <ChevronDown size={15} />,
                      action: () => void moveSidebarSection(id, "down"),
                    },
                  ]
                : []),
              {
                label: t("Delete section"),
                icon: <Trash2 size={15} />,
                destructive: true,
                action: () => setDeleting(true),
              },
            ]}
          >
            {toggle}
          </SidebarMenu>
        )}
      </div>
      <CollapsibleContent className="sidebar-project-content">
        {children}
        <SessionItems sectionId={id} />
      </CollapsibleContent>
      {renaming && (
        <SidebarNameDialog
          title={t("Rename section")}
          initialName={name}
          onClose={() => setRenaming(false)}
          onSave={(name) =>
            changeSidebar({ type: "rename-section", sectionId: id, name })
          }
        />
      )}
      {deleting && (
        <SidebarDialog
          title={t("Delete section?")}
          onClose={() => setDeleting(false)}
        >
          <p className="text-sm text-muted-foreground">
            {t("Conversations return to their project or All sessions.")}
          </p>
          <div className="mt-5 flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setDeleting(false)}>
              {t("Cancel")}
            </Button>
            <Button
              variant="destructive"
              disabled={pending}
              onClick={() => {
                void changeSidebar({
                  type: "delete-section",
                  sectionId: id,
                }).then((done) => {
                  if (done) setDeleting(false)
                })
              }}
            >
              {t("Delete section")}
            </Button>
          </div>
        </SidebarDialog>
      )}
    </Collapsible>
  )
}
