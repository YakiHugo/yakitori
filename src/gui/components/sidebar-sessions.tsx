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
import { useEffect, useRef, useState } from "react"
import type { WorkbenchSession } from "../../protocol/workbench.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { hasInputDraft } from "../input-draft.ts"
import { writeClipboardText } from "../lib/clipboard.ts"
import {
  deleteEngineSession,
  hasEngineSessionDraft,
  selectEngineSession,
  useEngineStore,
} from "../store/engine-store.ts"
import { useNoticeStore } from "../store/notice-store.ts"
import { usePreferencesStore } from "../store/preferences-store.ts"
import { useWorkspaceStore } from "../store/workspace-store.ts"
import { useSessionStore, useSidebarStore } from "../store/renderer-stores.ts"
import {
  type ProjectSessionList,
  sessionListKey,
  type SidebarListFilter,
  sidebarLists,
} from "../store/sidebar-store.ts"
import { sweepActivityBar } from "./activity-motion.ts"
import { EngineIcon, sessionEngineIdentity } from "./engine-icon.tsx"
import { SessionStatus } from "./session-status.tsx"
import { InlineTitleInput } from "./inline-title-input.tsx"
import { trackSessionRemoval } from "./sidebar-motion.ts"
import { SidebarDialog, SidebarMenu } from "./sidebar-surfaces.tsx"
import { Button } from "./ui/button.tsx"

function formatSessionIdentity(sessionId: string, engineId: string): string {
  return `session_id: ${sessionId}\nengine: ${engineId}`
}

function isWorking(session: WorkbenchSession) {
  return (
    session.active ||
    session.status === "working" ||
    session.status === "waiting" ||
    ("engineId" in session &&
      session.activity &&
      session.activity.status !== "idle")
  )
}

function needsDeleteConfirmation(session: WorkbenchSession) {
  if (
    usePreferencesStore.getState().confirmDelete ||
    isWorking(session) ||
    session.sideChats?.length
  )
    return true
  const native = useSessionStore.getState()
  const external = "engineId" in session
  const owner = external
    ? session.id
    : (native.sessionThreadIds[session.id] ?? session.id)
  if (
    useWorkspaceStore
      .getState()
      .tabs.some(
        (tab) =>
          tab.workspaceSessionId === owner &&
          ((tab.kind === "file" && tab.dirty) ||
            (tab.kind === "chat" &&
              (hasInputDraft(tab.draft) || tab.excerpts.length))),
      )
  )
    return true
  if (external) return hasEngineSessionDraft(session.engineId, session.id)
  if (native.selection.sessionId !== session.id)
    return Boolean(native.sessionDrafts[session.id])
  return (
    native.promptExcerpts.length ||
    (native.promptDraft && hasInputDraft(native.promptDraft))
  )
}

function deleteConversation(session: WorkbenchSession) {
  const children = session.sideChats ?? []
  const scope = {
    sideChatIds: children.map((child) => child.id),
    runningIds: [
      ...(isWorking(session) ? [session.id] : []),
      ...children.filter((child) => child.running).map((child) => child.id),
    ],
  }
  if ("engineId" in session) void deleteEngineSession(session, scope)
  else void useSessionStore.getState().deleteSession(session.id, scope)
}

export function SidebarSessionRow({
  session,
  layoutKey,
  sectionId,
  archived,
  draggable = !archived,
  onMoveUp,
  onMoveDown,
  secondaryLabel,
  onSelect,
  onDelete,
}: Readonly<{
  session: WorkbenchSession
  layoutKey: string
  sectionId?: string | undefined
  archived?: boolean | undefined
  draggable?: boolean | undefined
  onMoveUp?: (() => void) | undefined
  onMoveDown?: (() => void) | undefined
  secondaryLabel?: string | undefined
  onSelect?: (() => void) | undefined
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
  const [renaming, setRenaming] = useState(false)
  const [pendingTitle, setPendingTitle] = useState<string>()
  const renameSeq = useRef(0)
  const title = pendingTitle ?? session.title ?? t("Untitled session")
  const engine = sessionEngineIdentity(session, engines)
  const tooltip = secondaryLabel ? `${title} · ${secondaryLabel}` : title
  const [archiving, setArchiving] = useState(false)
  function toggleArchive() {
    setArchiving(false)
    void changeSidebar({
      type: "session",
      sessionId: session.id,
      archived: !session.archived,
    })
  }

  return (
    <div
      ref={trackSessionRemoval}
      className="sidebar-session group"
      data-sidebar-layout={`session:${layoutKey}:${session.id}`}
      data-sidebar-drop={draggable && !renaming ? "session" : undefined}
      data-drop-id={session.id}
      data-drop-section={sectionId}
      data-drop-label={title}
      data-selected={session.id === selectedId}
      data-renaming={renaming || undefined}
    >
      <SidebarMenu
        label={t("Session actions for {0}", title)}
        showTrigger={false}
        items={[
          ...(onMoveUp
            ? [
                {
                  label: t("Move up"),
                  icon: <ArrowUp size={15} />,
                  action: onMoveUp,
                },
              ]
            : []),
          ...(onMoveDown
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
            action: () => setRenaming(true),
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
            action: () => {
              if (
                !session.archived &&
                usePreferencesStore.getState().confirmArchive
              )
                setArchiving(true)
              else toggleArchive()
            },
          },
          {
            label: t("Delete conversation"),
            icon: <Trash2 size={15} />,
            destructive: true,
            action: () => {
              if (needsDeleteConfirmation(session)) onDelete(session)
              else deleteConversation(session)
            },
          },
        ]}
      >
        {renaming ? (
          <div className="sidebar-row min-w-0 flex-1">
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
            <InlineTitleInput
              initialValue={pendingTitle ?? session.title ?? ""}
              ariaLabel={t("Rename conversation")}
              className="sidebar-session-rename-input"
              onCancel={() => setRenaming(false)}
              onCommit={(nextTitle) => {
                setRenaming(false)
                setPendingTitle(nextTitle)
                const seq = ++renameSeq.current
                void changeSidebar({
                  type: "session",
                  sessionId: session.id,
                  title: nextTitle,
                }).finally(() => {
                  if (renameSeq.current === seq) setPendingTitle(undefined)
                })
              }}
            />
            <EngineIcon
              engine={engine}
              title={engine.label}
              className="sidebar-session-engine"
            />
          </div>
        ) : (
          <button
            type="button"
            data-sidebar-drag={draggable ? "session" : undefined}
            data-drag-id={session.id}
            data-drag-label={
              pendingTitle ?? session.title ?? "Untitled session"
            }
            data-drag-project={session.projectId}
            aria-current={session.id === selectedId}
            aria-label={title}
            title={tooltip}
            onClick={(event) => {
              if (!archived && event.detail > 1) return
              onSelect?.()
              if ("engineId" in session) void selectEngineSession(session)
              else void selectSession(session.id, session)
            }}
            onDoubleClick={
              archived
                ? undefined
                : (event) => {
                    if (
                      event.metaKey ||
                      event.ctrlKey ||
                      event.shiftKey ||
                      event.altKey
                    )
                      return
                    event.preventDefault()
                    setRenaming(true)
                  }
            }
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
        )}
      </SidebarMenu>
      {archiving && !session.archived && (
        <SidebarDialog
          title={t("Archive conversation?")}
          onClose={() => setArchiving(false)}
        >
          <p className="text-sm text-muted-foreground">
            {t("You can restore “{0}” from the archive.", title)}
          </p>
          <div className="mt-5 flex justify-end gap-2">
            <Button
              variant="ghost"
              data-autofocus
              onClick={() => setArchiving(false)}
            >
              {t("Cancel")}
            </Button>
            <Button onClick={toggleArchive}>{t("Archive conversation")}</Button>
          </div>
        </SidebarDialog>
      )}
    </div>
  )
}

export function SidebarSessionDialogs({
  pendingDelete,
  onCloseDelete,
}: Readonly<{
  pendingDelete: WorkbenchSession | undefined
  onCloseDelete(): void
}>) {
  const { t } = useTranslation()
  const deletingSessionIds = useSidebarStore(
    (state) => state.deletingSessionIds,
  )

  return (
    <>
      {pendingDelete && (
        <SidebarDialog
          title={t("Delete conversation?")}
          onClose={onCloseDelete}
        >
          <p className="mb-2 truncate text-sm font-medium">
            {pendingDelete.title ?? t("Untitled session")}
          </p>
          {Boolean(pendingDelete.sideChats?.length) && (
            <p className="mb-2 text-sm">
              {t(
                "Attached side chats to delete: {0}",
                pendingDelete.sideChats?.length ?? 0,
              )}
            </p>
          )}
          <p className="text-sm text-muted-foreground">
            {t(
              "engineId" in pendingDelete
                ? "Yakitori will stop this conversation and its attached side chats and remove their local history. The engine may still keep its own history."
                : "Running side chats will stop. This conversation and its attached side chats will be permanently deleted, and unsaved file drafts will close.",
            )}
          </p>
          <div className="mt-5 flex justify-end gap-2">
            <Button variant="ghost" data-autofocus onClick={onCloseDelete}>
              {t("Cancel")}
            </Button>
            <Button
              variant="destructive"
              disabled={deletingSessionIds.has(pendingDelete.id)}
              onClick={() => {
                const target = pendingDelete
                onCloseDelete()
                deleteConversation(target)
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

export function needsSessionSkeleton(list: ProjectSessionList | undefined) {
  return Boolean(
    list?.initialPagePending && list.loading && list.sessions.length === 0,
  )
}

export function SidebarSessionSkeleton() {
  const { t } = useTranslation()
  return (
    <div role="status" className="sidebar-session-skeleton">
      <span className="sr-only">{t("Loading sessions…")}</span>
      <span className="sidebar-session-skeleton-row w-4/5">
        <span ref={sweepActivityBar} className="activity-bar" />
      </span>
      <span className="sidebar-session-skeleton-row w-3/5">
        <span ref={sweepActivityBar} className="activity-bar" />
      </span>
      <span className="sidebar-session-skeleton-row w-11/12">
        <span ref={sweepActivityBar} className="activity-bar" />
      </span>
    </div>
  )
}

const projectRowStep = 5

export function SessionItems({
  projectId,
  sectionId,
  archived,
  onSelect,
  visibleCount = projectRowStep,
  onReveal,
}: Readonly<{
  projectId?: string | undefined
  onSelect?(): void
  visibleCount?: number | undefined
  onReveal?(count: number): void
}> &
  SidebarListFilter) {
  const { t } = useTranslation()
  const filter = {
    ...(sectionId === undefined ? {} : { sectionId }),
    ...(archived === undefined ? {} : { archived }),
  }
  const layoutKey = sessionListKey(projectId, filter)
  const list = useSidebarStore((state) => sidebarLists(state)[layoutKey])
  const nativeId = useSessionStore((state) => state.selection.sessionId)
  const externalId = useEngineStore((state) => state.sessionId)
  const selectedId = externalId ?? nativeId
  const deletingSessionIds = useSidebarStore(
    (state) => state.deletingSessionIds,
  )
  const loadSessions = useSidebarStore((state) => state.loadSessions)
  const changeSidebar = useSidebarStore((state) => state.changeSidebar)
  const [pendingDelete, setPendingDelete] = useState<WorkbenchSession>()
  const sessions = (list?.sessions ?? []).filter(
    (session) => !deletingSessionIds.has(session.id),
  )
  const selectedCount = projectId
    ? sessions.findIndex((session) => session.id === selectedId) + 1
    : 0
  const range = Math.max(visibleCount, selectedCount)
  // A single remaining session can occupy the Show more row itself.
  const shownCount =
    !projectId || (!list?.nextCursor && sessions.length === range + 1)
      ? sessions.length
      : range
  useEffect(() => {
    if (shownCount > visibleCount) onReveal?.(shownCount)
  }, [shownCount, visibleCount, onReveal])

  const visibleSessions = sessions.slice(0, shownCount)
  const hasHiddenRows = visibleSessions.length < sessions.length
  // Keep a spare page for removals. A separately revealed selection can be
  // many pages away and would keep moving the visible end on every append.
  const prefetchCursor =
    projectId &&
    !archived &&
    !sectionId &&
    !hasHiddenRows &&
    !list?.revealedId &&
    !list?.initialPagePending &&
    !list?.loading &&
    !list?.error
      ? list?.nextCursor
      : undefined
  const prefetched = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (
      !projectId ||
      !prefetchCursor ||
      prefetched.current === prefetchCursor ||
      useSidebarStore.getState().collapsedProjects[projectId]
    )
      return
    prefetched.current = prefetchCursor
    void loadSessions(projectId, { append: true })
  }, [prefetchCursor, projectId, loadSessions])

  function moveAction(index: number, direction: -1 | 1) {
    if (!sectionId || !list || list.initialPagePending) return
    // The revealed selection can be many pages away from the loaded rows.
    // A one-step move requires both a known neighbor and a known destination.
    const session = sessions[index]
    const neighbor = sessions[index + direction]
    if (
      !session ||
      !neighbor ||
      session.id === list.revealedId ||
      neighbor.id === list.revealedId
    )
      return
    const before = direction === -1 ? neighbor : sessions[index + 2]
    if (before ? before.id === list.revealedId : list.nextCursor) return
    return () =>
      void changeSidebar({
        type: "move-session",
        sessionId: session.id,
        sectionId,
        ...(before ? { beforeSessionId: before.id } : {}),
      })
  }
  return (
    <>
      <div className="sidebar-session-stack">
        {visibleSessions.map((session, index) => (
          <SidebarSessionRow
            key={session.id}
            session={session}
            layoutKey={layoutKey}
            sectionId={sectionId}
            archived={archived}
            onMoveUp={moveAction(index, -1)}
            onMoveDown={moveAction(index, 1)}
            onSelect={onSelect}
            onDelete={setPendingDelete}
          />
        ))}
        {needsSessionSkeleton(list) && <SidebarSessionSkeleton />}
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
          list &&
          !list.initialPagePending &&
          !list.nextCursor &&
          sectionId !== "pinned" &&
          sessions.length === 0 && (
            <p className="sidebar-list-note sidebar-session-empty">
              {t("No sessions yet")}
            </p>
          )
        )}
      </div>
      {(hasHiddenRows || list?.nextCursor) && (
        <button
          type="button"
          disabled={list?.loading}
          className="sidebar-row sidebar-list-more text-muted-foreground"
          onClick={() => {
            onReveal?.(range + projectRowStep)
            if (!hasHiddenRows) {
              prefetched.current = list?.nextCursor
              void loadSessions(projectId, { ...filter, append: true })
            }
          }}
        >
          {t("Show more")}
        </button>
      )}
      <SidebarSessionDialogs
        pendingDelete={pendingDelete}
        onCloseDelete={() => setPendingDelete(undefined)}
      />
    </>
  )
}
