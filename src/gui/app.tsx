import { GitFork } from "lucide-react"
import { lazy, Suspense, useDeferredValue } from "react"
import type { UsageTarget } from "./lib/subscription-usage.ts"
import { ArchivedConversationBar } from "./components/archived-conversation-bar.tsx"
import { Composer } from "./components/composer.tsx"
import { EngineIcon, resolveEngineIdentity } from "./components/engine-icon.tsx"
import {
  EngineConversation,
  EngineSessionHeading,
} from "./components/engine-session.tsx"
import { HistoryMatchDialog } from "./components/history-match-dialog.tsx"
import { NewSessionWelcome } from "./components/new-session-welcome.tsx"
import {
  MateBar,
  MateWorkspace,
  MateWelcome,
} from "./components/mate-workspace.tsx"
import {
  CornerNoticeStack,
  type NoticeItem,
} from "./components/notice-primitives.tsx"
import { PreferencesEffects } from "./components/preferences-effects.tsx"
import { GoalBar } from "./components/session-goal.tsx"
import { EditableSessionHeadingTitle } from "./components/inline-title-input.tsx"
import { Transcript } from "./components/transcript.tsx"
import { TooltipProvider } from "./components/ui/tooltip.tsx"
import { WorkspaceFrame } from "./components/workspace-frame.tsx"
import { executionEntries } from "../shared/execution-view.ts"
import { useChatInterrupt } from "./hooks/use-chat-interrupt.ts"
import {
  type ComposerRoute,
  useComposerRoute,
} from "./hooks/use-composer-route.ts"
import { useTranslation } from "./i18n/use-translation.ts"
import { UNCONFIRMED_INPUT_NOTICE } from "./input-recovery-memory.ts"
import { selectExternalModel, useEngineStore } from "./store/engine-store.ts"
import { useNoticeStore } from "./store/notice-store.ts"
import {
  useExecutionView,
  useProvidersStore,
  useSessionStore,
  useSidebarStore,
  useUiOverlayStore,
} from "./store/renderer-stores.ts"
import {
  selectWorkspacePresentation,
  useWorkspaceStore,
} from "./store/workspace-store.ts"

const SettingsPage = lazy(async () => ({
  default: (await import("./components/settings-page.tsx")).SettingsPage,
}))

export function App() {
  const { t } = useTranslation()
  const externalSession = useEngineStore((state) => state.engineId)
  const externalThreadId = useEngineStore((state) => state.threadId)
  const externalModel = useEngineStore(selectExternalModel)
  const taskMessage = useSessionStore((state) => state.message)
  const taskMessageKind = useSessionStore((state) => state.messageKind)
  const providersError = useProvidersStore((state) => state.providersError)
  const transientNotices = useNoticeStore((state) => state.notices)
  const dismissedGlobalFingerprints = useNoticeStore(
    (state) => state.dismissedGlobalFingerprints,
  )
  const hydrating = useSessionStore(
    (state) =>
      state.hydratingSessionId !== undefined &&
      state.hydratingSessionId === state.selection.sessionId,
  )
  const hasSession = useSessionStore(
    (state) => state.selectedSession !== undefined,
  )
  const archived = useSessionStore((state) => state.selectedSession?.archived)
  const route = useComposerRoute(externalSession === undefined && !archived)
  const usageTarget: UsageTarget | undefined =
    externalSession !== undefined
      ? {
          kind: "engine",
          id: externalSession,
          ...(externalModel === undefined ? {} : { model: externalModel }),
        }
      : route.preview?.target?.provider
        ? { kind: "account", id: route.preview.target.provider }
        : undefined
  const emptySession = useSessionStore((state) => {
    if (
      executionEntries(state.execution).length > 0 ||
      state.execution.activeTurnId !== undefined
    )
      return false
    if (state.selection.sessionId === undefined) return true
    const session = state.selectedSession
    // A snapshot can precede its history. Only a known empty session keeps
    // the welcome layout while creation and initial replay finish.
    return (
      session?.id === state.selection.sessionId &&
      !session.archived &&
      !session.active &&
      session.activeTurnId === undefined &&
      session.counts.inputs === 0 &&
      session.counts.turns === 0 &&
      session.counts.items === 0
    )
  })
  const settingsOpen = useUiOverlayStore(
    (state) => state.settingsSection !== undefined,
  )
  // Keep the current conversation visible while the settings chunk loads.
  const showSettings = useDeferredValue(settingsOpen) && settingsOpen
  const workspaceExpanded = useWorkspaceStore((state) => {
    const pane = selectWorkspacePresentation(state)
    return pane.open && pane.expanded
  })
  const mainActive = !settingsOpen && !workspaceExpanded
  const showSessionHeader =
    !settingsOpen &&
    externalSession === undefined &&
    hasSession &&
    !emptySession

  const interruptSessionId = useSessionStore(
    (state) => state.selection.sessionId,
  )
  const interruptTurnId = useExecutionView().activeTurnId
  const stopping = useSessionStore(
    (state) =>
      interruptTurnId !== undefined &&
      state.inFlightActions.has(`cancel:${interruptTurnId}`),
  )
  const interrupt = useChatInterrupt({
    sessionId: interruptSessionId,
    turnId:
      !mainActive || hydrating || externalSession !== undefined
        ? undefined
        : interruptTurnId,
    stopping,
    onInterrupt: () => {
      const state = useSessionStore.getState()
      if (
        state.selection.sessionId === interruptSessionId &&
        state.execution.activeTurnId === interruptTurnId &&
        interruptTurnId !== undefined &&
        useUiOverlayStore.getState().settingsSection === undefined &&
        useEngineStore.getState().engineId === undefined
      )
        void state.cancelTurn(interruptTurnId)
    },
  })

  const unconfirmedHandledInComposer =
    !settingsOpen &&
    externalSession === undefined &&
    !archived &&
    taskMessage === UNCONFIRMED_INPUT_NOTICE
  const providersFingerprint =
    providersError !== undefined ? `providers:${providersError}` : undefined
  const cornerNotices: NoticeItem[] = [
    ...(taskMessage !== undefined &&
    taskMessage !== "" &&
    !unconfirmedHandledInComposer
      ? [
          taskMessage === UNCONFIRMED_INPUT_NOTICE
            ? {
                id: "app:unconfirmed-input",
                tone: "warning" as const,
                role: "alert" as const,
                message: t(
                  "Delivery is unconfirmed. The message hasn’t been resent.",
                ),
                dismissLabel: t("Dismiss reminder"),
                dismissTitle: t(
                  "Hide this reminder only. The input may still be delivered; nothing is cancelled or resent.",
                ),
                onDismiss: () =>
                  useSessionStore.getState().dismissInputRecoveryNotice(),
              }
            : {
                id: "app:session-message",
                tone:
                  taskMessageKind === "warning"
                    ? ("warning" as const)
                    : taskMessageKind === "connection"
                      ? ("neutral" as const)
                      : ("error" as const),
                role: "alert" as const,
                ...(taskMessageKind === "connection" ? { spinning: true } : {}),
                message: taskMessage,
                onDismiss: () => useSessionStore.getState().dismissMessage(),
              },
        ]
      : []),
    ...(providersError !== undefined &&
    providersError !== "" &&
    providersFingerprint !== undefined &&
    !dismissedGlobalFingerprints.has(providersFingerprint)
      ? [
          {
            id: "app:providers-error",
            tone: "error" as const,
            role: "alert" as const,
            message: providersError,
            action: {
              label: t("Retry"),
              kind: "link" as const,
              onClick: () => void useProvidersStore.getState().loadProviders(),
            },
            onDismiss: () =>
              useNoticeStore.getState().dismissGlobal(providersFingerprint),
          },
        ]
      : []),
    ...transientNotices.map(
      (entry): NoticeItem => ({
        id: entry.id,
        tone: entry.tone,
        role: entry.tone === "neutral" ? "status" : "alert",
        message: entry.message,
        onDismiss: () => useNoticeStore.getState().dismiss(entry.id),
        onMouseEnter: () => useNoticeStore.getState().pause(entry.id),
        onMouseLeave: () => useNoticeStore.getState().resume(entry.id),
      }),
    ),
  ]

  return (
    <TooltipProvider>
      <PreferencesEffects />
      <HistoryMatchDialog />
      <MateWorkspace>
        <WorkspaceFrame
          usageTarget={usageTarget}
          heading={
            settingsOpen ? null : externalSession !== undefined ? (
              <EngineSessionHeading />
            ) : showSessionHeader ? (
              <SessionHeader />
            ) : (
              <span>
                {hydrating ? t("Loading conversation…") : t("New session")}
              </span>
            )
          }
        >
          <main
            {...interrupt}
            className="relative flex min-w-0 flex-1 flex-col bg-background"
          >
            <CornerNoticeStack items={cornerNotices} />
            <Suspense
              fallback={<span role="status">{t("Loading settings…")}</span>}
            >
              {showSettings ? (
                <SettingsPage />
              ) : externalSession !== undefined ? (
                <EngineConversation
                  key={externalThreadId}
                  active={mainActive}
                />
              ) : (
                <>
                  <MateBar />
                  <Transcript
                    active={mainActive}
                    loading={hydrating}
                    emptyState={
                      emptySession ? (
                        <MateWelcome fallback={<NewSessionWelcome />} />
                      ) : undefined
                    }
                  >
                    {hydrating ? null : <GoalBar />}
                    <SessionComposer route={route} />
                  </Transcript>
                </>
              )}
            </Suspense>
          </main>
        </WorkspaceFrame>
      </MateWorkspace>
    </TooltipProvider>
  )
}

function SessionComposer({ route }: Readonly<{ route: ComposerRoute }>) {
  const session = useSessionStore((state) => state.selectedSession)
  const changeSidebar = useSidebarStore((state) => state.changeSidebar)
  const cancelTurn = useSessionStore((state) => state.cancelTurn)
  const inFlightActions = useSessionStore((state) => state.inFlightActions)
  const activeTurnId = useExecutionView().activeTurnId
  const pending = useSessionStore((state) =>
    state.inFlightActions.has("sidebar-update"),
  )
  const hydrating = useSessionStore(
    (state) =>
      state.hydratingSessionId !== undefined &&
      state.hydratingSessionId === state.selection.sessionId,
  )
  if (!session?.archived) return <Composer route={route} />
  if (hydrating) return null
  const stopping =
    activeTurnId !== undefined && inFlightActions.has(`cancel:${activeTurnId}`)
  return (
    <ArchivedConversationBar
      restoring={pending}
      stopping={stopping}
      onInterrupt={
        activeTurnId === undefined
          ? undefined
          : () => void cancelTurn(activeTurnId)
      }
      onRestore={() =>
        void changeSidebar({
          type: "session",
          sessionId: session.id,
          archived: false,
        })
      }
    />
  )
}

function SessionHeader() {
  const { t } = useTranslation()
  const session = useSessionStore((state) => state.selectedSession)
  const parentTitle = useSidebarStore((state) =>
    session?.parentSessionId
      ? state.sessionsById.get(session.parentSessionId)?.title
      : undefined,
  )
  const selectSession = useSessionStore((state) => state.selectSession)
  const changeSidebar = useSidebarStore((state) => state.changeSidebar)
  const engines = useEngineStore((state) => state.engines)
  if (!session) return null
  const engine = resolveEngineIdentity(undefined, engines)
  return (
    <div className="window-session-heading">
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <EngineIcon
          engine={engine}
          title={engine.label}
          className="window-engine-icon"
        />
        <EditableSessionHeadingTitle
          key={session.id}
          title={session.title}
          fallbackTitle={t("Untitled session")}
          onRename={(title) =>
            changeSidebar({ type: "session", sessionId: session.id, title })
          }
        />
        {session.parentSessionId !== undefined ? (
          <button
            type="button"
            onClick={() =>
              void selectSession(session.parentSessionId as string)
            }
            className="parent-session-link inline-flex max-w-64 shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
            title={t("Open parent session")}
          >
            <GitFork className="size-3" />
            <span className="truncate">
              {parentTitle
                ? t("Forked from {0}", parentTitle)
                : t("Open parent session")}
            </span>
          </button>
        ) : null}
      </div>
    </div>
  )
}
