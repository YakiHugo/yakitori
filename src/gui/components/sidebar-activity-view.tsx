import {
  Archive,
  CheckCheck,
  Cpu,
  Folder,
  RotateCcw,
  SlidersHorizontal,
  X,
} from "lucide-react"
import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react"
import type { ApiProject } from "../../protocol/application.ts"
import type { WorkbenchSession } from "../../protocol/workbench.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { ApiRequestError, getAppRpcClient } from "../lib/rpc-client.ts"
import {
  ACTIVITY_OPTIONS_STATE_KEY,
  type ActivityOptions,
  buildActivitySections,
  collectActivitySessions,
  defaultActivityOptions,
  hasNonDefaultActivityOptions,
  isActivityFiltered,
  matchesActivityFilter,
  readActivityOptions,
  writeActivityOptions,
} from "../lib/sidebar-activity.ts"
import { subscribeClientState } from "../store/client-state-store.ts"
import { useEngineStore } from "../store/engine-store.ts"
import {
  useSessionStore,
  useSidebarStore,
  useUiOverlayStore,
} from "../store/renderer-stores.ts"
import { useSessionReadStore } from "../store/session-read-store.ts"
import {
  allSessionsListKey,
  needsInitialSessionPage,
  type ProjectSessionList,
  sessionListKey,
  sidebarSessionPageSize,
} from "../store/sidebar-store.ts"
import { sweepActivityBar } from "./activity-motion.ts"
import { EngineIcon, resolveEngineIdentity } from "./engine-icon.tsx"
import { attentionReadEntries } from "./session-status.tsx"
import { ActivityArchiveDialog } from "./sidebar-activity-archive.tsx"
import {
  SidebarSessionDialogs,
  SidebarSessionRow,
} from "./sidebar-sessions.tsx"
import { SidebarMenu } from "./sidebar-surfaces.tsx"

function projectNameFor(project: ApiProject): string {
  if (project.name.trim() !== "") return project.name
  const root = project.roots[0]
  if (root === undefined) return project.id
  return root.split("/").filter(Boolean).at(-1) ?? root
}

export function SidebarActivityView() {
  const { t, locale } = useTranslation()
  const apiBase = useSessionStore((state) => state.apiBase)
  const engines = useEngineStore((state) => state.engines)
  const deletingIds = useSidebarStore((state) => state.deletingSessionIds)
  const projects = useSidebarStore((state) => state.projects)
  const sessionsByProject = useSidebarStore((state) => state.sessionsByProject)
  const loadSessions = useSidebarStore((state) => state.loadSessions)
  const readSeqs = useSessionReadStore((state) => state.readSeqs)
  const markManyRead = useSessionReadStore((state) => state.markManyRead)

  const list = sessionsByProject[allSessionsListKey]
  const pinnedList =
    sessionsByProject[sessionListKey(undefined, { sectionId: "pinned" })]
  // Preserve a saved project scope while project/list is loading or unavailable.
  const [options, setOptions] = useState<ActivityOptions>(readActivityOptions)
  useEffect(
    () =>
      subscribeClientState((changedKeys) => {
        if (
          changedKeys !== undefined &&
          !changedKeys.has(ACTIVITY_OPTIONS_STATE_KEY)
        ) {
          return
        }
        setOptions(readActivityOptions())
      }),
    [],
  )
  const [renaming, setRenaming] = useState<WorkbenchSession>()
  const [pendingDelete, setPendingDelete] = useState<WorkbenchSession>()
  const [archiveIds, setArchiveIds] = useState<ReadonlySet<string>>()
  const [readingAll, setReadingAll] = useState(false)
  const reading = useRef(false)
  const [readError, setReadError] = useState<string>()

  const needsAll = needsInitialSessionPage(list)
  useEffect(() => {
    if (needsAll) void loadSessions(undefined)
  }, [needsAll, loadSessions])

  const needsPins = options.showPinned && needsInitialSessionPage(pinnedList)
  useEffect(() => {
    if (needsPins) {
      void loadSessions(undefined, { sectionId: "pinned" })
    }
  }, [needsPins, loadSessions])

  const updateOptions = (next: ActivityOptions) => {
    setOptions(next)
    writeActivityOptions(next)
  }

  const projectNames = new Map(
    projects.map((project) => [project.id, projectNameFor(project)]),
  )
  const sessions = useMemo(
    () => collectActivitySessions(sessionsByProject, deletingIds, readSeqs),
    [sessionsByProject, deletingIds, readSeqs],
  )
  const [activePositions, setActivePositions] = useState<
    ReadonlyMap<string, number>
  >(() => new Map())
  const sections = buildActivitySections({
    sessions,
    activePositions,
    readSeqs,
    options,
    locale,
    t,
  })
  if (sections.activePositions !== activePositions) {
    setActivePositions(sections.activePositions)
  }

  const canMarkAll =
    list !== undefined &&
    !list.initialPagePending &&
    !list.loading &&
    (sections.unreadAllEntries.length > 0 || list.nextCursor !== undefined)
  const markAllRead = async () => {
    if (!canMarkAll || reading.current) return
    reading.current = true
    setReadingAll(true)
    setReadError(undefined)
    try {
      // Read the tail without appending it to the user's visible timeline. Publish
      // the watermarks together so a failed page leaves this action retryable.
      const entries = [...sections.unreadAllEntries]
      let cursor = list.nextCursor
      while (cursor !== undefined) {
        const page = await getAppRpcClient(apiBase).request("workbench/list", {
          limit: sidebarSessionPageSize,
          cursor,
        })
        for (const session of page.sessions) {
          if (
            !session.archived &&
            session.placement !== "side" &&
            !deletingIds.has(session.id) &&
            matchesActivityFilter(session, options)
          ) {
            entries.push(...attentionReadEntries(session, readSeqs))
          }
        }
        cursor = page.nextCursor
      }
      markManyRead(entries)
    } catch (error) {
      if (!(error instanceof ApiRequestError)) throw error
      setReadError(error.message)
    } finally {
      reading.current = false
      setReadingAll(false)
    }
  }

  const markFromShortcut = useEffectEvent((event: KeyboardEvent) => {
    if (!canMarkAll || reading.current) return
    event.preventDefault()
    void markAllRead()
  })
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        !event.shiftKey ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        event.isComposing ||
        event.defaultPrevented ||
        useUiOverlayStore.getState().settingsSection !== undefined ||
        document.querySelector(
          'dialog[open], [role=dialog]:not([popover]), [role=menu]:not([data-closing="true"])',
        ) ||
        (event.target instanceof HTMLElement &&
          event.target.closest("input, textarea, [contenteditable=true]"))
      )
        return
      markFromShortcut(event)
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [])

  const externalEngines = new Map<string, string>()
  for (const engine of engines) {
    if (engine.kind !== "native") externalEngines.set(engine.id, engine.label)
  }
  for (const session of sessions) {
    if ("engineId" in session && !externalEngines.has(session.engineId)) {
      externalEngines.set(session.engineId, session.engineId)
    }
  }

  const archiveCandidates = [...sections.active, ...sections.attention]
  const filterActive = isActivityFiltered(options)
  const optionsModified = hasNonDefaultActivityOptions(options)
  const timelineComplete =
    list !== undefined &&
    !list.initialPagePending &&
    !list.loading &&
    !list.error &&
    list.nextCursor === undefined

  const controls = (
    <div className="sidebar-activity-controls">
      <SidebarMenu
        label={t("Activity view options")}
        triggerTitle={t("Activity view options")}
        triggerClassName="sidebar-icon sidebar-activity-action"
        triggerContent={
          <span className="sidebar-activity-action-icon">
            <SlidersHorizontal size={14} />
            {optionsModified && (
              <span
                className="sidebar-activity-unread-badge"
                aria-hidden="true"
              />
            )}
          </span>
        }
        items={[
          {
            label: t("Active"),
            checked: options.showActive,
            action: () =>
              updateOptions({
                ...options,
                showActive: !options.showActive,
              }),
          },
          {
            label: t("Pinned"),
            checked: options.showPinned,
            action: () =>
              updateOptions({
                ...options,
                showPinned: !options.showPinned,
              }),
          },
          ...(projects.length > 0
            ? [
                {
                  separatorBefore: true,
                  label: t("Project"),
                  icon: <Folder size={15} />,
                  items: [
                    {
                      id: "__all__",
                      label: t("All projects"),
                      checked: options.projectId === undefined,
                      action: () =>
                        updateOptions({
                          ...options,
                          projectId: undefined,
                        }),
                    },
                    ...projects.map((project) => ({
                      id: project.id,
                      label: projectNameFor(project),
                      checked: options.projectId === project.id,
                      action: () =>
                        updateOptions({
                          ...options,
                          projectId: project.id,
                        }),
                    })),
                    {
                      id: "__none__",
                      label: t("No project"),
                      checked: options.projectId === "",
                      action: () =>
                        updateOptions({ ...options, projectId: "" }),
                    },
                  ],
                },
              ]
            : []),
          ...(externalEngines.size > 0
            ? [
                {
                  label: t("Engine"),
                  icon: <Cpu size={15} />,
                  items: [
                    {
                      id: "__all__",
                      label: t("All engines"),
                      checked: options.engineId === undefined,
                      action: () =>
                        updateOptions({
                          ...options,
                          engineId: undefined,
                        }),
                    },
                    {
                      id: "yakitori",
                      label: "Yakitori",
                      checked: options.engineId === "yakitori",
                      action: () =>
                        updateOptions({
                          ...options,
                          engineId: "yakitori",
                        }),
                    },
                    ...[...externalEngines.entries()].map(([id, label]) => ({
                      id,
                      label,
                      checked: options.engineId === id,
                      action: () => updateOptions({ ...options, engineId: id }),
                    })),
                  ],
                },
              ]
            : []),
          ...(optionsModified
            ? [
                {
                  separatorBefore: true,
                  label: t("Restore defaults"),
                  icon: <RotateCcw size={15} />,
                  action: () => updateOptions(defaultActivityOptions),
                },
              ]
            : []),
          {
            separatorBefore: true,
            label: t("Mark all as read"),
            icon: <CheckCheck size={15} />,
            disabled: !canMarkAll || readingAll,
            action: () => void markAllRead(),
          },
          {
            label: t("Archive chats"),
            icon: <Archive size={15} />,
            disabled: !options.showActive || archiveCandidates.length === 0,
            action: () =>
              setArchiveIds(
                new Set(archiveCandidates.map((session) => session.id)),
              ),
          },
        ]}
      >
        {null}
      </SidebarMenu>
    </div>
  )

  const secondaryLabelFor = (session: WorkbenchSession) => {
    if (options.projectId !== undefined) return undefined
    if (session.projectId === undefined) return undefined
    return projectNames.get(session.projectId)
  }

  const showActiveSection =
    options.showActive &&
    (sections.active.length > 0 || sections.attention.length === 0)
  const showAttentionSection =
    options.showActive && sections.attention.length > 0
  const showPinnedSection =
    options.showPinned &&
    (sections.pinned.length > 0 ||
      pinnedList?.loading ||
      pinnedList?.error !== undefined ||
      pinnedList?.nextCursor !== undefined)
  const controlsOnActive = showActiveSection
  const controlsOnAttention = !showActiveSection && showAttentionSection
  const controlsOnPinned =
    !showActiveSection && !showAttentionSection && showPinnedSection
  const controlsOnFirstGroup =
    !showActiveSection && !showAttentionSection && !showPinnedSection

  return (
    <div className="sidebar-activity" data-sidebar-activity-view="true">
      {filterActive && (
        <div className="sidebar-activity-chips">
          {options.projectId !== undefined && (
            <button
              type="button"
              className="sidebar-activity-chip"
              onClick={() =>
                updateOptions({ ...options, projectId: undefined })
              }
            >
              <span className="truncate">
                {options.projectId === ""
                  ? t("No project")
                  : (projectNames.get(options.projectId) ?? options.projectId)}
              </span>
              <X size={11} />
            </button>
          )}
          {options.engineId !== undefined && (
            <button
              type="button"
              className="sidebar-activity-chip"
              onClick={() => updateOptions({ ...options, engineId: undefined })}
            >
              <EngineIcon
                engine={resolveEngineIdentity(options.engineId, engines)}
              />
              <span className="truncate">
                {options.engineId === "yakitori"
                  ? "Yakitori"
                  : (externalEngines.get(options.engineId) ?? options.engineId)}
              </span>
              <X size={11} />
            </button>
          )}
        </div>
      )}

      {readError && (
        <p className="sidebar-list-note" role="alert">
          {readError}
        </p>
      )}
      {showActiveSection && (
        <section
          className="sidebar-activity-group"
          aria-label={t("Active")}
          data-activity-group="active"
        >
          <div className="sidebar-activity-header">
            <span className="text-xs font-medium text-muted-foreground">
              {t("Active")}
            </span>
            {controlsOnActive ? controls : null}
          </div>
          {sections.active.length > 0 ? (
            sections.active.map((session) => (
              <SidebarSessionRow
                key={session.id}
                session={session}
                layoutKey="activity:active"
                draggable={false}
                secondaryLabel={secondaryLabelFor(session)}
                onRename={setRenaming}
                onDelete={setPendingDelete}
              />
            ))
          ) : timelineComplete ? (
            <p className="sidebar-activity-empty">{t("No active sessions")}</p>
          ) : null}
        </section>
      )}

      {showAttentionSection && (
        <section
          className="sidebar-activity-group"
          aria-label={t("Needs attention")}
          data-activity-group="attention"
        >
          <div className="sidebar-activity-header">
            <span className="text-xs font-medium text-muted-foreground">
              {t("Needs attention")}
            </span>
            {controlsOnAttention ? controls : null}
          </div>
          {sections.attention.map((session) => (
            <SidebarSessionRow
              key={session.id}
              session={session}
              layoutKey="activity:attention"
              draggable={false}
              secondaryLabel={secondaryLabelFor(session)}
              onRename={setRenaming}
              onDelete={setPendingDelete}
            />
          ))}
        </section>
      )}

      {showPinnedSection && (
        <section
          className="sidebar-activity-group"
          aria-label={t("Pinned")}
          data-activity-group="pinned"
        >
          <div className="sidebar-activity-header">
            <span className="text-xs font-medium text-muted-foreground">
              {t("Pinned")}
            </span>
            {controlsOnPinned ? controls : null}
          </div>
          {sections.pinned.map((session) => (
            <SidebarSessionRow
              key={session.id}
              session={session}
              layoutKey="activity:pinned"
              sectionId="pinned"
              draggable={false}
              secondaryLabel={secondaryLabelFor(session)}
              onRename={setRenaming}
              onDelete={setPendingDelete}
            />
          ))}
          <ActivityPageControls
            list={pinnedList}
            moreLabel={t("Show more pinned chats")}
            load={(append) =>
              void loadSessions(undefined, { sectionId: "pinned", append })
            }
          />
        </section>
      )}

      {sections.groups.map((group, index) => (
        <section
          key={group.key}
          className="sidebar-activity-group"
          aria-label={group.label}
          data-activity-group={group.key}
        >
          <div className="sidebar-activity-header">
            <span className="text-xs font-medium text-muted-foreground">
              {group.label}
            </span>
            {controlsOnFirstGroup && index === 0 ? controls : null}
          </div>
          {group.sessions.map((session) => (
            <SidebarSessionRow
              key={session.id}
              session={session}
              layoutKey={`activity:${group.key}`}
              draggable={false}
              secondaryLabel={secondaryLabelFor(session)}
              onRename={setRenaming}
              onDelete={setPendingDelete}
            />
          ))}
        </section>
      ))}

      {controlsOnFirstGroup && sections.groups.length === 0 && (
        <div className="sidebar-activity-group">
          <div className="sidebar-activity-header">
            <span className="text-xs font-medium text-muted-foreground">
              {t("Today")}
            </span>
            {controls}
          </div>
          {timelineComplete &&
            (filterActive ? (
              <div className="sidebar-list-note">
                <p>{t("No matching sessions")}</p>
                <button
                  type="button"
                  onClick={() => updateOptions(defaultActivityOptions)}
                >
                  {t("Restore defaults")}
                </button>
              </div>
            ) : (
              <p className="sidebar-activity-empty">{t("No sessions yet")}</p>
            ))}
        </div>
      )}

      <ActivityPageControls
        list={list}
        moreLabel={t("Show more")}
        load={(append) => void loadSessions(undefined, { append })}
      />

      <SidebarSessionDialogs
        renaming={renaming}
        pendingDelete={pendingDelete}
        onCloseRename={() => setRenaming(undefined)}
        onCloseDelete={() => setPendingDelete(undefined)}
      />

      {archiveIds && (
        <ActivityArchiveDialog
          candidates={archiveCandidates.filter((session) =>
            archiveIds.has(session.id),
          )}
          onClose={() => setArchiveIds(undefined)}
        />
      )}
    </div>
  )
}

function ActivityPageControls({
  list,
  moreLabel,
  load,
}: Readonly<{
  list: ProjectSessionList | undefined
  moreLabel: string
  load(append: boolean): void
}>) {
  const { t } = useTranslation()
  if (list?.loading) {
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
  if (list?.error) {
    return (
      <div className="sidebar-list-note">
        <p role="alert">{list.error}</p>
        <button type="button" onClick={() => load(!!list.nextCursor)}>
          {t("Retry")}
        </button>
      </div>
    )
  }
  return list?.nextCursor ? (
    <button
      type="button"
      className="sidebar-row sidebar-list-more text-muted-foreground"
      onClick={() => load(true)}
    >
      {moreLabel}
    </button>
  ) : null
}
