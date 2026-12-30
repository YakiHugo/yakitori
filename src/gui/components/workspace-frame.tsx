import {
  Files,
  Folder,
  FolderPlus,
  Maximize2,
  Minimize2,
  PanelRight,
} from "lucide-react"
import {
  type CSSProperties,
  lazy,
  type ReactNode,
  Suspense,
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
import {
  selectEngineSession,
  startNewEngineSession,
  useEngineStore,
} from "../store/engine-store.ts"
import {
  useProvidersStore,
  useSessionStore,
  useSidebarStore,
  useUiOverlayStore,
} from "../store/renderer-stores.ts"
import { selectCurrentThreadId } from "../store/session-state.ts"
import {
  selectWorkspacePresentation,
  settingsWorkspaceId,
  useWorkspaceStore,
  type WorkspaceTab,
} from "../store/workspace-store.ts"
import { BrowserPanel } from "./browser-panel.tsx"
import { ComputerPanel } from "./computer-panel.tsx"
import { CreateProjectDialog } from "./sidebar-add-project.tsx"
import {
  type ContextSourceNavigation,
  type ExcerptHighlight,
  ExcerptSourceLayer,
  findContextSource,
  requestExcerptEdit,
  revealContextSourceEvent,
} from "./excerpt-source.tsx"
import { SelectionActions } from "./selection-actions.tsx"
import { GoalPanel } from "./session-goal.tsx"
import { SessionSummary } from "./session-summary.tsx"
import { SideChatPanel } from "./side-chat-panel.tsx"
import { SidebarFrame } from "./sidebar-frame.tsx"
import { SidebarDialog } from "./sidebar-surfaces.tsx"
import { Button } from "./ui/button.tsx"
import { SubagentsWorkspace } from "./subagents-workspace.tsx"
import { WindowChrome } from "./window-chrome.tsx"
import { WorkspaceFilePreview } from "./workspace-files.tsx"
import { WorkspaceLauncher } from "./workspace-launcher.tsx"
import { WorkspaceTabStrip } from "./workspace-tab-strip.tsx"
import {
  developerPlugins,
  useDeveloperPlugins,
  workspaceTabPresentation,
} from "./workspace-views.ts"

const ConfigFileEditor = lazy(async () => ({
  default: (await import("./file-editor.tsx")).ConfigFileEditor,
}))

type EditableTab = Extract<WorkspaceTab, { kind: "file" | "config" }>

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
  usageTarget,
}: Readonly<{
  children: ReactNode
  heading?: ReactNode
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
  const { open, expanded, activeId } = presentation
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
  const externalTurnId = useEngineStore((state) => state.view?.activeTurnId)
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
              engine.kind !== "native" &&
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
  const external = externalEngine !== undefined
  const settingsOpen = useUiOverlayStore(
    (state) => state.settingsSection !== undefined,
  )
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
  const sessionId = external
    ? (externalSessionId ??
      `engine-draft:${externalEngine}:${draftProjectId ?? ""}`)
    : nativeSessionId
  const conversationWorkspaceId = external ? sessionId : nativeThreadId
  const workspaceSessionId = settingsOpen
    ? settingsWorkspaceId
    : conversationWorkspaceId
  const isActiveTab = (tab: WorkspaceTab) =>
    open && tab.workspaceSessionId === workspaceSessionId && activeId === tab.id
  const visibleTabs = tabs.filter(
    (tab) =>
      tab.workspaceSessionId === workspaceSessionId &&
      (!external || tab.kind !== "goal"),
  )
  const toggleWorkspace = useEffectEvent(() => {
    if (!settingsOpen || visibleTabs.length > 0) setOpen(!open)
  })
  const activeGoal = visibleTabs.find(
    (tab) => open && tab.kind === "goal" && tab.id === activeId,
  )
  const contentTabs = tabs.filter((tab) => tab.kind !== "launcher")
  const newTab = visibleTabs.find((tab) => tab.kind === "launcher")
  const launcher = settingsOpen
    ? undefined
    : (newTab ?? (activeId === undefined ? emptyLauncher : undefined))
  const selectedTabId = activeId ?? launcher?.id ?? emptyLauncher.id
  const sessionIdForTab = (tab: WorkspaceTab) => {
    const owner = tab.workspaceSessionId
    if (owner === undefined) return undefined
    if (owner === conversationWorkspaceId) return sessionId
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
  const plugins = useDeveloperPlugins()
  useLayoutEffect(() => {
    if (plugins) return
    // File previews (including pending edits) belong to the core workspace.
    for (const tab of tabs) {
      if (tab.kind === "files" || tab.kind === "changes") closeTab(tab.id)
    }
  }, [plugins, tabs, closeTab])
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
  const sidebarOverlay = sidebarIsDrawer(shellWidth, open && !expanded)
  const sidebarOpen = sidebarOverlay ? sidebarDrawerOpen : dockedSidebarOpen
  const setSidebarOpen = sidebarOverlay
    ? setSidebarDrawerOpen
    : setDockedSidebarOpen
  const workspaceOverlay = shellWidth < workspaceDockMinWidth
  const available = Math.max(
    1,
    shellWidth -
      (!settingsOpen && sidebarOpen && !sidebarOverlay ? sidebarWidth : 0),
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
  const [closingFiles, setClosingFiles] = useState<readonly EditableTab[]>([])
  const closingFile = closingFiles.find((entry) =>
    visibleTabs.some((tab) => tab.id === entry.id),
  )
  const [resizing, setResizing] = useState(false)
  const [sidebarResizing, setSidebarResizing] = useState(false)
  const [creatingProject, setCreatingProject] = useState(false)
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
      const trigger = settingsOpen
        ? shell.current?.querySelector<HTMLElement>(
            ".settings-page [aria-controls=workspace-panel]",
          )
        : workspaceToggle.current
      trigger?.focus({ preventScroll: true })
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
    if ((tab.kind === "file" || tab.kind === "config") && tab.dirty) {
      setClosingFiles([tab])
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
  const requestCloseOthers = (keep: WorkspaceTab) => {
    const others = visibleTabs.filter((tab) => tab.id !== keep.id)
    if (others.length === 0) return
    const dirty: EditableTab[] = []
    const clean: WorkspaceTab[] = []
    for (const tab of others) {
      if ((tab.kind === "file" || tab.kind === "config") && tab.dirty)
        dirty.push(tab)
      else clean.push(tab)
    }
    flushSync(() => {
      for (const tab of clean) closeTab(tab.id)
      if (keep.id !== emptyLauncher.id) activate(keep.id)
    })
    if (dirty.length > 0) {
      setClosingFiles(dirty)
      return
    }
    focusSelectedTab()
  }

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
          void selectEngineSession(target).then(() => {
            if (useEngineStore.getState().sessionId !== target.id) return
            if (backlink)
              setReturnExcerpt({
                ...backlink,
                onActivate: () => {
                  setReturnExcerpt(undefined)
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

  useEffect(() => {
    if (
      returnExcerpt &&
      (!external ||
        returnExcerpt.excerpt.source.kind !== "message" ||
        externalSessionId !== returnExcerpt.excerpt.source.sessionId)
    )
      setReturnExcerpt(undefined)
  }, [external, externalSessionId, returnExcerpt])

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
    const update = () => {
      const bounds = element.getBoundingClientRect()
      if (bounds.width > 0) setShellWidth(bounds.width)
    }
    const observer = new ResizeObserver(update)
    observer.observe(element)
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
    if (!sidebarOverlay || settingsOpen) setSidebarDrawerOpen(false)
  }, [sidebarOverlay, settingsOpen])

  useEffect(() => {
    const bridge = window.yakitoriDesktop?.browser
    if (!bridge) return
    return connectBrowserViewRequests(bridge)
  }, [])
  useEffect(() => {
    return window.yakitoriDesktop?.browser?.onShortcut((action) => {
      if (action === "toggle-workspace") return toggleWorkspace()
      if (useUiOverlayStore.getState().settingsSection !== undefined) return
      if (action === "search-sessions") return
      if (action === "open-files" && !plugins) return
      if (action === "new-side-chat") openSideEvent()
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
  }, [addTab, sessionId, plugins])
  const dismissTopLayer = useEffectEvent((event: KeyboardEvent) => {
    if (
      !isUnmodifiedEscape(event) ||
      document.querySelector("[popover]:popover-open")
    )
      return
    if (settingsOpen) {
      if (document.querySelector("[role=listbox], [role=menu]")) return
      event.preventDefault()
      const config = visibleTabs.find(isActiveTab)
      if (config) requestClose(config)
      else useUiOverlayStore.getState().closeSettings()
    } else if (sidebarOverlay && sidebarDrawerOpen) {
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
        document.querySelector("dialog[open]") ||
        event.isComposing
      )
        return
      if (
        (event.metaKey || event.ctrlKey) &&
        event.shiftKey &&
        !event.altKey &&
        event.key.toLowerCase() === "b"
      ) {
        event.preventDefault()
        toggleWorkspace()
        return
      }
      if (useUiOverlayStore.getState().settingsSection !== undefined) {
        dismissTopLayer(event)
        return
      }
      if ((event.metaKey || event.ctrlKey) && !event.shiftKey) {
        const key = event.key.toLowerCase()
        if (key === "t" && !event.altKey) {
          event.preventDefault()
          addTab("browser")
        }
        if (key === "p" && !event.altKey && plugins) {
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
  }, [addTab, plugins])

  return (
    <div
      className="window-shell"
      data-sidebar-overlay={sidebarOverlay}
      data-sidebar-resizing={sidebarResizing}
      data-workspace-resizing={resizing}
      style={
        {
          "--main-conversation-min-width": `${mainConversationMinWidth}px`,
          "--workspace-min-width": `${workspaceMinWidth}px`,
          "--workspace-width": `${width}px`,
        } as CSSProperties
      }
    >
      {history.pendingDelete && (
        <SidebarDialog
          title={t("Delete side chat?")}
          onClose={history.closeDelete}
        >
          <p className="mb-2 truncate text-sm font-medium">
            {history.pendingDelete.title ?? t("Untitled session")}
          </p>
          <p className="text-sm text-muted-foreground">
            {t(
              "This will permanently delete the side chat and its drafts. The main conversation will be kept.",
            )}
            {externalEngine &&
              ` ${t("The external engine may keep its own history.")}`}
          </p>
          <div className="mt-5 flex justify-end gap-2">
            <Button
              variant="ghost"
              data-autofocus
              onClick={history.closeDelete}
            >
              {t("Cancel")}
            </Button>
            <Button variant="destructive" onClick={history.confirmDelete}>
              {t("Delete")}
            </Button>
          </div>
        </SidebarDialog>
      )}
      <WindowChrome
        usageTarget={usageTarget}
        updateSlot={sidebarOpen && !settingsOpen ? updateSlot : null}
        sidebarToggle={sidebarToggle}
        sidebarOpen={sidebarOpen}
        onToggleSidebar={() => setSidebarOpen(!sidebarOpen)}
        heading={
          <>
            {heading}
            {mainVisible && !settingsOpen && (
              <div className="window-session-actions">
                <SessionSummary
                  onOpenChange={(nextOpen) => {
                    if (nextOpen && open && workspaceOverlay) setOpen(false)
                  }}
                />
              </div>
            )}
          </>
        }
        workspaceToolbar={
          (!settingsOpen || visibleTabs.length > 0) && (
            <div
              className="workspace-header"
              data-open={open}
              data-expanded={open && expanded}
              data-overlay={workspaceOverlay}
            >
              <div
                className="workspace-header-collapsible"
                aria-hidden={!open}
                inert={!open}
              >
                <div className="workspace-header-track">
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
                    onCloseOthers={requestCloseOthers}
                    onNewTab={
                      settingsOpen
                        ? undefined
                        : () => {
                            if (launcher !== emptyLauncher)
                              flushSync(() => addTab("launcher"))
                            launcherInput.current?.focus()
                          }
                    }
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
                        : settingsOpen
                          ? t("Expand workspace")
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
                </div>
              </div>
              <span className="workspace-toggle-slot">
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
              </span>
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
        data-workspace-docked={open && !expanded && !workspaceOverlay}
      >
        <SidebarFrame
          open={sidebarOpen}
          setOpen={setSidebarOpen}
          usageTarget={usageTarget}
          updateSlot={setUpdateSlot}
          onWidthChange={setSidebarWidth}
          onResizingChange={setSidebarResizing}
        />
        <div className="workspace-main">{children}</div>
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
            tabIndex={open ? 0 : -1}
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
          <div className="workspace-clip">
            <div className="workspace-inner">
              {history.error && open && !settingsOpen && (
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
                ) : tab.workspaceSessionId !== conversationWorkspaceId &&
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
                  <ComputerPanel
                    apiBase={apiBase}
                    active={isActiveTab(tab)}
                    tabId={tab.id}
                    activeTurnId={external ? externalTurnId : nativeActiveTurnId}
                    {...(external && {
                      externalSession: externalSessionId ?? null,
                    })}
                  />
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
                      else addToMain(excerpt)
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
                ) : tab.kind === "config" ? (
                  <Suspense fallback={null}>
                    <ConfigFileEditor
                      apiBase={apiBase}
                      cwd={tab.cwd}
                      projectId={tab.projectId}
                      onDirtyChange={(dirty) =>
                        useWorkspaceStore.getState().setFileDirty(tab.id, dirty)
                      }
                    />
                  </Suspense>
                ) : tab.kind === "file" ? (
                  <WorkspaceFilePreview
                    active={isActiveTab(tab)}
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
                ) : !plugins ? null : cwd ? (
                  <Suspense fallback={null}>
                    {tab.kind === "files" ? (
                      <div className="workspace-root" title={cwd}>
                        {cwd}
                      </div>
                    ) : null}
                    {tab.kind === "files" ? (
                      <plugins.files.Panel
                        key={conversationWorkspaceId}
                        cwd={cwd}
                        apiBase={apiBase}
                        onOpenFile={(path) => openFile(path, cwd)}
                      />
                    ) : (
                      <plugins.changes.Panel
                        key={conversationWorkspaceId}
                        cwd={cwd}
                        apiBase={apiBase}
                        active={isActiveTab(tab)}
                        target={tab.kind === "changes" ? tab.target : undefined}
                      />
                    )}
                  </Suspense>
                ) : (
                  <div className="workspace-empty">
                    <Files size={24} strokeWidth={1.25} aria-hidden="true" />
                    <strong>{t("No project selected")}</strong>
                    {sourceSessionId === undefined ? (
                      <div className="workspace-empty-actions">
                        {projects.slice(0, 4).map((project) => (
                          <button
                            key={project.id}
                            type="button"
                            className="workspace-empty-action"
                            onClick={() => {
                              useSidebarStore.setState({
                                currentProject: project.id,
                              })
                              if (external)
                                startNewEngineSession({ projectId: project.id })
                            }}
                          >
                            <Folder size={13} aria-hidden="true" />
                            <span>{project.name}</span>
                          </button>
                        ))}
                        <button
                          type="button"
                          className="workspace-empty-action"
                          onClick={() => setCreatingProject(true)}
                        >
                          <FolderPlus size={13} aria-hidden="true" />
                          <span>{t("Add project")}</span>
                        </button>
                      </div>
                    ) : null}
                    <CreateProjectDialog
                      open={creatingProject}
                      onClose={() => setCreatingProject(false)}
                    />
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
            {plugins && activeFile && expanded ? (
              <aside
                className="workspace-file-explorer"
                aria-label={t("Project files")}
              >
                <Suspense fallback={null}>
                  <plugins.files.Panel
                    cwd={activeFile.cwd}
                    apiBase={apiBase}
                    onOpenFile={(path) => openFile(path, activeFile.cwd)}
                  />
                </Suspense>
              </aside>
            ) : null}
              </div>
            </div>
          </div>
        </aside>
        {closingFile ? (
          <Suspense fallback={null}>
            <developerPlugins.files.DiscardDialog
              name={workspaceTabPresentation(closingFile, t).label}
              onCancel={() =>
                setClosingFiles((current) =>
                  current.filter((entry) => entry.id !== closingFile.id),
                )
              }
              onDiscard={() => {
                flushSync(() => {
                  closeTab(closingFile.id)
                  setClosingFiles((current) =>
                    current.filter((entry) => entry.id !== closingFile.id),
                  )
                })
                focusSelectedTab()
              }}
            />
          </Suspense>
        ) : null}
        <ExcerptSourceLayer
          items={[
            ...(external ? (externalDraftExcerpts ?? []) : excerpts).map(
              (excerpt, index) => ({
              excerpt,
              number: index + 1,
              ownerId: external
                ? `engine:${externalThreadId ?? externalSessionId}`
                : `main:${nativeThreadId}`,
              conversation: external
                ? t("engine conversation")
                : t("main conversation"),
              tone: "main" as const,
            })),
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
                    tone: "side" as const,
                  }))
                : [],
            ),
          ]}
        />
        <SelectionActions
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
