import { GitFork } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import {
  isAcpModelControl,
  resolveDraftControls,
} from "../protocol/acp-config.ts"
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
import { PreferencesEffects } from "./components/preferences-effects.tsx"
import { QueuedInputs } from "./components/queued-inputs.tsx"
import { GoalBar } from "./components/session-goal.tsx"
import {
  EngineSessionSummary,
  SessionSummary,
} from "./components/session-summary.tsx"
import { SettingsPage } from "./components/settings-page.tsx"
import { SidebarNameDialog } from "./components/sidebar-name-dialog.tsx"
import { Transcript } from "./components/transcript.tsx"
import { TooltipProvider } from "./components/ui/tooltip.tsx"
import { WorkspaceFrame } from "./components/workspace-frame.tsx"
import { executionEntries } from "./execution-view.ts"
import { useChatInterrupt } from "./hooks/use-chat-interrupt.ts"
import {
  type ComposerRoute,
  useComposerRoute,
} from "./hooks/use-composer-route.ts"
import { useTranslation } from "./i18n/use-translation.ts"
import { UNCONFIRMED_INPUT_NOTICE } from "./input-recovery-memory.ts"
import { useEngineStore } from "./store/engine-store.ts"
import {
  useExecutionView,
  useProvidersStore,
  useSessionStore,
  useSidebarStore,
  useUiOverlayStore,
} from "./store/renderer-stores.ts"

export function App() {
  const { t } = useTranslation()
  const externalSession = useEngineStore((state) => state.engineId)
  const externalThreadId = useEngineStore((state) => state.threadId)
  const externalModel = useEngineStore((state) => {
    if (state.engineId === undefined) return undefined
    const modelControl = state.view?.chrome.controls.find(isAcpModelControl)
    if (modelControl?.value) return modelControl.value
    if (state.snapshot?.session.selectedModel)
      return state.snapshot.session.selectedModel
    const engine = state.engines.find((entry) => entry.id === state.engineId)
    const draftControl = engine?.catalog
      ? resolveDraftControls(
          engine.catalog,
          state.enginePreferences[state.engineId] ?? [],
        ).find(isAcpModelControl)
      : undefined
    return draftControl?.value
  })
  const taskMessage = useSessionStore((state) => state.message)
  const providersError = useProvidersStore((state) => state.providersError)
  const message = taskMessage || providersError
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
      settingsOpen || hydrating || externalSession !== undefined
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

  return (
    <TooltipProvider>
      <PreferencesEffects />
      <HistoryMatchDialog />
      <WorkspaceFrame
        usageTarget={usageTarget}
        heading={
          settingsOpen ? (
            <span>{t("Settings")}</span>
          ) : externalSession !== undefined ? (
            <EngineSessionHeading />
          ) : showSessionHeader ? (
            <SessionHeader />
          ) : (
            <span>
              {hydrating ? t("Loading conversation…") : t("New session")}
            </span>
          )
        }
        sessionActions={
          showSessionHeader ? (
            <SessionSummary />
          ) : !settingsOpen && externalSession !== undefined ? (
            <EngineSessionSummary />
          ) : undefined
        }
      >
        <main
          {...interrupt}
          className="flex min-w-0 flex-1 flex-col bg-background"
        >
          {message !== undefined && message !== "" && (
            <div
              role="alert"
              className="border-b bg-destructive/10 px-4 py-2 text-sm text-destructive"
            >
              <span>
                {message === UNCONFIRMED_INPUT_NOTICE
                  ? t(
                      "Delivery is unconfirmed. The message hasn’t been resent.",
                    )
                  : message}
              </span>
              {message === UNCONFIRMED_INPUT_NOTICE && (
                <button
                  type="button"
                  className="ml-3 underline"
                  title={t(
                    "Hide this reminder only. The input may still be delivered; nothing is cancelled or resent.",
                  )}
                  onClick={() =>
                    useSessionStore.getState().dismissInputRecoveryNotice()
                  }
                >
                  {t("Dismiss reminder")}
                </button>
              )}
            </div>
          )}
          {settingsOpen ? (
            <SettingsPage />
          ) : externalSession !== undefined ? (
            <EngineConversation key={externalThreadId} />
          ) : (
            <Transcript
              loading={hydrating}
              emptyState={emptySession ? <NewSessionWelcome /> : undefined}
            >
              {hydrating ? null : <QueuedInputs />}
              {hydrating ? null : <GoalBar />}
              <SessionComposer route={route} />
            </Transcript>
          )}
        </main>
      </WorkspaceFrame>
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
  const sessionsByProject = useSidebarStore((state) => state.sessionsByProject)
  const selectSession = useSessionStore((state) => state.selectSession)
  const engines = useEngineStore((state) => state.engines)
  if (!session) return null
  const engine = resolveEngineIdentity(undefined, engines)
  const parent = Object.values(sessionsByProject)
    .flatMap((list) => list.sessions)
    .find((candidate) => candidate.id === session.parentSessionId)
  return (
    <div className="window-session-heading">
      <div className="flex min-w-0 items-center gap-2">
        <h2 className="truncate text-sm font-semibold">
          {session.title ?? t("Untitled session")}
        </h2>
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
              {parent?.title
                ? t("Forked from {0}", parent.title)
                : t("Open parent session")}
            </span>
          </button>
        ) : null}
      </div>
      <span className="window-engine-label" title={engine.label}>
        <EngineIcon engine={engine} className="window-engine-icon" />
        <span>{engine.label}</span>
      </span>
      <SessionRename />
    </div>
  )
}

function SessionRename() {
  const { t } = useTranslation()
  const session = useSessionStore((state) => state.selectedSession)
  const revision = useUiOverlayStore((state) => state.renameDialogRevision)
  const changeSidebar = useSidebarStore((state) => state.changeSidebar)
  const [open, setOpen] = useState(false)
  const previousRevision = useRef(revision)
  useEffect(() => {
    if (previousRevision.current === revision) return
    previousRevision.current = revision
    setOpen(true)
  }, [revision])
  return open && session ? (
    <SidebarNameDialog
      title={t("Rename conversation")}
      initialName={session.title ?? ""}
      onClose={() => setOpen(false)}
      onSave={(title) =>
        changeSidebar({ type: "session", sessionId: session.id, title })
      }
    />
  ) : null
}
