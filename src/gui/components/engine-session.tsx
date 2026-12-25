import { BookOpen, Server } from "lucide-react"
import { useMemo, useState } from "react"
import { resolveDraftControls } from "../../protocol/acp-config.ts"
import { externalWorkbenchSession } from "../../protocol/workbench.ts"
import {
  inputContent,
  inputContentAttachments,
  inputContentText,
} from "../../protocol/user-input.ts"
import { projectEngineSession } from "../../shared/acp-execution-view.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import {
  hasInputDraft,
  sameInputDraft,
  textInputDraft,
} from "../input-draft.ts"
import {
  acknowledgeEngineRequest,
  answerEnginePermission,
  cancelEngineTurn,
  configureEngineSession,
  currentDraftEngineChoices,
  discardFirstInput,
  dismissEngineError,
  restoreFirstInput,
  sendEngineInput,
  useEngineStore,
} from "../store/engine-store.ts"
import {
  useSessionStore,
  useSidebarStore,
  useUiOverlayStore,
} from "../store/renderer-stores.ts"
import { useWorkspaceStore } from "../store/workspace-store.ts"
import { ArchivedConversationBar } from "./archived-conversation-bar.tsx"
import { EngineConversationPane } from "./engine-conversation-pane.tsx"
import { EngineIcon, resolveEngineIdentity } from "./engine-icon.tsx"
import { NewSessionWelcome } from "./new-session-welcome.tsx"
import { SessionCommandPanel } from "./session-command-panel.tsx"
import { SessionStatus } from "./session-status.tsx"
import { SidebarNameDialog } from "./sidebar-name-dialog.tsx"
import {
  submitWorkbenchCommand,
  workbenchCommands,
} from "./workbench-commands.ts"

export function EngineSessionHeading() {
  const { t } = useTranslation()
  const state = useEngineStore()
  const engine = resolveEngineIdentity(state.engineId, state.engines)
  const session = state.sessions.find((entry) => entry.id === state.sessionId)
  const snapshot = state.snapshot?.session
  const summary =
    session && (session.revision ?? 0) >= (snapshot?.revision ?? 0)
      ? session
      : snapshot
  const title = useSidebarStore(
    (sidebar) =>
      state.sessionId && sidebar.sidebar.entries[state.sessionId]?.title,
  )
  return (
    <div className="window-session-heading">
      <div className="flex min-w-0 items-center gap-2">
        <EngineIcon
          engine={engine}
          title={engine.label}
          className="window-engine-icon"
        />
        {summary && (
          <SessionStatus session={externalWorkbenchSession(summary)} />
        )}
        <h2 className="truncate text-sm font-semibold">
          {state.sessionId === undefined
            ? t("New session")
            : (title ?? summary?.title ?? t("Untitled session"))}
        </h2>
      </div>
    </div>
  )
}

export function EngineConversation({
  active = true,
}: Readonly<{ active?: boolean }> = {}) {
  const { t } = useTranslation()
  const state = useEngineStore()
  const { sessionId, snapshot } = state
  const apiBase = useSessionStore((app) => app.apiBase)
  const sidebarEntry = useSidebarStore((sidebar) =>
    sessionId === undefined ? undefined : sidebar.sidebar.entries[sessionId],
  )
  const sidebarPending = useSessionStore((app) =>
    app.inFlightActions.has("sidebar-update"),
  )
  const commandPanel = useUiOverlayStore((overlay) => overlay.commandPanel)
  const closeCommandPanel = useUiOverlayStore(
    (overlay) => overlay.closeCommandPanel,
  )
  const summary =
    snapshot?.session ??
    state.sessions.find((session) => session.id === sessionId)
  const workbenchSession = summary && externalWorkbenchSession(summary)
  const cwd = summary?.cwd ?? state.draftCwd
  const descriptor = state.engines.find(
    (engine) => engine.id === state.engineId,
  )
  const view = useMemo(
    () =>
      snapshot === undefined
        ? undefined
        : (state.view ?? projectEngineSession(snapshot)),
    [snapshot, state.view],
  )
  const [renaming, setRenaming] = useState(false)
  const newSessionDraft = useSessionStore((app) => app.promptDraft)
  const newSessionExcerpts = useSessionStore((app) => app.promptExcerpts)
  const newSessionFocusRevision = useSessionStore(
    (app) => app.composerFocusRevision,
  )
  const threadId = state.threadId ?? sessionId
  const draft =
    sessionId === undefined
      ? (newSessionDraft ?? textInputDraft(""))
      : state.draft
  const excerpts =
    sessionId === undefined
      ? newSessionExcerpts
      : (state.draft.references ?? [])
  const inheritedSummary =
    summary?.placement === "side"
      ? undefined
      : summary?.inheritedContext?.summary
  const currentThread = () => {
    const current = useEngineStore.getState()
    if (
      useSessionStore.getState().apiBase === apiBase &&
      current.engineId === state.engineId &&
      (current.threadId ?? current.sessionId) === threadId
    )
      return current
  }
  // Navigation updates the stores before React replaces the previous editor.
  // A late event must never inherit the newly selected send destination.
  const ownsComposer = () => {
    const current = currentThread()
    return (
      current !== undefined &&
      current.sessionId === sessionId &&
      current.draftProjectId === state.draftProjectId &&
      current.draftCwd === state.draftCwd
    )
  }
  const cancel = (turnId: string) => {
    if (useEngineStore.getState().sessionId === sessionId)
      void cancelEngineTurn(turnId)
  }
  const activeTurn = view?.activeTurnId

  return (
    <>
      <EngineConversationPane
        active={active}
        apiBase={apiBase}
        engineId={state.engineId}
        sessionId={sessionId}
        threadId={threadId}
        session={summary}
        descriptor={descriptor}
        rememberMode={!!(sessionId ? summary?.projectId : state.draftProjectId)}
        view={view}
        cwd={cwd}
        projectId={summary?.projectId ?? state.draftProjectId}
        loading={state.loading}
        sending={state.sending}
        stopping={state.stopping}
        pendingRequestId={state.pendingRequestId}
        startingInput={state.startingSubmission}
        error={state.error}
        notices={
          !sessionId &&
          !state.sending &&
          !hasInputDraft(draft) &&
          !excerpts.length
            ? state.recoveries.map((input) => ({
                id: input.createId,
                tone: "warning",
                message: t(
                  "Session creation was interrupted. Restore the draft to retry.",
                ),
                detail:
                  input.content.text ||
                  input.content.attachments.map((item) => item.name).join(", "),
                action: {
                  label: t("Restore draft"),
                  kind: "button",
                  onClick: () => restoreFirstInput(input),
                },
                dismissLabel: t("Discard saved draft"),
                onDismiss: () => discardFirstInput(input),
              }))
            : undefined
        }
        attachmentTarget={() => currentThread()}
        composer={{
          draft,
          excerpts,
          excerptOwnerId: `engine:${threadId}`,
          focusRevision:
            sessionId === undefined
              ? state.composerFocusRevision + newSessionFocusRevision
              : state.composerFocusRevision,
          isCurrentDraft: (expected) => {
            const current = currentThread()
            if (current === undefined) return false
            const activeDraft =
              current.sessionId === undefined
                ? (useSessionStore.getState().promptDraft ?? textInputDraft(""))
                : current.draft
            return sameInputDraft(activeDraft, expected)
          },
          setPromptDraft: (nextDraft) => {
            if (!ownsComposer()) return
            if (sessionId === undefined) {
              useSessionStore.getState().setPromptDraft(nextDraft)
              return
            }
            useEngineStore.setState((current) => ({
              draft: inputContent(nextDraft, current.draft.references),
            }))
          },
          removePromptExcerpt: (id) => {
            if (!ownsComposer()) return
            if (sessionId === undefined) {
              useSessionStore.getState().removePromptExcerpt(id)
              return
            }
            useEngineStore.setState(({ draft: currentDraft }) => ({
              draft: inputContent(
                currentDraft,
                currentDraft.references?.filter((excerpt) => excerpt.id !== id),
              ),
            }))
          },
          updatePromptExcerpt: (excerpt) => {
            if (!ownsComposer()) return
            if (sessionId === undefined) {
              useSessionStore.getState().updatePromptExcerpt(excerpt)
              return
            }
            useEngineStore.setState(({ draft: currentDraft }) => ({
              draft: inputContent(
                currentDraft,
                currentDraft.references?.map((current) =>
                  current.id === excerpt.id ? excerpt : current,
                ),
              ),
            }))
          },
        }}
        onSubmit={(submittedParts, mode) => {
          if (!ownsComposer()) return
          const submitted =
            sessionId === undefined
              ? (useSessionStore.getState().promptDraft ?? textInputDraft(""))
              : useEngineStore.getState().draft
          const parent =
            snapshot?.session.id === sessionId ? snapshot : undefined
          const sideProjectId =
            parent?.session.projectId ?? state.draftProjectId
          const sideCwd = parent?.session.cwd ?? state.draftCwd
          if (
            submitWorkbenchCommand(submittedParts, {
              hasExcerpts: excerpts.length > 0,
              sessionId: workbenchSession?.id,
              sectionId: sidebarEntry?.sectionId,
              rename: () => setRenaming(true),
              changeSidebar: workbenchSession
                ? (change) =>
                    useSidebarStore
                      .getState()
                      .changeSidebar(change, workbenchSession)
                : undefined,
              sideChat: state.engineId
                ? {
                    sourceSessionId: sessionId,
                    origin: {
                      engineId: state.engineId,
                      ...(parent
                        ? { throughSeq: parent.events.at(-1)?.seq ?? 0 }
                        : {}),
                      ...(sideCwd ? { cwd: sideCwd } : {}),
                      ...(sideProjectId ? { projectId: sideProjectId } : {}),
                    },
                  }
                : undefined,
              clearDraft: () => {
                if (sessionId === undefined) {
                  useSessionStore.getState().setPromptDraft(textInputDraft(""))
                  return
                }
                useEngineStore.setState({ draft: textInputDraft("") })
              },
              isCurrentDraft: () => {
                if (!ownsComposer()) return false
                const current = useEngineStore.getState()
                if (current.sessionId === undefined)
                  return sameInputDraft(
                    useSessionStore.getState().promptDraft ??
                      textInputDraft(""),
                    submitted,
                  )
                return current.draft === submitted
              },
              onMissingSession: () =>
                useEngineStore.setState({
                  error: t("Start a conversation first."),
                }),
            })
          )
            return
          const submittedText = inputContentText(submittedParts)
          const submittedImages = inputContentAttachments(submittedParts)
          if (submittedImages.length === 0 && excerpts.length === 0) {
            if (submittedText === "/mcp") {
              useUiOverlayStore.getState().openCommandPanel("mcp", sessionId)
              if (sessionId === undefined)
                useSessionStore.getState().setPromptDraft(textInputDraft(""))
              else useEngineStore.setState({ draft: textInputDraft("") })
              return
            }
            if (submittedText === "/skills") {
              if (sessionId === undefined)
                useSessionStore.getState().setPromptDraft(textInputDraft("$"))
              else useEngineStore.setState({ draft: textInputDraft("$") })
              return
            }
          }
          const content = inputContent(
            submittedParts,
            excerpts.length ? excerpts : undefined,
          )
          void sendEngineInput(
            inputContentText(content),
            content.attachments.length || excerpts.length ? content : undefined,
            mode,
          )
        }}
        onCancel={cancel}
        onConfigure={configureEngineSession}
        onOpenSideChat={
          state.engineId
            ? (throughSeq) => {
                const currentEngineId = state.engineId
                if (!currentEngineId) return
                const parent =
                  snapshot?.session.id === sessionId ? snapshot : undefined
                const sideProjectId =
                  parent?.session.projectId ?? state.draftProjectId
                const sideCwd = parent?.session.cwd ?? state.draftCwd
                useWorkspaceStore.getState().addTab("chat", sessionId, {
                  engineId: currentEngineId,
                  ...(parent
                    ? { throughSeq: throughSeq ?? parent.events.at(-1)?.seq ?? 0 }
                    : {}),
                  ...(sideCwd ? { cwd: sideCwd } : {}),
                  ...(sideProjectId ? { projectId: sideProjectId } : {}),
                })
              }
            : undefined
        }
        queue={snapshot?.queue}
        draftControls={
          !sessionId && descriptor?.catalog
            ? resolveDraftControls(
                descriptor.catalog,
                currentDraftEngineChoices(state),
              )
            : undefined
        }
        draftCommands={descriptor?.catalog?.commands}
        draftLoading={
          !!state.engineId && state.catalogRefreshing.has(state.engineId)
        }
        onRespondPermission={(turnId, requestId, option) => {
          if (useEngineStore.getState().sessionId === sessionId)
            return answerEnginePermission(turnId, requestId, option)
        }}
        onAcknowledgeRequest={(requestId) => {
          if (useEngineStore.getState().sessionId === sessionId)
            return acknowledgeEngineRequest(requestId)
        }}
        onDismissError={dismissEngineError}
        commandPanel={
          commandPanel !== undefined &&
          commandPanel.kind === "mcp" &&
          commandPanel.sessionId === sessionId ? (
            <SessionCommandPanel />
          ) : null
        }
        dismissCommandPanel={closeCommandPanel}
        extraCommands={[
          {
            name: "/mcp",
            label: "MCP",
            description: t("Show MCP server status"),
            icon: Server,
            allowWhileBusy: true,
          },
          ...workbenchCommands(t, {
            hideSessionCommands: sessionId === undefined,
            completeSide: true,
          }),
          {
            name: "/skills",
            label: "Skills",
            description: t("Browse skills in the composer"),
            icon: BookOpen,
          },
        ]}
        emptyState={sessionId === undefined ? <NewSessionWelcome /> : undefined}
        beforeMessages={
          inheritedSummary && (
            <section className="space-y-2 border-b pb-4 text-sm text-muted-foreground">
              <h3 className="font-medium">
                {t("Parent conversation summary")}
              </h3>
              <p className="whitespace-pre-wrap wrap-anywhere">
                {inheritedSummary}
              </p>
            </section>
          )
        }
        footerNotice={
          summary?.archivePending ? (
            <p role="status" className="px-4 text-sm text-muted-foreground">
              {t(
                "This conversation will be archived when the active reply finishes.",
              )}
            </p>
          ) : undefined
        }
        composerReplacement={
          sidebarEntry?.archived && sessionId ? (
            <ArchivedConversationBar
              restoring={sidebarPending || workbenchSession === undefined}
              stopping={state.stopping}
              onRestore={() =>
                workbenchSession &&
                void useSidebarStore.getState().changeSidebar(
                  {
                    type: "session",
                    sessionId: workbenchSession.id,
                    archived: false,
                  },
                  workbenchSession,
                )
              }
              onInterrupt={
                activeTurn === undefined ? undefined : () => cancel(activeTurn)
              }
            />
          ) : null
        }
      />
      {renaming && workbenchSession && (
        <SidebarNameDialog
          title={t("Rename conversation")}
          initialName={sidebarEntry?.title ?? workbenchSession.title ?? ""}
          onClose={() => setRenaming(false)}
          onSave={(title) =>
            useSidebarStore
              .getState()
              .changeSidebar(
                { type: "session", sessionId: workbenchSession.id, title },
                workbenchSession,
              )
          }
        />
      )}
    </>
  )
}
