import {
  Archive,
  ArchiveRestore,
  ArrowDown,
  ArrowUp,
  Copy,
  FolderInput,
  Pencil,
  Pin,
  Trash2,
} from "lucide-react"
import { useState } from "react"
import type { WorkbenchSession } from "../../protocol/workbench.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { writeClipboardText } from "../lib/clipboard.ts"
import {
  deleteEngineSession,
  selectEngineSession,
  useEngineStore,
} from "../store/engine-store.ts"
import { useNoticeStore } from "../store/notice-store.ts"
import { useSessionStore, useSidebarStore } from "../store/renderer-stores.ts"
import type { SidebarListFilter } from "../store/sidebar-store.ts"
import { sessionListKey } from "../store/sidebar-store.ts"
import { EngineIcon, sessionEngineIdentity } from "./engine-icon.tsx"
import { SessionStatus } from "./session-status.tsx"
import { SidebarNameDialog } from "./sidebar-name-dialog.tsx"
import { SidebarDialog, SidebarMenu } from "./sidebar-surfaces.tsx"
import { Button } from "./ui/button.tsx"

function formatSessionIdentity(sessionId: string, engineId: string): string {
  return `session_id: ${sessionId}\nengine: ${engineId}`
}

export function SidebarSessionRow({
  session,
  layoutKey,
  sectionId,
  archived,
  draggable = !archived,
  canMoveUp = false,
  canMoveDown = false,
  onMoveUp,
  onMoveDown,
  secondaryLabel,
  onSelect,
  onRename,
  onDelete,
}: Readonly<{
  session: WorkbenchSession
  layoutKey: string
  sectionId?: string | undefined
  archived?: boolean | undefined
  draggable?: boolean | undefined
  canMoveUp?: boolean | undefined
  canMoveDown?: boolean | undefined
  onMoveUp?: (() => void) | undefined
  onMoveDown?: (() => void) | undefined
  secondaryLabel?: string | undefined
  onSelect?: (() => void) | undefined
  onRename(session: WorkbenchSession): void
  onDelete(session: WorkbenchSession): void
}>) {
  const { t } = useTranslation()
  const nativeId = useSessionStore((state) => state.selection.sessionId)
  const externalId = useEngineStore((state) => state.sessionId)
  const selectedId = externalId ?? nativeId
  const engines = useEngineStore((state) => state.engines)
  const selectSession = useSessionStore((state) => state.selectSession)
  const changeSidebar = useSidebarStore((state) => state.changeSidebar)
  const sections = useSidebarStore((state) => state.sidebar.sections)
  const title = session.title ?? t("Untitled session")
  const engine = sessionEngineIdentity(session, engines)
  const tooltip = secondaryLabel ? `${title} · ${secondaryLabel}` : title

  return (
    <div
      className="sidebar-session group"
      data-sidebar-layout={`session:${layoutKey}:${session.id}`}
      data-sidebar-drop={draggable ? "session" : undefined}
      data-drop-id={session.id}
      data-drop-section={sectionId}
      data-drop-label={title}
      data-selected={session.id === selectedId}
    >
      <SidebarMenu
        label={t("Session actions for {0}", title)}
        showTrigger={false}
        items={[
          ...(canMoveUp && onMoveUp
            ? [
                {
                  label: t("Move up"),
                  icon: <ArrowUp size={15} />,
                  action: onMoveUp,
                },
              ]
            : []),
          ...(canMoveDown && onMoveDown
            ? [
                {
                  label: t("Move down"),
                  icon: <ArrowDown size={15} />,
                  action: onMoveDown,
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
            action: () => onRename(session),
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
            label: t("Copy session ID and engine"),
            icon: <Copy size={15} />,
            action: () => {
              void writeClipboardText(
                formatSessionIdentity(session.id, engine.id),
              ).then(
                () => {
                  useNoticeStore.getState().push({
                    message: t("Copied session ID and engine"),
                    tone: "neutral",
                    key: "copy-session-identity",
                    autoDismissMs: 2500,
                  })
                },
                () => {
                  useNoticeStore.getState().push({
                    message: t("Could not copy session ID and engine."),
                    tone: "error",
                    key: "copy-session-identity",
                  })
                },
              )
            },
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
            action: () => onDelete(session),
          },
        ]}
      >
        <button
          type="button"
          data-sidebar-drag={draggable ? "session" : undefined}
          data-drag-id={session.id}
          data-drag-label={session.title ?? "Untitled session"}
          data-drag-project={session.projectId}
          aria-current={session.id === selectedId}
          aria-label={title}
          title={tooltip}
          onClick={() => {
            onSelect?.()
            if ("engineId" in session) void selectEngineSession(session)
            else void selectSession(session.id, session)
          }}
          className="sidebar-row min-w-0 flex-1"
        >
          <SessionStatus
            session={session}
            idleIcon={
              session.sectionId === "pinned" ? (
                <Pin
                  size={12}
                  className="text-muted-foreground/75"
                  aria-hidden
                />
              ) : undefined
            }
          />
          <span className="min-w-0 flex-1 truncate text-left">{title}</span>
          {secondaryLabel !== undefined && (
            <span className="sidebar-session-meta">{secondaryLabel}</span>
          )}
          <EngineIcon
            engine={engine}
            title={engine.label}
            className="sidebar-session-engine"
          />
        </button>
      </SidebarMenu>
    </div>
  )
}

export function SidebarSessionDialogs({
  renaming,
  pendingDelete,
  onCloseRename,
  onCloseDelete,
}: Readonly<{
  renaming: WorkbenchSession | undefined
  pendingDelete: WorkbenchSession | undefined
  onCloseRename(): void
  onCloseDelete(): void
}>) {
  const { t } = useTranslation()
  const deleteSession = useSessionStore((state) => state.deleteSession)
  const changeSidebar = useSidebarStore((state) => state.changeSidebar)
  const deletingSessionIds = useSidebarStore(
    (state) => state.deletingSessionIds,
  )

  return (
    <>
      {renaming && (
        <SidebarNameDialog
          title={t("Rename conversation")}
          initialName={renaming.title ?? ""}
          onClose={onCloseRename}
          onSave={(title) =>
            changeSidebar({ type: "session", sessionId: renaming.id, title })
          }
        />
      )}
      {pendingDelete && (
        <SidebarDialog
          title={t("Delete conversation?")}
          onClose={onCloseDelete}
        >
          <p className="text-sm text-muted-foreground">
            {t(
              "engineId" in pendingDelete
                ? "Yakitori will stop this conversation and its attached side chats and remove their local history. The engine may still keep its own history."
                : "Running side chats will stop. This conversation and its attached side chats will be permanently deleted, and unsaved file drafts will close.",
            )}
          </p>
          <div className="mt-5 flex justify-end gap-2">
            <Button variant="ghost" onClick={onCloseDelete}>
              {t("Cancel")}
            </Button>
            <Button
              variant="destructive"
              disabled={deletingSessionIds.has(pendingDelete.id)}
              onClick={() => {
                const target = pendingDelete
                onCloseDelete()
                if ("engineId" in target) void deleteEngineSession(target)
                else void deleteSession(target.id)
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
  const layoutKey = sessionListKey(projectId, filter)
  const list = useSidebarStore((state) => state.sessionsByProject[layoutKey])
  const nativeId = useSessionStore((state) => state.selection.sessionId)
  const externalId = useEngineStore((state) => state.sessionId)
  const selectedId = externalId ?? nativeId
  const deletingSessionIds = useSidebarStore(
    (state) => state.deletingSessionIds,
  )
  const loadSessions = useSidebarStore((state) => state.loadSessions)
  const changeSidebar = useSidebarStore((state) => state.changeSidebar)
  const [renaming, setRenaming] = useState<WorkbenchSession>()
  const [pendingDelete, setPendingDelete] = useState<WorkbenchSession>()
  const sessions = (list?.sessions ?? []).filter(
    (session) => !deletingSessionIds.has(session.id),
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
        <SidebarSessionRow
          key={session.id}
          session={session}
          layoutKey={layoutKey}
          sectionId={sectionId}
          archived={archived}
          canMoveUp={Boolean(sectionId && index > 0)}
          canMoveDown={Boolean(
            sectionId &&
              index < sessions.length - 1 &&
              (index < sessions.length - 2 || !list?.nextCursor),
          )}
          onMoveUp={
            sectionId && index > 0
              ? () =>
                  void changeSidebar({
                    type: "move-session",
                    sessionId: session.id,
                    sectionId,
                    beforeSessionId: sessions[index - 1]?.id as string,
                  })
              : undefined
          }
          onMoveDown={
            sectionId && index < sessions.length - 1
              ? () =>
                  void changeSidebar({
                    type: "move-session",
                    sessionId: session.id,
                    sectionId,
                    ...(sessions[index + 2] === undefined
                      ? {}
                      : {
                          beforeSessionId: sessions[index + 2]?.id as string,
                        }),
                  })
              : undefined
          }
          onSelect={onSelect}
          onRename={setRenaming}
          onDelete={setPendingDelete}
        />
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
      <SidebarSessionDialogs
        renaming={renaming}
        pendingDelete={pendingDelete}
        onCloseRename={() => setRenaming(undefined)}
        onCloseDelete={() => setPendingDelete(undefined)}
      />
    </>
  )
}
