import {
  BookOpen,
  FilePlus2,
  Gauge,
  Minimize2,
  Server,
  SlidersHorizontal,
  Target,
} from "lucide-react"
import { useEffect, useState } from "react"
import { COMPACT_DIRECTIVE, GOAL_DIRECTIVE } from "../../protocol/directives.ts"
import { canResumeTurn } from "../../protocol/turn-recovery.ts"
import { inputContentText } from "../../protocol/user-input.ts"
import {
  type ComposerRoute,
  useComposerRoute,
} from "../hooks/use-composer-route.ts"
import type { Translate } from "../i18n/messages.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { UNCONFIRMED_INPUT_NOTICE } from "../input-recovery-memory.ts"
import {
  attachmentInputDraft,
  sameInputDraft,
  textInputDraft,
  trimInputDraft,
} from "../input-draft.ts"
import { isTerminalGoal, reviewerForGoal } from "../lib/goal-reviewer.ts"
import { getAppRpcClient } from "../lib/rpc-client.ts"
import {
  useExecutionView,
  useSessionStore,
  useSidebarStore,
  useUiOverlayStore,
} from "../store/renderer-stores.ts"
import { selectCurrentThreadId } from "../store/session-state.ts"
import { useThreadScopeState } from "../store/thread-scope-store.ts"
import { useWorkspaceStore } from "../store/workspace-store.ts"
import type { ComposerCommand } from "./composer-suggestions.tsx"
import { NativeComposer } from "./native-conversation-pane.tsx"
import { QueuedInputs } from "./queued-inputs.tsx"
import { SessionCommandPanel } from "./session-command-panel.tsx"
import {
  submitWorkbenchCommand,
  workbenchCommands,
} from "./workbench-commands.ts"

function nativeComposerCommands(t: Translate): ComposerCommand[] {
  return [
    {
      name: "/status",
      label: "Status",
      description: t("Show conversation context and usage limits"),
      icon: Gauge,
      allowWhileBusy: true,
    },
    {
      name: "/mcp",
      label: "MCP",
      description: t("Show MCP server status"),
      icon: Server,
      allowWhileBusy: true,
    },
    {
      name: "/model",
      label: "Model",
      description: t("Choose a model and reasoning effort"),
      icon: SlidersHorizontal,
    },
    ...workbenchCommands(t),
    {
      name: "/skills",
      label: "Skills",
      description: t("Browse skills in the composer"),
      icon: BookOpen,
    },
    {
      name: "/init",
      label: "Init",
      description: t("Ask the agent to create project instructions"),
      icon: FilePlus2,
    },
    {
      name: COMPACT_DIRECTIVE,
      label: "Compact",
      description: t("Compact the conversation context"),
      icon: Minimize2,
      requiresSession: true,
      blocksAttachments: t("Remove attachments and excerpts before compacting"),
    },
    {
      name: GOAL_DIRECTIVE,
      label: "Goal",
      description: t("Set or edit the session goal"),
      icon: Target,
      completeOnly: true,
    },
  ]
}

export function Composer({ route }: Readonly<{ route?: ComposerRoute }> = {}) {
  const { t } = useTranslation()
  const ownRoute = useComposerRoute(route === undefined)
  const { effectiveModel, preview } = route ?? ownRoute
  const draft =
    useSessionStore((state) => state.promptDraft) ?? textInputDraft("")
  const excerpts = useSessionStore((state) => state.promptExcerpts)
  const sessionSkillsError = useSessionStore(
    (state) => state.sessionSkillsError,
  )
  const sessionSkills = useSessionStore((state) => state.sessionSkills)
  const apiBase = useSessionStore((state) => state.apiBase)
  const busy = useSessionStore(
    (state) =>
      state.hydratingSessionId !== undefined &&
      state.hydratingSessionId === state.selection.sessionId,
  )
  const focusRevision = useSessionStore((state) => state.composerFocusRevision)
  const restoringModelSelectionFor = useSessionStore(
    (state) => state.restoringModelSelectionFor,
  )
  const inFlightActions = useSessionStore((state) => state.inFlightActions)
  const sessionId = useSessionStore((state) => state.selection.sessionId)
  const commandPanel = useUiOverlayStore((state) => state.commandPanel)
  const closeCommandPanel = useUiOverlayStore(
    (state) => state.closeCommandPanel,
  )
  const selectionRevision = useSessionStore(
    (state) => state.sessionSelectionIntentRevision,
  )
  const threadId = useSessionStore(selectCurrentThreadId)
  const setPromptDraft = useSessionStore((state) => state.setPromptDraft)
  const admitInput = useSessionStore((state) => state.admitInput)
  const cancelTurn = useSessionStore((state) => state.cancelTurn)
  const resumeTurn = useSessionStore((state) => state.resumeTurn)
  const changeSidebar = useSidebarStore((state) => state.changeSidebar)
  const setGoal = useSessionStore((state) => state.setGoal)
  const openGoal = useWorkspaceStore((state) => state.openGoal)
  const view = useExecutionView()
  const lastTurn = Object.entries(view.turnTimings).at(-1)
  const [attachmentError, setAttachmentError] = useThreadScopeState<
    string | undefined
  >(`${apiBase}:${threadId}`, "composer.attachment-error", undefined)
  const workingDirectory = useSessionStore(
    (state) => state.selectedSession?.workingDirectory,
  )
  const projectRoot = useSidebarStore(
    (state) =>
      state.projects.find((project) => project.id === state.currentProject)
        ?.roots[0],
  )
  const fileSearchCwd = workingDirectory ?? projectRoot
  const activeTurnId = view.activeTurnId
  // Mode is fixed while busy. Keep this hint scoped to the observed turn;
  // the server still decides where to admit a send that races completion.
  const [queueOnly, setQueueOnly] = useState<
    { apiBase: string; sessionId: string; turnId: string } | undefined
  >()
  useEffect(() => {
    if (!sessionId || !activeTurnId) return
    let stale = false
    void getAppRpcClient(apiBase)
      .request("session/mateMode", { sessionId })
      .then(
        (work) => {
          if (!stale && work.mode === "super_agent")
            setQueueOnly({ apiBase, sessionId, turnId: activeTurnId })
        },
        () => {
          // A failed hint lookup must not change the input route.
        },
      )
    return () => {
      stale = true
    }
  }, [apiBase, sessionId, activeTurnId])
  const unconfirmedDelivery = useSessionStore(
    (state) => state.message === UNCONFIRMED_INPUT_NOTICE,
  )
  const hasQueuedInputs = useSessionStore(
    (state) => state.queuedItems.length > 0,
  )
  const currentComposer = () => {
    const current = useSessionStore.getState()
    if (
      current.apiBase === apiBase &&
      selectCurrentThreadId(current) === threadId &&
      current.selection.sessionId === sessionId &&
      current.sessionSelectionIntentRevision === selectionRevision
    )
      return current
  }
  return (
    <NativeComposer
      view={view}
      canSteer={
        queueOnly?.apiBase !== apiBase ||
        queueOnly.sessionId !== sessionId ||
        queueOnly.turnId !== activeTurnId
      }
      model={effectiveModel}
      preview={preview}
      attachmentTarget={() => currentComposer()?.selection}
      sessionId={sessionId}
      editorKey={threadId}
      excerptOwnerId={`main:${threadId}`}
      draft={draft}
      excerpts={excerpts}
      sessionSkills={sessionSkills}
      sessionSkillsError={sessionSkillsError}
      commandPanel={
        commandPanel !== undefined && commandPanel.sessionId === sessionId ? (
          <SessionCommandPanel />
        ) : null
      }
      dismissCommandPanel={closeCommandPanel}
      apiBase={apiBase}
      focusRevision={focusRevision}
      busy={
        busy ||
        (sessionId !== undefined && restoringModelSelectionFor === sessionId)
      }
      sending={
        sessionId === undefined
          ? inFlightActions.has(`queue-first-input:${selectionRevision}`)
          : inFlightActions.has(`admit:${sessionId}`) ||
            inFlightActions.has(`resume:${sessionId}`)
      }
      stopping={
        activeTurnId !== undefined &&
        inFlightActions.has(`cancel:${activeTurnId}`)
      }
      isCurrentDraft={(expected) => {
        const current = useSessionStore.getState()
        return (
          current.apiBase === apiBase &&
          selectCurrentThreadId(current) === threadId &&
          sameInputDraft(current.promptDraft ?? textInputDraft(""), expected)
        )
      }}
      setPromptDraft={(next) => currentComposer()?.setPromptDraft(next)}
      removePromptExcerpt={(id) => currentComposer()?.removePromptExcerpt(id)}
      updatePromptExcerpt={(excerpt) =>
        currentComposer()?.updatePromptExcerpt(excerpt)
      }
      onSubmit={(parts, mode, selection) => {
        const current = currentComposer()
        if (!current) return
        const text = inputContentText(parts)
        const images = parts.attachments
        const selected = current.selectedSession
        const projectId =
          selected?.projectId ?? useSidebarStore.getState().currentProject
        if (
          submitWorkbenchCommand(parts, {
            sessionId,
            hasExcerpts: excerpts.length > 0 || selection !== undefined,
            sectionId: selected?.sectionId,
            rename: () => useUiOverlayStore.getState().startSessionRename(),
            changeSidebar: selected ? changeSidebar : undefined,
            sideChat: {
              sourceSessionId: sessionId,
              origin: {
                ...(fileSearchCwd ? { cwd: fileSearchCwd } : {}),
                ...(projectId ? { projectId } : {}),
              },
            },
            clearDraft: () => setPromptDraft(textInputDraft("")),
            isCurrentDraft: () => {
              const current = currentComposer()
              return (
                current !== undefined &&
                sameInputDraft(
                  trimInputDraft(current.promptDraft ?? textInputDraft("")),
                  parts,
                )
              )
            },
          })
        )
          return
        if (images.length === 0 && excerpts.length === 0) {
          if (text === "/status" || text === "/mcp") {
            useUiOverlayStore
              .getState()
              .openCommandPanel(text === "/status" ? "status" : "mcp")
            setPromptDraft(textInputDraft(""))
            return
          }
          if (text === "/model") {
            useUiOverlayStore.getState().openModelPicker()
            setPromptDraft(textInputDraft(""))
            return
          }
          if (text === "/skills") {
            setPromptDraft(textInputDraft("$"))
            return
          }
          if (text === "/init") {
            if (!fileSearchCwd) {
              useSessionStore.setState({
                message: t("Select a project before creating AGENTS.md."),
              })
              return
            }
            const prompt =
              "Create an AGENTS.md file for this project. Inspect the repository and its existing instructions first, then write concise guidance that reflects how this project actually works."
            setPromptDraft(textInputDraft(prompt))
            void admitInput(textInputDraft(prompt))
            return
          }
        }
        const goalCommand =
          text === GOAL_DIRECTIVE
            ? ""
            : text.startsWith(`${GOAL_DIRECTIVE} `)
              ? text.slice(GOAL_DIRECTIVE.length + 1).trim()
              : undefined
        if (goalCommand !== undefined) {
          void (async () => {
            const goalSessionId =
              sessionId ?? (await useSessionStore.getState().createSession())
            if (goalSessionId === undefined) return
            if (goalCommand === "") {
              if (
                useSessionStore.getState().selection.sessionId !== goalSessionId
              )
                return
              setPromptDraft(attachmentInputDraft(parts.attachments))
              openGoal("edit")
              return
            }
            const saved = await setGoal({
              sessionId: goalSessionId,
              objective: goalCommand,
              reviewer: reviewerForGoal(
                isTerminalGoal(selected?.goal) ? undefined : selected?.goal,
              ),
              status: "active",
              inputId: null,
            })
            if (
              saved &&
              useSessionStore.getState().selection.sessionId ===
                goalSessionId &&
              sameInputDraft(
                trimInputDraft(
                  useSessionStore.getState().promptDraft ?? textInputDraft(""),
                ),
                parts,
              )
            )
              setPromptDraft(attachmentInputDraft(parts.attachments))
          })()
          return
        }
        if (selection && text !== COMPACT_DIRECTIVE)
          void admitInput(parts, mode, selection)
        else void admitInput(parts, mode)
      }}
      onCancel={() => {
        if (activeTurnId) void cancelTurn(activeTurnId)
      }}
      onResume={
        sessionId !== undefined &&
        lastTurn !== undefined &&
        canResumeTurn(lastTurn[1].outcome)
          ? () => void resumeTurn(lastTurn[0], effectiveModel)
          : undefined
      }
      attachmentError={attachmentError}
      onAttachmentError={setAttachmentError}
      queuedTray={
        !busy && hasQueuedInputs ? <QueuedInputs embedded /> : undefined
      }
      notices={
        unconfirmedDelivery
          ? [
              {
                id: "native:unconfirmed-delivery",
                tone: "warning",
                role: "alert",
                message: t(
                  "Delivery is unconfirmed. The message hasn’t been resent.",
                ),
                dismissLabel: t("Dismiss reminder"),
                dismissTitle: t(
                  "Hide this reminder only. The input may still be delivered; nothing is cancelled or resent.",
                ),
                onDismiss: () =>
                  useSessionStore.getState().dismissInputRecoveryNotice(),
              },
            ]
          : undefined
      }
      fileSearchRoot={fileSearchCwd}
      commands={nativeComposerCommands(t)}
      onOpenGoal={() => {
        void (async () => {
          const goalSessionId =
            sessionId ?? (await useSessionStore.getState().createSession())
          if (
            goalSessionId === undefined ||
            useSessionStore.getState().selection.sessionId !== goalSessionId
          )
            return
          openGoal("edit")
        })()
      }}
      onOpenSideChat={() => {
        const selected = useSessionStore.getState().selectedSession
        const projectId =
          selected?.projectId ?? useSidebarStore.getState().currentProject
        useWorkspaceStore.getState().addTab("chat", sessionId, {
          ...(fileSearchCwd ? { cwd: fileSearchCwd } : {}),
          ...(projectId ? { projectId } : {}),
        })
      }}
    />
  )
}
