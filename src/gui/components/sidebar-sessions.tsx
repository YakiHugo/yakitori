import {
  Archive,
  ArchiveRestore,
  ArrowDown,
  ArrowUp,
  FolderInput,
  GitFork,
  Pencil,
  Pin,
  Trash2,
} from "lucide-react"
import { useState } from "react"
import type { WorkbenchSession } from "../../protocol/workbench.ts"
import {
  deleteEngineSession,
  selectEngineSession,
  useEngineStore,
} from "../store/engine-store.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { useSessionStore, useSidebarStore } from "../store/renderer-stores.ts"
import type { SidebarListFilter } from "../store/sidebar-store.ts"
import { sessionListKey } from "../store/sidebar-store.ts"
import { SessionStatus } from "./session-status.tsx"
import { SidebarNameDialog } from "./sidebar-name-dialog.tsx"
import { SidebarDialog, SidebarMenu } from "./sidebar-surfaces.tsx"
import { Button } from "./ui/button.tsx"

export function SessionItems({
  projectId,
  sectionId,
  archived,
  onSelect,
}: Readonly<{ projectId?: string | undefined; onSelect?(): void }> &
  SidebarListFilter) {
  const { t } = useTranslation()
  const filter = {
    ...(sectionId === undefined ? {} : { sectionId }),
    ...(archived === undefined ? {} : { archived }),
  }
  const list = useSidebarStore(
    (state) => state.sessionsByProject[sessionListKey(projectId, filter)],
  )
  const nativeId = useSessionStore((state) => state.selection.sessionId)
  const externalId = useEngineStore((state) => state.sessionId)
  const selectedId = externalId ?? nativeId
  const engines = useEngineStore((state) => state.engines)
  const deletingEngineSessionIds = useEngineStore(
    (state) => state.deletingSessionIds,
  )
  const selectSession = useSessionStore((state) => state.selectSession)
  const deleteSession = useSessionStore((state) => state.deleteSession)
  const loadSessions = useSidebarStore((state) => state.loadSessions)
  const inFlight = useSessionStore((state) => state.inFlightActions)
  const changeSidebar = useSidebarStore((state) => state.changeSidebar)
  const sections = useSidebarStore((state) => state.sidebar.sections)
  const [renaming, setRenaming] = useState<WorkbenchSession>()
  const [pendingDelete, setPendingDelete] = useState<WorkbenchSession>()
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState<string>()
  const sessions = (list?.sessions ?? []).filter(
    (session) => !deletingEngineSessionIds.has(session.id),
  )
  const [visibleCount, setVisibleCount] = useState(5)
  // The reference shows five recent rows per project, with an explicit reveal.
  // This is a display window; the selected conversation stays visible.
  const shownCount =
    projectId && !archived
      ? Math.max(
          visibleCount,
          sessions.findIndex((session) => session.id === selectedId) + 1,
        )
      : sessions.length
  const visibleSessions = sessions.slice(0, shownCount)
  const hasHiddenRows = visibleSessions.length < sessions.length
  return (
    <>
      {visibleSessions.map((session, index) => (
        <div
          key={session.id}
          className="sidebar-session group"
          data-sidebar-layout={`session:${sessionListKey(projectId, filter)}:${session.id}`}
          data-sidebar-drop={archived ? undefined : "session"}
          data-drop-id={session.id}
          data-drop-section={sectionId}
          data-drop-label={session.title ?? t("Untitled session")}
          data-selected={session.id === selectedId}
        >
          <SidebarMenu
            label={t(
              "Session actions for {0}",
              session.title ?? t("Untitled session"),
            )}
            items={[
              ...(sectionId && index > 0
                ? [
                    {
                      label: t("Move up"),
                      icon: <ArrowUp size={15} />,
                      action: () =>
                        void changeSidebar({
                          type: "move-session",
                          sessionId: session.id,
                          sectionId,
                          beforeSessionId: sessions[index - 1]?.id as string,
                        }),
                    },
                  ]
                : []),
              ...(sectionId &&
              index < sessions.length - 1 &&
              (index < sessions.length - 2 || !list?.nextCursor)
                ? [
                    {
                      label: t("Move down"),
                      icon: <ArrowDown size={15} />,
                      action: () =>
                        void changeSidebar({
                          type: "move-session",
                          sessionId: session.id,
                          sectionId,
                          ...(sessions[index + 2] === undefined
                            ? {}
                            : {
                                beforeSessionId: sessions[index + 2]
                                  ?.id as string,
                              }),
                        }),
                    },
                  ]
                : []),
              {
                label: session.sectionId === "pinned" ? t("Unpin") : t("Pin"),
                icon: <Pin size={15} />,
                action: () =>
                  void changeSidebar({
                    type: "session",
                    sessionId: session.id,
                    sectionId: session.sectionId === "pinned" ? null : "pinned",
                  }),
              },
              {
                label: t("Rename"),
                icon: <Pencil size={15} />,
                action: () => setRenaming(session),
              },
              {
                label: t("Move to section"),
                icon: <FolderInput size={15} />,
                items: [
                  { id: "", name: t("Projects / All sessions") },
                  { id: "pinned", name: t("Pinned") },
                  ...sections,
                ].map((section) => ({
                  id: section.id,
                  label: section.name,
                  checked: (session.sectionId ?? "") === section.id,
                  action: () =>
                    void changeSidebar({
                      type: "session",
                      sessionId: session.id,
                      sectionId: section.id || null,
                    }),
                })),
              },
              {
                separatorBefore: true,
                label: session.archived
                  ? t("Restore conversation")
                  : t("Archive conversation"),
                icon: session.archived ? (
                  <ArchiveRestore size={15} />
                ) : (
                  <Archive size={15} />
                ),
                action: () =>
                  void changeSidebar({
                    type: "session",
                    sessionId: session.id,
                    archived: !session.archived,
                  }),
              },
              {
                label: t("Delete conversation"),
                icon: <Trash2 size={15} />,
                destructive: true,
                action: () => {
                  setDeleteError(undefined)
                  setPendingDelete(session)
                },
              },
            ]}
          >
            <button
              type="button"
              data-sidebar-drag={archived ? undefined : "session"}
              data-drag-id={session.id}
              data-drag-label={session.title ?? "Untitled session"}
              data-drag-project={session.projectId}
              aria-current={session.id === selectedId}
              aria-label={session.title ?? t("Untitled session")}
              title={session.title ?? t("Untitled session")}
              onClick={() => {
                onSelect?.()
                if ("engineId" in session) void selectEngineSession(session)
                else void selectSession(session.id, session)
              }}
              className="sidebar-row min-w-0 flex-1"
            >
              <SessionStatus session={session} />
              <span className="min-w-0 flex-1 truncate text-left">
                {session.title ?? t("Untitled session")}
              </span>
              {"engineId" in session && (
                <span className="max-w-24 truncate rounded border border-border px-1 text-[10px] text-muted-foreground">
                  {engines.find((engine) => engine.id === session.engineId)
                    ?.label ?? session.engineId}
                </span>
              )}
              {session.sectionId === "pinned" && (
                <Pin size={12} className="shrink-0 text-muted-foreground" />
              )}
              {!("engineId" in session) &&
                session.parentSessionId !== undefined && (
                  <GitFork
                    size={13}
                    className="shrink-0 text-muted-foreground"
                  />
                )}
            </button>
          </SidebarMenu>
        </div>
      ))}
      {list?.loading && sessions.length === 0 && (
        <p role="status" className="sidebar-list-note">
          {t("Loading sessions…")}
        </p>
      )}
      {list?.error ? (
        <div className="sidebar-list-note">
          <p>{list.error}</p>
          <button
            type="button"
            onClick={() => void loadSessions(projectId, filter)}
          >
            {t("Retry")}
          </button>
        </div>
      ) : (
        !list?.loading &&
        sessions.length === 0 && (
          <p className="sidebar-list-note">{t("No sessions yet")}</p>
        )
      )}
      {(hasHiddenRows || list?.nextCursor) && (
        <button
          type="button"
          disabled={list?.loading}
          className="sidebar-row sidebar-list-more text-muted-foreground"
          onClick={() => {
            setVisibleCount((count) => Math.max(count, shownCount) + 5)
            if (!hasHiddenRows)
              void loadSessions(projectId, { ...filter, append: true })
          }}
        >
          {t("Show more")}
        </button>
      )}
      {renaming && (
        <SidebarNameDialog
          title={t("Rename conversation")}
          initialName={renaming.title ?? ""}
          onClose={() => setRenaming(undefined)}
          onSave={(title) =>
            changeSidebar({ type: "session", sessionId: renaming.id, title })
          }
        />
      )}
      {pendingDelete && (
        <SidebarDialog
          title={t("Delete conversation?")}
          dismissible={!deleting}
          onClose={() => setPendingDelete(undefined)}
        >
          <p className="text-sm text-muted-foreground">
            {t(
              "engineId" in pendingDelete
                ? "Yakitori will stop this conversation and its attached side chats and remove their local history. The engine may still keep its own history."
                : "Running side chats will stop. This conversation and its attached side chats will be permanently deleted, and unsaved file drafts will close.",
            )}
          </p>
          {deleteError && <p role="alert">{deleteError}</p>}
          <div className="mt-5 flex justify-end gap-2">
            <Button
              variant="ghost"
              disabled={deleting}
              onClick={() => setPendingDelete(undefined)}
            >
              {t("Cancel")}
            </Button>
            <Button
              variant="destructive"
              disabled={deleting || inFlight.has(`delete:${pendingDelete.id}`)}
              onClick={async () => {
                if ("engineId" in pendingDelete) {
                  setPendingDelete(undefined)
                  void deleteEngineSession(pendingDelete)
                  return
                }
                setDeleting(true)
                try {
                  await deleteSession(pendingDelete.id)
                  setPendingDelete(undefined)
                } catch (cause) {
                  setDeleteError(
                    cause instanceof Error ? cause.message : String(cause),
                  )
                } finally {
                  setDeleting(false)
                }
              }}
            >
              {t("Confirm")}
            </Button>
          </div>
        </SidebarDialog>
      )}
    </>
  )
}
