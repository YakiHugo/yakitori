import {
  Files,
  FolderOpen,
  GitCompareArrows,
  Maximize2,
  Minimize2,
  PanelRight,
  SlidersHorizontal,
} from "lucide-react"
import {
  type CSSProperties,
  type ReactNode,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react"
import { flushSync } from "react-dom"
import type { ApiRateLimitBucket } from "../../protocol/application.ts"
import type { EngineEvent } from "../../protocol/engine.ts"
import type { ContextExcerpt } from "../../protocol/input-context.ts"
import { inputContent } from "../../protocol/user-input.ts"
import { connectBrowserViewRequests } from "../browser-view-requests.ts"
import { useSessionRead } from "../hooks/use-session-read.ts"
import { useSideChatHistory } from "../hooks/use-side-chat-history.ts"
import { useUsageResetRefresh } from "../hooks/use-usage-reset-refresh.ts"
import { useWorkspaceGitStatus } from "../hooks/use-workspace-git-status.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { getAppRpcClient } from "../lib/rpc-client.ts"
import {
  ENGINE_USAGE_REFRESH_MS,
  type UsageTarget,
  usageTargetKey,
} from "../lib/subscription-usage.ts"
import { isUnmodifiedEscape } from "../lib/escape-key.ts"
import {
  mainConversationMinWidth,
  sidebarIsDrawer,
  workspaceDockMinWidth,
  workspaceMinWidth,
} from "../lib/workbench-layout.ts"
import {
  getClientState,
  setClientState,
  subscribeClientState,
} from "../store/client-state-store.ts"
import { selectEngineSession, useEngineStore } from "../store/engine-store.ts"
import {
  useProvidersStore,
  useSessionStore,
  useSidebarStore,
  useUiOverlayStore,
} from "../store/renderer-stores.ts"
import { selectCurrentThreadId } from "../store/session-state.ts"
import {
  selectWorkspacePresentation,
  useWorkspaceStore,
  type WorkspaceTab,
} from "../store/workspace-store.ts"
import { BrowserPanel } from "./browser-panel.tsx"
import { ComputerPanel } from "./computer-panel.tsx"
import {
  type ContextSourceNavigation,
  type ExcerptHighlight,
  ExcerptSourceLayer,
  findContextSource,
  messageExcerptOwner,
  requestExcerptEdit,
  revealContextSourceEvent,
} from "./excerpt-source.tsx"
import { DiscardFileDialog } from "./file-editor.tsx"
import { SelectionActions } from "./selection-actions.tsx"
import { GoalPanel } from "./session-goal.tsx"
import { SideChatPanel } from "./side-chat-panel.tsx"
import { SidebarFrame } from "./sidebar-frame.tsx"
import { SubagentsWorkspace } from "./subagents-workspace.tsx"
import { WindowChrome } from "./window-chrome.tsx"
import { WorkspaceChangeSummary } from "./workspace-change-summary.tsx"
import { WorkspaceChanges } from "./workspace-changes.tsx"
import { WorkspaceFilePreview, WorkspaceFiles } from "./workspace-files.tsx"
import { WorkspaceLauncher } from "./workspace-launcher.tsx"
import { WorkspaceTabStrip } from "./workspace-tab-strip.tsx"
import { workspaceTabPresentation } from "./workspace-views.ts"

const emptyLauncher: WorkspaceTab = {
  id: "workspace-launcher",
  kind: "launcher",
}

const USAGE_STEP_REFRESH_MS = 30_000
const USAGE_COMPLETION_COOLDOWN_MS = 15_000
const USAGE_FOCUS_STALE_MS = 2 * 60_000
const EMPTY_USAGE_BUCKETS: readonly ApiRateLimitBucket[] = []

function isEngineStepEvent(event: EngineEvent | undefined): boolean {
  if (!event) return false
  if (event.type === "turn.usage") return true
  if (event.type !== "session.update" || event.replayed) return false
  const kind = event.update.sessionUpdate
  if (kind === "usage_update" || kind === "tool_call") return true
  return (
    kind === "tool_call_update" &&
    (event.update.status === "completed" || event.update.status === "failed")
  )
}

function readSavedSidebarOpen(): boolean {
  return getClientState("sidebarOpen") !== "false"
}

function readSavedWorkspaceSplit(): number | undefined {
  const saved = Number(getClientState("workspaceSplit"))
  return saved > 0 && saved < 1 ? saved : undefined
}

export function WorkspaceFrame({
  children,
  heading,
  sessionActions,
  usageTarget,
}: Readonly<{
  children: ReactNode
  heading?: ReactNode
  sessionActions?: ReactNode
  usageTarget?: UsageTarget | undefined
}>) {
  const { t } = useTranslation()
  const [dockedSidebarOpen, setDockedSidebarOpenState] = useState(
    readSavedSidebarOpen,
  )
  const setDockedSidebarOpen = (next: boolean | ((value: boolean) => boolean)) => {
    setDockedSidebarOpenState((previous) => {
      const resolved = typeof next === "function" ? next(previous) : next
      setClientState("sidebarOpen", String(resolved))
      return resolved
    })
  }
  const [sidebarDrawerOpen, setSidebarDrawerOpen] = useState(false)
  const presentation = useWorkspaceStore(selectWorkspacePresentation)
  const { open: workspaceOpen, expanded, activeId } = presentation
  const setOpen = useWorkspaceStore((state) => state.setOpen)
  const tabs = useWorkspaceStore((state) => state.tabs)
  const apiBase = useSessionStore((state) => state.apiBase)
  const nativeSessionId = useSessionStore((state) => state.selection.sessionId)
  const nativeThreadId = useSessionStore(selectCurrentThreadId)
  const nativeActiveTurnId = useSessionStore(
    (state) => state.execution.activeTurnId,
  )
  const nativeContextTokens = useSessionStore(
    (state) => state.execution.contextTokens,
  )
  const sessionThreadIds = useSessionStore((state) => state.sessionThreadIds)
  const externalEngine = useEngineStore((state) => state.engineId)
  const externalSessionId = useEngineStore((state) => state.sessionId)
  const accounts = useProvidersStore((state) => state.accounts)
  const engines = useEngineStore((state) => state.engines)
  const readTargetUsage = useProvidersStore((state) => state.readTargetUsage)
  const lastNativeStepRef = useRef<{
    sessionId: string | undefined
    contextTokens: typeof nativeContextTokens
  }>({ sessionId: nativeSessionId, contextTokens: nativeContextTokens })
  const resolvedUsageTarget =
    usageTarget?.kind === "account"
      ? accounts.some((account) => account.name === usageTarget.id)
        ? usageTarget
        : undefined
      : usageTarget?.kind === "engine"
        ? engines.some(
            (engine) =>
              engine.id === usageTarget.id &&
              engine.kind === "acp" &&
              engine.available,
          )
          ? usageTarget
          : undefined
        : undefined
  const activeUsageKind = resolvedUsageTarget?.kind
  const activeUsageId = resolvedUsageTarget?.id
  const activeUsageKey = resolvedUsageTarget
    ? usageTargetKey(resolvedUsageTarget)
    : undefined
  const activeUsageState = useProvidersStore((state) =>
    activeUsageKey ? state.usageByTarget[activeUsageKey] : undefined,
  )
  const activeUsageBuckets =
    activeUsageState?.subscription?.usage.status === "available"
      ? activeUsageState.subscription.usage.buckets
      : EMPTY_USAGE_BUCKETS
  const activeUsageNeedsSignIn =
    resolvedUsageTarget?.kind === "account"
      ? accounts.find((account) => account.name === resolvedUsageTarget.id)
          ?.availability === "requires_login"
      : resolvedUsageTarget?.kind === "engine"
        ? engines.find((engine) => engine.id === resolvedUsageTarget.id)
            ?.requiresSignIn === true
        : false

  useUsageResetRefresh({
    enabled: Boolean(apiBase) && !activeUsageNeedsSignIn,
    target: resolvedUsageTarget,
    buckets: activeUsageBuckets,
    updatedAt: activeUsageState?.updatedAt,
  })

  // Keep proactive warming and completion refresh mounted even while the
  // sidebar is collapsed or in a narrow drawer viewport.
  useEffect(() => {
    if (!apiBase || !activeUsageKind || !activeUsageId || activeUsageNeedsSignIn)
      return
    void readTargetUsage(
      { kind: activeUsageKind, id: activeUsageId },
      {
        staleMs:
          activeUsageKind === "engine" ? ENGINE_USAGE_REFRESH_MS : 60_000,
      },
    )
  }, [
    apiBase,
    activeUsageKind,
    activeUsageId,
    activeUsageNeedsSignIn,
    readTargetUsage,
  ])

  // Refresh during long native turns on per-step context.tokens updates,
  // throttled to align with the 30s server cache TTL.
  useEffect(() => {
    const previous = lastNativeStepRef.current
    const stepAdvanced =
      previous.sessionId === nativeSessionId &&
      nativeContextTokens !== undefined &&
      previous.contextTokens !== nativeContextTokens
    lastNativeStepRef.current = {
      sessionId: nativeSessionId,
      contextTokens: nativeContextTokens,
    }
    if (
      !stepAdvanced ||
      !apiBase ||
      activeUsageKind !== "account" ||
      !activeUsageId ||
      activeUsageNeedsSignIn ||
      nativeActiveTurnId === undefined
    )
      return
    void readTargetUsage(
      { kind: "account", id: activeUsageId },
      {
        staleMs: USAGE_STEP_REFRESH_MS,
        minAttemptIntervalMs: USAGE_STEP_REFRESH_MS,
      },
    )
  }, [
    apiBase,
    activeUsageKind,
    activeUsageId,
    activeUsageNeedsSignIn,
    nativeSessionId,
    nativeActiveTurnId,
    nativeContextTokens,
    readTargetUsage,
  ])

  // Refresh during long external ACP turns, throttled to the 5-minute engine
  // cadence so heavyweight CLI probes (such as `agy`) aren't spawned every 30s.
  useEffect(() => {
    if (
      !apiBase ||
      activeUsageKind !== "engine" ||
      !activeUsageId ||
      activeUsageNeedsSignIn ||
      !externalSessionId
    )
      return
    const client = getAppRpcClient(apiBase)
    return client.subscribeToEngineEvents((change) => {
      if (change.sessionId !== externalSessionId) return
      if (!isEngineStepEvent(change.event?.event)) return
      void readTargetUsage(
        { kind: "engine", id: activeUsageId },
        {
          staleMs: ENGINE_USAGE_REFRESH_MS,
          minAttemptIntervalMs: ENGINE_USAGE_REFRESH_MS,
        },
      )
    })
  }, [
    apiBase,
    activeUsageKind,
    activeUsageId,
    activeUsageNeedsSignIn,
    externalSessionId,
    readTargetUsage,
  ])

  useEffect(() => {
    if (!apiBase || !activeUsageKind || !activeUsageId || activeUsageNeedsSignIn)
      return
    const client = getAppRpcClient(apiBase)
    return client.subscribeToCompletions((event) => {
      const matches =
        activeUsageKind === "engine"
          ? event.engineId === activeUsageId
          : event.engineId === undefined &&
            (nativeSessionId === undefined ||
              event.sessionId === nativeSessionId)
      if (!matches) return
      void readTargetUsage(
        { kind: activeUsageKind, id: activeUsageId },
        activeUsageKind === "engine"
          ? {
              staleMs: ENGINE_USAGE_REFRESH_MS,
              minAttemptIntervalMs: ENGINE_USAGE_REFRESH_MS,
            }
          : {
              force: true,
              minAttemptIntervalMs: USAGE_COMPLETION_COOLDOWN_MS,
            },
      )
    })
  }, [
    apiBase,
    activeUsageKind,
    activeUsageId,
    activeUsageNeedsSignIn,
    nativeSessionId,
    readTargetUsage,
  ])

  // Re-sync after returning to the window (long idle, external CLI usage, or
  // expired bucket reset window).
  useEffect(() => {
    if (!apiBase || !activeUsageKind || !activeUsageId || activeUsageNeedsSignIn)
      return
    const refreshOnReturn = () => {
      if (document.visibilityState === "hidden") return
      void readTargetUsage(
        { kind: activeUsageKind, id: activeUsageId },
        {
          staleMs:
            activeUsageKind === "engine"
              ? ENGINE_USAGE_REFRESH_MS
              : USAGE_FOCUS_STALE_MS,
          minAttemptIntervalMs: USAGE_COMPLETION_COOLDOWN_MS,
        },
      )
    }
    window.addEventListener("focus", refreshOnReturn)
    document.addEventListener("visibilitychange", refreshOnReturn)
    return () => {
      window.removeEventListener("focus", refreshOnReturn)
      document.removeEventListener("visibilitychange", refreshOnReturn)
    }
  }, [
    apiBase,
    activeUsageKind,
    activeUsageId,
    activeUsageNeedsSignIn,
    readTargetUsage,
  ])
  const externalThreadId = useEngineStore((state) => state.threadId)
  const externalDraftExcerpts = useEngineStore(
    (state) => state.draft.references,
  )
  const externalEntries = useEngineStore(
    (state) => state.view?.executionView.entries,
  )
  const [returnExcerpt, setReturnExcerpt] = useState<ExcerptHighlight>()
  const externalCwd = useEngineStore(
    (state) =>
      (state.snapshot?.session.id === state.sessionId
        ? state.snapshot?.session.cwd
        : undefined) ??
      state.sessions.find((session) => session.id === state.sessionId)?.cwd,
  )
  const externalProjectId = useEngineStore(
    (state) =>
      (state.snapshot?.session.id === state.sessionId
        ? state.snapshot?.session.projectId
        : undefined) ??
      state.sessions.find((session) => session.id === state.sessionId)
        ?.projectId,
  )
  const draftProjectId = useEngineStore((state) => state.draftProjectId)
  const draftCwd = useEngineStore((state) => state.draftCwd)
  const acceptsMainExcerpts = useEngineStore(
    (state) =>
      !state.engineId ||
      (state.view?.chrome.prompt?.embeddedContext ??
        state.engines.find((engine) => engine.id === state.engineId)
          ?.capabilities.prompt?.embeddedContext) === true,
  )
  const external = externalEngine !== undefined
  const settingsOpen = useUiOverlayStore(
    (state) => state.settingsSection !== undefined,
  )
  const open = workspaceOpen && !settingsOpen
  const toggleWorkspace = useEffectEvent(() => setOpen(!open))
  const selectedSession = useSessionStore((state) => state.selectedSession)
  const projects = useSidebarStore((state) => state.projects)
  const currentProject = useSidebarStore((state) => state.currentProject)
  const nativeProject =
    nativeSessionId === undefined
      ? currentProject
      : selectedSession?.id === nativeSessionId
        ? selectedSession.projectId
        : undefined
  const projectId = external
    ? externalSessionId === undefined
      ? draftProjectId
      : externalProjectId
    : nativeProject
  const projectName = projects.find((project) => project.id === projectId)?.name
  const sessionId = external
    ? (externalSessionId ??
      `engine-draft:${externalEngine}:${draftProjectId ?? ""}`)
    : nativeSessionId
  const workspaceSessionId = external ? sessionId : nativeThreadId
  const isActiveTab = (tab: WorkspaceTab) =>
    open && tab.workspaceSessionId === workspaceSessionId && activeId === tab.id
  const visibleTabs = tabs.filter(
    (tab) =>
      tab.workspaceSessionId === workspaceSessionId &&
      (!external || tab.kind !== "goal"),
  )
  const activeGoal = visibleTabs.find(
    (tab) => open && tab.kind === "goal" && tab.id === activeId,
  )
  const contentTabs = tabs.filter((tab) => tab.kind !== "launcher")
  const newTab = visibleTabs.find((tab) => tab.kind === "launcher")
  const launcher =
    newTab ?? (activeId === undefined ? emptyLauncher : undefined)
  const selectedTabId = activeId ?? launcher?.id ?? emptyLauncher.id
  const sessionIdForTab = (tab: WorkspaceTab) => {
    const owner = tab.workspaceSessionId
    if (owner === undefined) return undefined
    if (owner === workspaceSessionId) return sessionId
    return (
      Object.entries(sessionThreadIds).find(
        ([, threadId]) => threadId === owner,
      )?.[0] ?? owner
    )
  }
  const activeFile = visibleTabs.find(
    (tab): tab is Extract<WorkspaceTab, { kind: "file" }> =>
      tab.id === activeId && tab.kind === "file",
  )
  const addTab = useWorkspaceStore((state) => state.addTab)
  const activate = useWorkspaceStore((state) => state.activate)
  const closeTab = useWorkspaceStore((state) => state.closeTab)
  const openFile = useWorkspaceStore((state) => state.openFile)
  const askInSideChat = useWorkspaceStore((state) => state.askInSideChat)
  const selectionRevision = useSessionStore(
    (state) => state.sessionSelectionIntentRevision,
  )
  const excerpts = useSessionStore((state) => state.promptExcerpts)
  const addPromptExcerpt = useSessionStore((state) => state.addPromptExcerpt)
  const shell = useRef<HTMLDivElement>(null)
  const sidebarToggle = useRef<HTMLButtonElement>(null)
  const [updateSlot, setUpdateSlot] = useState<HTMLSpanElement | null>(null)
  const workspaceToggle = useRef<HTMLButtonElement>(null)
  const launcherInput = useRef<HTMLInputElement>(null)
  const [shellWidth, setShellWidth] = useState(() => window.innerWidth)
  const [sidebarWidth, setSidebarWidth] = useState(275)
  const sidebarOverlay = sidebarIsDrawer(shellWidth, workspaceOpen && !expanded)
  const sidebarOpen = sidebarOverlay ? sidebarDrawerOpen : dockedSidebarOpen
  const setSidebarOpen = sidebarOverlay
    ? setSidebarDrawerOpen
    : setDockedSidebarOpen
  const workspaceOverlay = shellWidth < workspaceDockMinWidth
  const available = Math.max(
    1,
    shellWidth - (sidebarOpen && !sidebarOverlay ? sidebarWidth : 0),
  )
  const [widthRatio, setWidthRatio] = useState<number | undefined>(
    readSavedWorkspaceSplit,
  )
  const minimumWidth = Math.min(workspaceMinWidth, available)
  const maximumWidth = Math.max(minimumWidth, available - mainConversationMinWidth)
  const defaultWidth = Math.min(
    maximumWidth,
    Math.max(minimumWidth, Math.min(440, available * 0.38)),
  )
  const width = Math.round(
    Math.min(
      maximumWidth,
      Math.max(
        minimumWidth,
        widthRatio === undefined ? defaultWidth : widthRatio * available,
      ),
    ),
  )
  const setWidth = (value: number) => {
    if (minimumWidth === maximumWidth) return
    setWidthRatio(Math.min(maximumWidth, Math.max(minimumWidth, value)) / available)
  }
  const [closingFile, setClosingFile] =
    useState<Extract<WorkspaceTab, { kind: "file" }>>()
  const [resizing, setResizing] = useState(false)
  const [overviewOpen, setOverviewOpen] = useState(false)
  const overviewTrigger = useRef<HTMLButtonElement>(null)
  const overview = useRef<HTMLElement>(null)
  const nativeCwd =
    nativeSessionId === undefined
      ? projects.find((project) => project.id === currentProject)?.roots[0]
      : selectedSession?.id === nativeSessionId
        ? selectedSession.workingDirectory
        : undefined
  const cwd = external
    ? externalSessionId === undefined
      ? draftCwd
      : externalCwd
    : nativeCwd
  const sourceSessionId = external ? externalSessionId : nativeSessionId
  const history = useSideChatHistory(apiBase, sourceSessionId, externalEngine)
  const sideOrigin = () => {
    const parent = external ? useEngineStore.getState().snapshot : undefined
    return {
      ...(externalEngine ? { engineId: externalEngine } : {}),
      ...(cwd ? { cwd } : {}),
      ...(projectId ? { projectId } : {}),
      ...(parent && parent.session.id === sourceSessionId
        ? { throughSeq: parent.events.at(-1)?.seq ?? 0 }
        : {}),
    }
  }
  const openSide = () => addTab("chat", sourceSessionId, sideOrigin())
  const openSideEvent = useEffectEvent(openSide)
  const mainVisible = !(open && expanded)
  useSessionRead(mainVisible)
  const canOpenOverview = Boolean(cwd) && !settingsOpen && mainVisible
  const showOverview = overviewOpen && canOpenOverview
  const overviewGit = useWorkspaceGitStatus({
    cwd,
    apiBase,
    active: showOverview,
  })
  const addToMain = (excerpt: ContextExcerpt) => {
    useWorkspaceStore.getState().setExpanded(false)
    if (workspaceOverlay) setOpen(false)
    if (externalSessionId !== undefined)
      useEngineStore.setState(({ draft }) => ({
        draft: inputContent(draft, [...(draft.references ?? []), excerpt]),
      }))
    else addPromptExcerpt(excerpt)
  }
  const focusSelectedTab = () => {
    const workspace = selectWorkspacePresentation(useWorkspaceStore.getState())
    if (!workspace.open) {
      workspaceToggle.current?.focus()
      return
    }
    document
      .getElementById(`workspace-tab-${workspace.activeId ?? emptyLauncher.id}`)
      ?.focus()
  }
  const openFromLauncher = (openView: () => void) => {
    flushSync(() => {
      openView()
      if (newTab) closeTab(newTab.id)
    })
    focusSelectedTab()
  }
  const requestClose = (tab: WorkspaceTab) => {
    if (tab === emptyLauncher) {
      flushSync(() => {
        useWorkspaceStore.getState().setExpanded(false)
        setOpen(false)
      })
      workspaceToggle.current?.focus()
      return
    }
    if (tab.kind === "file" && tab.dirty) {
      setClosingFile(tab)
      return
    }
    flushSync(() => closeTab(tab.id))
    if (tab === activeGoal) {
      const trigger =
        shell.current?.querySelector<HTMLElement>("[data-goal-trigger]") ??
        shell.current?.querySelector<HTMLElement>(
          '.workspace-main [data-composer-surface] [role="textbox"][contenteditable="true"]',
        )
      if (trigger) {
        trigger.focus({ preventScroll: true })
        return
      }
    }
    focusSelectedTab()
  }
  const projectOverviewTrigger = canOpenOverview ? (
    <button
      ref={overviewTrigger}
      type="button"
      className="sidebar-icon workspace-overview-trigger"
      aria-label={
        overviewOpen ? t("Hide project overview") : t("Show project overview")
      }
      aria-expanded={overviewOpen}
      aria-controls={overviewOpen ? "workspace-project-overview" : undefined}
      title={
        overviewOpen ? t("Hide project overview") : t("Show project overview")
      }
      onClick={() => {
        if (!overviewOpen && open && workspaceOverlay) setOpen(false)
        setOverviewOpen(!overviewOpen)
      }}
    >
      <SlidersHorizontal size={16} />
    </button>
  ) : null

  useEffect(() => {
    const reveal = (event: Event) => {
      const { source, options, backlink } = (
        event as CustomEvent<ContextSourceNavigation>
      ).detail
      const workspace = useWorkspaceStore.getState()
      if (source.kind === "file")
        workspace.openFile(
          source.path,
          cwd ?? (source.path.slice(0, source.path.lastIndexOf("/")) || "/"),
        )
      else if (source.kind === "browser") workspace.openBrowser(source.url)
      else {
        const element = findContextSource(source, true)
        const tabId = element?.closest<HTMLElement>("[data-side-chat-id]")
          ?.dataset.sideChatId
        const tab = workspace.tabs.find(
          (tab) =>
            tab.id === tabId && tab.workspaceSessionId === workspace.sessionId,
        )
        if (tab) {
          workspace.activate(tab.id)
          requestAnimationFrame(() => element?.scrollIntoView(options))
        } else if (external) {
          const state = useEngineStore.getState()
          const origin = state.snapshot?.session
          const target =
            state.sessions.find(({ id }) => id === source.sessionId) ??
            (origin?.parentSessionId === source.sessionId
              ? { ...origin, id: source.sessionId }
              : undefined)
          if (!origin || !target || target.id === origin.id) return
          if (backlink)
            setReturnExcerpt({
              ...backlink,
              onActivate: () => {
                void selectEngineSession(origin).then(() => {
                  requestAnimationFrame(() =>
                    requestExcerptEdit({
                      ownerId: backlink.ownerId,
                      excerptId: backlink.excerpt.id,
                    }),
                  )
                })
              },
            })
          void selectEngineSession(target).then(() => {
            requestAnimationFrame(() =>
              findContextSource(source)?.scrollIntoView(options),
            )
          })
        }
      }
    }
    window.addEventListener(revealContextSourceEvent, reveal)
    return () => window.removeEventListener(revealContextSourceEvent, reveal)
  }, [external, cwd])

  useLayoutEffect(() => {
    const workspace = useWorkspaceStore.getState()
    workspace.setSession(workspaceSessionId)
    // A side promoted in another window may now open as the main conversation.
    // Leave its sole native stream subscription to the foreground reader.
    if (sourceSessionId) {
      for (const tab of workspace.tabs) {
        if (tab.kind === "chat" && tab.sessionId === sourceSessionId)
          workspace.closeTab(tab.id)
      }
    }
  }, [workspaceSessionId, sourceSessionId])

  useLayoutEffect(() => {
    const element = shell.current
    if (!element) return
    const sidebar = element.querySelector(".sidebar-frame")
    const update = () => {
      const bounds = element.getBoundingClientRect()
      if (bounds.width > 0) setShellWidth(bounds.width)
      setSidebarWidth(sidebar?.getBoundingClientRect().width ?? 0)
    }
    const observer = new ResizeObserver(update)
    observer.observe(element)
    if (sidebar) observer.observe(sidebar)
    update()
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    return subscribeClientState((changedKeys) => {
      if (changedKeys === undefined || changedKeys.has("sidebarOpen")) {
        setDockedSidebarOpenState(readSavedSidebarOpen())
      }
      if (
        !resizing &&
        (changedKeys === undefined || changedKeys.has("workspaceSplit"))
      ) {
        setWidthRatio(readSavedWorkspaceSplit())
      }
    })
  }, [resizing])

  useEffect(() => {
    if (!resizing && widthRatio !== undefined)
      setClientState("workspaceSplit", String(widthRatio))
  }, [widthRatio, resizing])
  useEffect(() => {
    if (!canOpenOverview) setOverviewOpen(false)
  }, [canOpenOverview])
  useEffect(() => {
    if (!sidebarOverlay || settingsOpen) setSidebarDrawerOpen(false)
  }, [sidebarOverlay, settingsOpen])
  // A transient popover must not reappear in a different conversation.
  // biome-ignore lint/correctness/useExhaustiveDependencies: changing sessions closes the popover without being read by the effect.
  useEffect(() => {
    setOverviewOpen(false)
  }, [workspaceSessionId])

  useEffect(() => {
    if (!showOverview) return
    overview.current?.focus()
    const inside = (target: EventTarget | null) =>
      target instanceof Node &&
      (overview.current?.contains(target) ||
        overviewTrigger.current?.contains(target))
    const dismissOutside = (event: Event) => {
      if (!inside(event.target)) setOverviewOpen(false)
    }
    const dismissEscape = (event: KeyboardEvent) => {
      if (!isUnmodifiedEscape(event)) return
      event.preventDefault()
      event.stopPropagation()
      setOverviewOpen(false)
      overviewTrigger.current?.focus()
    }
    document.addEventListener("pointerdown", dismissOutside)
    document.addEventListener("focusin", dismissOutside)
    document.addEventListener("keydown", dismissEscape)
    return () => {
      document.removeEventListener("pointerdown", dismissOutside)
      document.removeEventListener("focusin", dismissOutside)
      document.removeEventListener("keydown", dismissEscape)
    }
  }, [showOverview])

  useEffect(() => {
    const bridge = window.yakitoriDesktop?.browser
    if (!bridge) return
    return connectBrowserViewRequests(bridge)
  }, [])
  useEffect(() => {
    return window.yakitoriDesktop?.browser?.onShortcut((action) => {
      if (useUiOverlayStore.getState().settingsSection !== undefined) return
      if (action === "toggle-workspace") toggleWorkspace()
      else if (action === "new-side-chat") openSideEvent()
      else
        addTab(
          action === "new-browser"
            ? "browser"
            : action === "open-files"
              ? "files"
              : "chat",
          sessionId,
        )
    })
  }, [addTab, sessionId])
  const dismissTopLayer = useEffectEvent((event: KeyboardEvent) => {
    if (
      !isUnmodifiedEscape(event) ||
      document.querySelector("[popover]:popover-open")
    )
      return
    if (sidebarOverlay && sidebarDrawerOpen) {
      event.preventDefault()
      setSidebarDrawerOpen(false)
      sidebarToggle.current?.focus()
    } else if (activeGoal) {
      event.preventDefault()
      requestClose(activeGoal)
    } else if (open && !expanded && workspaceOverlay) {
      event.preventDefault()
      setOpen(false)
      workspaceToggle.current?.focus()
    }
  })
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        useUiOverlayStore.getState().settingsSection !== undefined ||
        document.querySelector("dialog[open]") ||
        event.isComposing
      )
        return
      if (
        (event.metaKey || event.ctrlKey) &&
        event.shiftKey &&
        !event.altKey &&
        event.key.toLowerCase() === "b" &&
        !event.isComposing &&
        !document.querySelector("dialog[open]")
      ) {
        event.preventDefault()
        toggleWorkspace()
      }
      if ((event.metaKey || event.ctrlKey) && !event.shiftKey) {
        const key = event.key.toLowerCase()
        if (key === "t" && !event.altKey) {
          event.preventDefault()
          addTab("browser")
        }
        if (key === "p" && !event.altKey) {
          event.preventDefault()
          addTab("files")
        }
        if (key === "s" && event.altKey) {
          event.preventDefault()
          openSideEvent()
        }
      }
      dismissTopLayer(event)
    }
    window.addEventListener("keydown", keydown)
    return () => window.removeEventListener("keydown", keydown)
  }, [addTab])

  return (
    <div
      className="window-shell"
      data-sidebar-overlay={sidebarOverlay}
      style={
        {
          "--main-conversation-min-width": `${mainConversationMinWidth}px`,
          "--workspace-min-width": `${workspaceMinWidth}px`,
          "--workspace-width": `${width}px`,
        } as CSSProperties
      }
    >
      <WindowChrome
        usageTarget={usageTarget}
        updateSlot={sidebarOpen && !settingsOpen ? updateSlot : null}
        sidebarToggle={sidebarToggle}
        sidebarOpen={sidebarOpen}
        onToggleSidebar={() => setSidebarOpen(!sidebarOpen)}
        heading={
          <>
            {heading}
            {mainVisible &&
              !settingsOpen &&
              (sessionActions || projectOverviewTrigger) && (
                <div className="window-session-actions">
                  {sessionActions}
                  {projectOverviewTrigger}
                </div>
              )}
          </>
        }
        workspaceToolbar={
          !settingsOpen && (
            <div
              className="workspace-header"
              data-open={open}
              data-expanded={open && expanded}
              data-overlay={workspaceOverlay}
            >
              {open && (
                <>
                  <WorkspaceTabStrip
                    sideChats={history.chats}
                    onManageChat={history.manage}
                    tabs={
                      launcher === emptyLauncher
                        ? [...visibleTabs, launcher]
                        : visibleTabs
                    }
                    activeId={selectedTabId}
                    onActivate={(id) => {
                      if (id !== emptyLauncher.id) activate(id)
                    }}
                    onClose={requestClose}
                    onNewTab={() => {
                      if (launcher !== emptyLauncher)
                        flushSync(() => addTab("launcher"))
                      launcherInput.current?.focus()
                    }}
                  />
                  <button
                    type="button"
                    className="sidebar-icon"
                    aria-label={
                      expanded
                        ? t("Restore workspace size")
                        : t("Expand workspace")
                    }
                    title={
                      expanded
                        ? t("Restore split")
                        : t("Fill view with content · Option-click for Chat")
                    }
                    onClick={(event) => {
                      if (event.altKey) {
                        useWorkspaceStore.getState().setExpanded(false)
                        setOpen(false)
                      } else useWorkspaceStore.getState().setExpanded(!expanded)
                    }}
                  >
                    {expanded ? (
                      <Minimize2 size={15} />
                    ) : (
                      <Maximize2 size={15} />
                    )}
                  </button>
                </>
              )}
              <button
                ref={workspaceToggle}
                type="button"
                className="sidebar-icon workspace-toggle"
                aria-label={open ? t("Hide workspace") : t("Show workspace")}
                aria-expanded={open}
                aria-controls="workspace-panel"
                title={
                  open ? t("Hide workspace (⌘⇧B)") : t("Show workspace (⌘⇧B)")
                }
                onClick={() => setOpen(!open)}
              >
                <PanelRight size={16} />
              </button>
            </div>
          )
        }
      />
      <div
        ref={shell}
        className="app-shell workspace-shell flex min-h-0 flex-1 text-foreground"
        data-settings-open={settingsOpen}
        data-main-hidden={!mainVisible}
        data-workspace-open={open}
        data-workspace-expanded={open && expanded}
        data-workspace-docked={workspaceOpen && !expanded && !workspaceOverlay}
      >
        <SidebarFrame
          open={sidebarOpen}
          setOpen={setSidebarOpen}
          usageTarget={usageTarget}
          updateSlot={setUpdateSlot}
        />
        <div className="workspace-main">
          {children}
          {showOverview && cwd && (
            <aside
              ref={overview}
              id="workspace-project-overview"
              className="workspace-overview"
              role="dialog"
              aria-label={t("Project overview")}
              tabIndex={-1}
            >
              <div className="workspace-project-card">
                <div className="workspace-project-heading">
                  <span className="workspace-project-name" title={cwd}>
                    {projectName ||
                      cwd.split(/[\\/]/).filter(Boolean).at(-1) ||
                      cwd}
                  </span>
                  <button
                    type="button"
                    className="sidebar-icon"
                    aria-label={t("Open project files")}
                    title={t("Open project files")}
                    onClick={() => {
                      setOverviewOpen(false)
                      addTab("files", sessionId)
                    }}
                  >
                    <FolderOpen size={16} />
                  </button>
                </div>
                <div className="workspace-project-body">
                  <button
                    type="button"
                    className="workspace-project-changes"
                    onClick={() => {
                      setOverviewOpen(false)
                      addTab("changes", sessionId)
                    }}
                  >
                    <GitCompareArrows size={18} />
                    <span>{t("Changes")}</span>
                  </button>
                  {overviewGit.status?.branch ? (
                    <p className="workspace-project-branch">
                      {overviewGit.status.branch}
                    </p>
                  ) : null}
                  {overviewGit.error ? (
                    <div className="workspace-project-status" role="alert">
                      <p>{overviewGit.error}</p>
                      <button type="button" onClick={overviewGit.refresh}>
                        {t("Retry")}
                      </button>
                    </div>
                  ) : overviewGit.loading && !overviewGit.status ? (
                    <p className="workspace-project-status" role="status">
                      {t("Loading changes…")}
                    </p>
                  ) : overviewGit.status ? (
                    <WorkspaceChangeSummary
                      status={overviewGit.status}
                      onReview={(path, staged) => {
                        setOverviewOpen(false)
                        useWorkspaceStore.getState().openChanges(path, staged)
                      }}
                    />
                  ) : null}
                </div>
              </div>
            </aside>
          )}
        </div>
        <aside
          id="workspace-panel"
          aria-label={t("Workspace")}
          aria-hidden={!open}
          inert={!open}
          className="workspace-frame"
          data-resizing={resizing}
          data-open={open}
          data-expanded={expanded}
          data-overlay={workspaceOverlay}
        >
          <hr
            tabIndex={0}
            aria-label={t("Workspace width")}
            aria-orientation="vertical"
            aria-valuemin={minimumWidth}
            aria-valuemax={maximumWidth}
            aria-valuenow={width}
            className="workspace-resize"
            onDoubleClick={() => setWidth(defaultWidth)}
            onKeyDown={(event) => {
              if (event.key !== "ArrowLeft" && event.key !== "ArrowRight")
                return
              event.preventDefault()
              setWidth(width + (event.key === "ArrowLeft" ? 16 : -16))
            }}
            onPointerDown={(event) => {
              if (event.button !== 0) return
              event.currentTarget.setPointerCapture(event.pointerId)
              setResizing(true)
            }}
            onPointerMove={(event) => {
              if (!event.currentTarget.hasPointerCapture(event.pointerId))
                return
              setWidth(window.innerWidth - event.clientX)
            }}
            onPointerUp={(event) => {
              if (event.currentTarget.hasPointerCapture(event.pointerId))
                event.currentTarget.releasePointerCapture(event.pointerId)
              setResizing(false)
            }}
            onLostPointerCapture={() => setResizing(false)}
          />
          {history.error && open && (
            <p role="alert" className="px-4 py-2 text-xs text-destructive">
              {history.error}
            </p>
          )}
          <div className="workspace-body">
            {contentTabs.map((tab) => (
              <div
                key={`${apiBase}:${tab.id}`}
                id={`workspace-content-${tab.id}`}
                role="tabpanel"
                aria-labelledby={`workspace-tab-${tab.id}`}
                className="workspace-content"
                data-kind={tab.kind}
                hidden={!isActiveTab(tab)}
              >
                {tab.kind === "goal" ? (
                  !external && isActiveTab(tab) && (
                    <GoalPanel mode={tab.mode} revision={tab.revision} />
                  )
                ) : tab.workspaceSessionId !== workspaceSessionId &&
                (tab.kind === "changes" ||
                  tab.kind === "files" ||
                  tab.kind === "computer") ? null : tab.kind === "agents" ? (
                  <SubagentsWorkspace
                    apiBase={apiBase}
                    sourceSessionId={tab.sourceSessionId ?? sessionId}
                    selectedAgentId={tab.selectedAgentId}
                    active={isActiveTab(tab)}
                    onSelect={(id) =>
                      useWorkspaceStore.getState().selectAgent(tab.id, id)
                    }
                  />
                ) : tab.kind === "computer" ? (
                  <ComputerPanel apiBase={apiBase} active={isActiveTab(tab)} />
                ) : tab.kind === "chat" ? (
                  <SideChatPanel
                    tab={tab}
                    activeTitle={
                      history.chats.find((chat) => chat.id === tab.sessionId)
                        ?.title
                    }
                    apiBase={apiBase}
                    cwd={cwd}
                    active={isActiveTab(tab)}
                  />
                ) : tab.kind === "browser" ? (
                  <BrowserPanel
                    tabId={tab.id}
                    active={isActiveTab(tab)}
                    {...(tab.initialUrl === undefined
                      ? {}
                      : { initialUrl: tab.initialUrl })}
                    onTitleChange={(title) =>
                      useWorkspaceStore
                        .getState()
                        .setBrowserTitle(tab.id, title)
                    }
                    onSelection={(selection) => {
                      const workspace = selectWorkspacePresentation(
                        useWorkspaceStore.getState(),
                      )
                      if (
                        !open ||
                        !workspace.open ||
                        workspace.activeId !== tab.id ||
                        tab.workspaceSessionId !==
                          useWorkspaceStore.getState().sessionId
                      )
                        return
                      const excerpt: ContextExcerpt = {
                        id: `excerpt_${crypto.randomUUID()}`,
                        text: selection.text,
                        source: {
                          kind: "browser",
                          label: selection.title || selection.url,
                          url: selection.url,
                        },
                      }
                      if (selection.action === "chat")
                        askInSideChat(
                          excerpt,
                          sourceSessionId,
                          undefined,
                          sideOrigin(),
                        )
                      else if (acceptsMainExcerpts) addToMain(excerpt)
                      else
                        useEngineStore.setState({
                          error: t(
                            "This engine accepts selected text in side chats.",
                          ),
                        })
                    }}
                  />
                ) : tab.kind === "skill" ? (
                  <WorkspaceFilePreview
                    cwd={tab.path.slice(0, tab.path.lastIndexOf("/")) || "/"}
                    path={tab.path}
                    apiBase={apiBase}
                    skill
                    {...(sessionIdForTab(tab)
                      ? { skillSessionId: sessionIdForTab(tab) as string }
                      : {})}
                    {...(tab.projectId
                      ? { skillProjectId: tab.projectId }
                      : {})}
                  />
                ) : tab.kind === "file" ? (
                  <WorkspaceFilePreview
                    cwd={tab.cwd}
                    path={tab.path}
                    apiBase={apiBase}
                    {...(tab.lineTarget === undefined
                      ? {}
                      : { lineTarget: tab.lineTarget })}
                    onDirtyChange={(dirty) =>
                      useWorkspaceStore.getState().setFileDirty(tab.id, dirty)
                    }
                  />
                ) : cwd ? (
                  <>
                    {tab.kind === "files" ? (
                      <div className="workspace-root" title={cwd}>
                        {cwd}
                      </div>
                    ) : null}
                    {tab.kind === "files" ? (
                      <WorkspaceFiles
                        key={workspaceSessionId}
                        cwd={cwd}
                        apiBase={apiBase}
                        onOpenFile={(path) => openFile(path, cwd)}
                      />
                    ) : (
                      <WorkspaceChanges
                        key={workspaceSessionId}
                        cwd={cwd}
                        apiBase={apiBase}
                        active={isActiveTab(tab)}
                        target={tab.kind === "changes" ? tab.target : undefined}
                      />
                    )}
                  </>
                ) : (
                  <div className="workspace-empty">
                    <Files size={28} strokeWidth={1.25} />
                    <strong>
                      {t("Your workspace, alongside your conversation")}
                    </strong>
                    <p>
                      {t(
                        "Select a project or open a conversation to browse files and review changes.",
                      )}
                    </p>
                  </div>
                )}
              </div>
            ))}
            {launcher && (
              <div
                key={`${apiBase}:${workspaceSessionId}:${launcher.id}`}
                id={`workspace-content-${launcher.id}`}
                role="tabpanel"
                aria-labelledby={`workspace-tab-${launcher.id}`}
                className="workspace-content"
                data-kind="launcher"
                hidden={!open || selectedTabId !== launcher.id}
              >
                <WorkspaceLauncher
                  active={open && selectedTabId === launcher.id}
                  apiBase={apiBase}
                  cwd={cwd}
                  external={external}
                  sideChats={history.chats}
                  onOpenChat={(chat) =>
                    sourceSessionId &&
                    openFromLauncher(() =>
                      useWorkspaceStore
                        .getState()
                        .reopenSideChat(sourceSessionId, chat, sideOrigin()),
                    )
                  }
                  onManageChat={history.manage}
                  inputRef={launcherInput}
                  onOpenView={(view) =>
                    openFromLauncher(() =>
                      view === "chat" ? openSide() : addTab(view, sessionId),
                    )
                  }
                  onOpenFile={(path, root) =>
                    openFromLauncher(() => openFile(path, root))
                  }
                  onOpenUrl={(url) =>
                    openFromLauncher(() =>
                      useWorkspaceStore.getState().openBrowser(url),
                    )
                  }
                />
              </div>
            )}
            {activeFile && expanded ? (
              <aside
                className="workspace-file-explorer"
                aria-label={t("Project files")}
              >
                <WorkspaceFiles
                  cwd={activeFile.cwd}
                  apiBase={apiBase}
                  onOpenFile={(path) => openFile(path, activeFile.cwd)}
                />
              </aside>
            ) : null}
          </div>
        </aside>
        {closingFile ? (
          <DiscardFileDialog
            name={workspaceTabPresentation(closingFile, t).label}
            onCancel={() => setClosingFile(undefined)}
            onDiscard={() => {
              flushSync(() => {
                closeTab(closingFile.id)
                setClosingFile(undefined)
              })
              focusSelectedTab()
            }}
          />
        ) : null}
        <ExcerptSourceLayer
          items={[
            ...(external
              ? acceptsMainExcerpts
                ? (externalDraftExcerpts ?? [])
                : []
              : excerpts
            ).map((excerpt, index) => ({
              excerpt,
              number: index + 1,
              ownerId: external
                ? `engine:${externalThreadId ?? externalSessionId}`
                : `main:${nativeThreadId}`,
              conversation: external
                ? t("engine conversation")
                : t("main conversation"),
            })),
            ...(external && externalSessionId
              ? (externalEntries?.flatMap((entry) =>
                  entry.kind === "user_input"
                    ? (entry.contextAttachments ?? []).map(
                        (excerpt, index) => ({
                          excerpt,
                          number: index + 1,
                          ownerId: messageExcerptOwner(
                            externalSessionId,
                            entry.inputId,
                          ),
                          conversation: t("Annotations"),
                        }),
                      )
                    : [],
                ) ?? [])
              : []),
            ...(external &&
            returnExcerpt?.excerpt.source.kind === "message" &&
            returnExcerpt.excerpt.source.sessionId === externalSessionId
              ? [returnExcerpt]
              : []),
            ...visibleTabs.flatMap((tab) =>
              tab.kind === "chat" && open && tab.id === activeId
                ? tab.excerpts.map((excerpt, index) => ({
                    excerpt,
                    number: index + 1,
                    ownerId: `side:${tab.id}`,
                    conversation: workspaceTabPresentation(tab, t).label,
                  }))
                : [],
            ),
          ]}
        />
        <SelectionActions
          canAddToMain={acceptsMainExcerpts}
          key={`${apiBase}:${selectionRevision}:${open}:${activeId}`}
          onAddToConversation={(excerpt, sideChatId) => {
            const app = useSessionStore.getState()
            if (
              app.apiBase !== apiBase ||
              app.sessionSelectionIntentRevision !== selectionRevision
            )
              return
            // Mount the card before asking its owner to edit the new quote.
            flushSync(() => {
              if (sideChatId)
                useWorkspaceStore.getState().addChatExcerpt(sideChatId, excerpt)
              else addToMain(excerpt)
            })
            requestExcerptEdit({
              ownerId: sideChatId
                ? `side:${sideChatId}`
                : external
                  ? `engine:${externalThreadId ?? externalSessionId}`
                  : `main:${nativeThreadId}`,
              excerptId: excerpt.id,
              creating: true,
            })
          }}
          onAskInSideChat={(excerpt, sideChatId) => {
            const app = useSessionStore.getState()
            if (
              app.apiBase !== apiBase ||
              app.sessionSelectionIntentRevision !== selectionRevision
            )
              return
            askInSideChat(excerpt, sourceSessionId, sideChatId, sideOrigin())
          }}
        />
      </div>
    </div>
  )
}
