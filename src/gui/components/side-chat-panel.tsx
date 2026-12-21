import { MessageCirclePlus } from "lucide-react"
import { useCallback, useEffect, useRef, useState } from "react"
import { discardDraftAttachments } from "../composer-attachments.ts"
import { useChatInterrupt } from "../hooks/use-chat-interrupt.ts"
import type { ScrollPosition } from "../hooks/use-pinned-scroll.ts"
import { useSideChatConversation } from "../hooks/use-side-chat-conversation.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { sameInputDraft } from "../input-draft.ts"
import { useSessionStore } from "../store/renderer-stores.ts"
import { removeThreadScope } from "../store/thread-scope-store.ts"
import {
  getClientState,
  setClientState,
} from "../store/client-state-store.ts"
import {
  useWorkspaceStore,
  type WorkspaceTab,
} from "../store/workspace-store.ts"
import { EngineConversationPane } from "./engine-conversation-pane.tsx"
import {
  NativeComposer,
  NativeConversationPane,
} from "./native-conversation-pane.tsx"
import type { NoticeItem } from "./notice-primitives.tsx"
import { QueuedInputsView } from "./queued-inputs.tsx"

type ChatTab = Extract<WorkspaceTab, { kind: "chat" }>
type ReadingPosition = ScrollPosition & { expanded: boolean }

function readPosition(key: string): ReadingPosition {
  const saved = getClientState(key)
  if (saved) {
    try {
      const value: unknown = JSON.parse(saved)
      if (
        value &&
        typeof value === "object" &&
        "top" in value &&
        typeof value.top === "number" &&
        "follow" in value &&
        typeof value.follow === "boolean" &&
        "expanded" in value &&
        typeof value.expanded === "boolean"
      )
        return {
          top: value.top,
          follow: value.follow,
          expanded: value.expanded,
        }
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
    }
  }
  return { expanded: false, top: 0, follow: true }
}

export function SideChatPanel({
  tab,
  activeTitle,
  cwd,
  apiBase,
  active,
}: Readonly<{
  tab: ChatTab
  activeTitle?: string | undefined
  cwd?: string | undefined
  apiBase: string
  active: boolean
}>) {
  const { t } = useTranslation()
  const { id: tabId, sessionId } = tab
  const threadId = `${apiBase}:${tabId}`
  const storageKey = `sideReading:${sessionId ?? tabId}`
  const [initialPosition] = useState(() => readPosition(storageKey))
  const [expanded, setExpanded] = useState(initialPosition.expanded)
  const position = useRef(initialPosition)
  const savePosition = (next: ReadingPosition) => {
    const previous = position.current
    if (
      next.top === previous.top &&
      next.follow === previous.follow &&
      next.expanded === previous.expanded
    )
      return
    position.current = next
    if (sessionId) setClientState(storageKey, JSON.stringify(next))
  }
  const scrollPosition = {
    initialPosition,
    onPositionChange: (scroll: ScrollPosition) =>
      savePosition({ ...position.current, ...scroll }),
  }
  const changeExpanded = (next: boolean) => {
    savePosition({ ...position.current, expanded: next })
    setExpanded(next)
  }
  const {
    pane,
    view,
    workspaceRoot,
    inheritedSummary,
    hasInheritedHistory,
    issue,
    dismissIssue,
    anchorFailed,
    refreshAnchor,
    pending,
    startingInput,
    submissionBlocked,
    activeTurnId,
    isStopping,
    onSubmit,
    onCancel,
  } = useSideChatConversation({
    tab,
    cwd,
    apiBase,
    active,
    expanded,
    revealInherited: () => changeExpanded(true),
  })
  const lastDraft = useRef(tab.draft)
  lastDraft.current = tab.draft
  useEffect(
    () => () => {
      if (
        useWorkspaceStore
          .getState()
          .tabs.some((current) => current.id === tabId)
      )
        return
      removeThreadScope(threadId)
      if (lastDraft.current.attachments.length)
        void discardDraftAttachments(
          lastDraft.current.attachments,
          apiBase,
        ).catch((cause) =>
          console.error("Could not release the closed side chat draft.", cause),
        )
    },
    [apiBase, tabId, threadId],
  )
  const currentChat = useCallback(() => {
    if (useSessionStore.getState().apiBase !== apiBase) return
    const current = useWorkspaceStore
      .getState()
      .tabs.find((entry) => entry.id === tabId)
    return current?.kind === "chat" ? current : undefined
  }, [apiBase, tabId])
  const isCurrent = useCallback(() => {
    const current = currentChat()
    return current !== undefined && current.sessionId === sessionId
  }, [currentChat, sessionId])
  const shown = view !== undefined
  useEffect(() => {
    if (pending || shown || !sessionId)
      useWorkspaceStore
        .getState()
        .setChatRunning(tabId, pending || !!activeTurnId)
  }, [pending, shown, sessionId, tabId, activeTurnId])
  const interrupt = useChatInterrupt({
    sessionId,
    turnId: active && pane.kind === "native" ? activeTurnId : undefined,
    stopping: isStopping,
    onInterrupt: onCancel,
  })
  const focus = active ? (tab.composerFocusRevision ?? 0) : 0
  useEffect(() => {
    if (focus) useWorkspaceStore.getState().consumeChatFocus(tabId, focus)
  }, [tabId, focus])
  const title = activeTitle ?? tab.title
  const composer = {
    sideChatTarget: title
      ? t("Send to side chat · {0}", title)
      : tab.ordinal && tab.ordinal > 1
        ? t("Send to side chat {0}", tab.ordinal)
        : t("Send to side chat"),
    draft: tab.draft,
    excerpts: tab.excerpts,
    excerptOwnerId: `side:${tabId}`,
    excerptTone: "side" as const,
    focusRevision: focus,
    isCurrentDraft: (expected: ChatTab["draft"]) => {
      const current = currentChat()
      return current !== undefined && sameInputDraft(current.draft, expected)
    },
    setPromptDraft: (draft: ChatTab["draft"]) => {
      const current = currentChat()
      if (current)
        useWorkspaceStore
          .getState()
          .updateChatDraft(tabId, draft, current.excerpts)
    },
    removePromptExcerpt: (id: string) =>
      useWorkspaceStore.getState().removeChatExcerpt(tabId, id),
    updatePromptExcerpt: (excerpt: ChatTab["excerpts"][number]) =>
      useWorkspaceStore.getState().updateChatExcerpt(tabId, excerpt),
  }
  const beforeMessages = hasInheritedHistory && (
    <>
      <button
        type="button"
        className="side-chat-history-toggle"
        aria-expanded={expanded}
        onClick={() => changeExpanded(!expanded)}
      >
        {t(
          expanded
            ? "Hide inherited conversation"
            : "Show inherited conversation",
        )}
      </button>
      {expanded && inheritedSummary && (
        <p className="whitespace-pre-wrap">{inheritedSummary}</p>
      )}
    </>
  )
  const emptyTranscript = (
    <div className="workspace-empty side-chat-empty">
      <MessageCirclePlus size={34} strokeWidth={1.5} />
      <h3>{t("Side chat")}</h3>
    </div>
  )
  const sideNotices: readonly NoticeItem[] | undefined = issue
    ? [
        {
          id: `side:${tabId}:issue`,
          tone: "error",
          role: "alert",
          message: issue,
          ...(anchorFailed
            ? {
                action: {
                  label: t("Capture current parent history"),
                  kind: "link",
                  onClick: refreshAnchor,
                },
              }
            : { onDismiss: dismissIssue }),
        },
      ]
    : undefined
  const surface = {
    side: true,
    active,
    beforeMessages,
    emptyTranscript,
    scrollPosition,
  }
  return (
    <div {...interrupt} className="side-chat-panel" data-side-chat-id={tabId}>
      {pane.kind === "engine" ? (
        <EngineConversationPane
          {...surface}
          apiBase={apiBase}
          sessionId={sessionId}
          parentSessionId={tab.sourceSessionId ?? tab.workspaceSessionId}
          engineId={pane.engineId}
          rememberMode={
            !!tab.origin?.projectId && !tab.sourceSessionId && !sessionId
          }
          threadId={threadId}
          session={pane.session}
          descriptor={pane.descriptor}
          view={pane.view}
          queue={pane.queue}
          draftControls={pane.draftControls}
          draftCommands={pane.draftCommands}
          draftLoading={pane.draftLoading}
          cwd={workspaceRoot}
          composer={composer}
          attachmentTarget={currentChat}
          onSubmit={onSubmit}
          onCancel={onCancel}
          onConfigure={pane.onConfigure}
          onRespondPermission={pane.onRespondPermission}
          onAcknowledgeRequest={pane.onAcknowledgeRequest}
          notices={sideNotices}
          sending={pending}
          startingInput={startingInput}
          stopping={isStopping}
          submissionBlocked={submissionBlocked}
        />
      ) : (
        <NativeConversationPane
          {...surface}
          sessionTitle={tab.title}
          historyRevision={pane.historyRevision}
          scope={{
            sessionId,
            threadId,
            apiBase,
            workspaceRoot,
            loadTurnActivity: pane.loadTurnActivity,
            capabilities: {
              editable: true,
              supportsContextExcerpts: true,
              historyOwnership: "canonical",
            },
            canEditInput: pane.canEditInput,
            editBusy: pane.editBusy,
            onEditInput: pane.onEditInput,
            interactiveQuestions: false,
          }}
          view={view}
          {...pane.history}
          isCurrent={isCurrent}
          isResolving={pane.isResolving}
          onResolve={pane.onResolve}
        >
          <NativeComposer
            {...composer}
            view={view}
            model={pane.model}
            preview={pane.preview}
            changeModel={pane.changeModel}
            attachmentTarget={currentChat}
            sessionId={sessionId}
            parentSessionId={tab.sourceSessionId ?? tab.workspaceSessionId}
            editorKey={threadId}
            sessionSkills={pane.sessionSkills}
            apiBase={apiBase}
            sending={pending}
            busy={isStopping}
            stopping={isStopping}
            queuedTray={
              pane.queue && (
                <QueuedInputsView
                  key={sessionId}
                  apiBase={apiBase}
                  embedded
                  startDisabled={pending || submissionBlocked || !!activeTurnId}
                  {...pane.queue}
                />
              )
            }
            notices={sideNotices}
            onSubmit={onSubmit}
            onCancel={onCancel}
            submissionBlocked={submissionBlocked}
            fileSearchRoot={workspaceRoot}
            label={t("Message side chat")}
            sendLabel="Send side chat message"
            stopLabel="Stop side chat"
          />
        </NativeConversationPane>
      )}
    </div>
  )
}
