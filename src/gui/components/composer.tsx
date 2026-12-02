import { useCallback, useContext, useRef, useState } from "react"
import { GOAL_DIRECTIVE } from "../../protocol/directives.ts"
import { canResumeTurn } from "../../protocol/turn-recovery.ts"
import {
  inputContentAttachments,
  inputContentText,
} from "../../protocol/user-input.ts"
import { discardDraftAttachments } from "../composer-attachments.ts"
import { ConversationScrollContext } from "../hooks/conversation-scroll-context.ts"
import {
  type ComposerRoute,
  useComposerRoute,
} from "../hooks/use-composer-route.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import {
  attachmentInputDraft,
  sameInputDraft,
  textInputDraft,
  trimInputDraft,
} from "../input-draft.ts"
import { getAppRpcClient } from "../lib/rpc-client.ts"
import { usePreferencesStore } from "../store/preferences-store.ts"
import {
  useExecutionView,
  useProvidersStore,
  useSessionStore,
  useSidebarStore,
  useUiOverlayStore,
} from "../store/renderer-stores.ts"
import { selectCurrentThreadId } from "../store/session-state.ts"
import { useThreadScopeState } from "../store/thread-scope-store.ts"
import { useWorkspaceStore } from "../store/workspace-store.ts"
import {
  type ComposerAttachmentImport,
  ComposerSurface,
} from "./composer-surface.tsx"
import { ContextWindowIndicator } from "./context-window-indicator.tsx"
import { ModelSelector } from "./model-selector.tsx"
import { SessionCommandPanel } from "./session-command-panel.tsx"

export function Composer({ route }: Readonly<{ route?: ComposerRoute }> = {}) {
  const { t } = useTranslation()
  const ownRoute = useComposerRoute(route === undefined)
  const { effectiveModel, preview } = route ?? ownRoute
  const conversationScroll = useContext(ConversationScrollContext)
  const draft =
    useSessionStore((state) => state.promptDraft) ?? textInputDraft("")
  const excerpts = useSessionStore((state) => state.promptExcerpts)
  const removePromptExcerpt = useSessionStore(
    (state) => state.removePromptExcerpt,
  )
  const updatePromptExcerpt = useSessionStore(
    (state) => state.updatePromptExcerpt,
  )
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
  const providers = useProvidersStore((state) => state.providers)
  const inFlightActions = useSessionStore((state) => state.inFlightActions)
  const sendShortcut = usePreferencesStore((state) => state.sendShortcut)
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
  const openGoalDialog = useUiOverlayStore((state) => state.openGoalDialog)
  const view = useExecutionView()
  const lastTurn = Object.entries(view.turnTimings).at(-1)
  const [attachmentError, setAttachmentError] = useThreadScopeState<
    string | undefined
  >(`${apiBase}:${threadId}`, "composer.attachment-error", undefined)
  const [readingAttachments, setReadingAttachments] = useState(false)
  const workingDirectory = useSessionStore(
    (state) => state.selectedSession?.workingDirectory,
  )
  const projectRoot = useSidebarStore(
    (state) =>
      state.projects.find((project) => project.id === state.currentProject)
        ?.roots[0],
  )
  const fileSearchCwd = workingDirectory ?? projectRoot
  // The @-mention picker fetches the workspace index once per directory and
  // filters it locally; rescanning ripgrep per keystroke is slow enough on
  // large repos that the picker could return nothing at all.
  const fileIndexes = useRef(new Map<string, Promise<readonly string[]>>())
  const contextIndexes = useRef(
    new WeakMap<
      readonly string[],
      { paths: readonly string[]; directories: ReadonlySet<string> }
    >(),
  )
  const getFileIndex = useCallback(async () => {
    if (fileSearchCwd === undefined) return []
    const key = `${apiBase}${fileSearchCwd}`
    let index = fileIndexes.current.get(key)
    if (index === undefined) {
      index = getAppRpcClient(apiBase)
        .request("workspace/findFiles", {
          cwd: fileSearchCwd,
          query: "",
          limit: 20_000,
        })
        .then((response) => response.paths)
      fileIndexes.current.set(key, index)
      index.catch(() => fileIndexes.current.delete(key))
    }
    return index
  }, [fileSearchCwd, apiBase])
  const searchFiles = useCallback(
    async (query: string) => {
      const index = await getFileIndex()
      let contextIndex = contextIndexes.current.get(index)
      if (!contextIndex) {
        const directories = new Set<string>()
        for (const path of index) {
          const parts = path.split("/")
          for (let end = 1; end < parts.length; end++)
            directories.add(parts.slice(0, end).join("/"))
        }
        contextIndex = { paths: [...directories, ...index], directories }
        contextIndexes.current.set(index, contextIndex)
      }
      return rankFileMatches(contextIndex.paths, query, 20).map((path) => ({
        name: path.split("/").at(-1) ?? path,
        path,
        kind: (contextIndex.directories.has(path) ? "folder" : "file") as
          | "folder"
          | "file",
      }))
    },
    [getFileIndex],
  )
  const routeError =
    preview?.available === false
      ? (preview.rejections[0]?.message ??
        t("No connected account can run this model selection."))
      : undefined
  const modelEntry = providers
    .find((provider) => provider.name === effectiveModel?.provider)
    ?.models.find((model) => model.id === effectiveModel?.model)
  const supportsImages =
    modelEntry === undefined
      ? true
      : ((preview?.inputModalities ?? modelEntry.inputModalities)?.includes(
          "image",
        ) ?? false)
  const contextTokens = view.contextTokens
  // The snapshot pairs tokens with the window of the model that produced
  // them. Records written before capacity was persisted fall back to the
  // selected model's catalog window only when the model still matches.
  const contextCapacity =
    contextTokens?.capacityTokens ??
    (contextTokens !== undefined &&
    effectiveModel !== undefined &&
    contextTokens.provider === effectiveModel.provider &&
    contextTokens.model === effectiveModel.model
      ? modelEntry?.effectiveContextWindowTokens
      : undefined)

  const importAttachments: ComposerAttachmentImport = async (
    prepare,
    validate,
  ) => {
    setReadingAttachments(true)
    let importSessionId = sessionId
    const importIntentRevision =
      useSessionStore.getState().sessionSelectionIntentRevision
    let cleanup: (() => Promise<void>) | undefined
    try {
      // Reject unusable files before a lazy createSession can litter an
      // empty session.
      validate?.()
      const prepared = await prepare()
      if (prepared === undefined) return
      cleanup = prepared.cleanup
      const currentSessionId = useSessionStore.getState().selection.sessionId
      if (importSessionId === undefined) importSessionId = currentSessionId
      const next = await prepared.collect(importSessionId)
      const current = useSessionStore.getState()
      if (
        current.sessionSelectionIntentRevision !== importIntentRevision ||
        (current.selection.sessionId !== currentSessionId &&
          !(
            sessionId === undefined &&
            currentSessionId === undefined &&
            current.selection.sessionId !== undefined
          ))
      ) {
        await discardDraftAttachments(next, apiBase)
        return
      }
      return next
    } catch (error) {
      const current = useSessionStore.getState()
      const stillSelected =
        current.selection.sessionId === sessionId &&
        current.sessionSelectionIntentRevision === importIntentRevision
      if (stillSelected) {
        setAttachmentError(
          error instanceof Error
            ? error.message
            : t("Images could not be attached."),
        )
      }
    } finally {
      if (cleanup !== undefined) {
        try {
          await cleanup()
        } catch (error) {
          setAttachmentError(
            error instanceof Error
              ? error.message
              : t("Image selection could not be released."),
          )
        }
      }
      setReadingAttachments(false)
    }
  }

  const activeTurnId = view.activeTurnId
  return (
    <ComposerSurface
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
      activeTurnId={activeTurnId}
      supportsImages={supportsImages}
      historyParts={view.entries.flatMap((entry) =>
        entry.kind === "user_input" ? [entry.content] : [],
      )}
      isCurrentDraft={(expected) => {
        const current = useSessionStore.getState()
        return (
          current.apiBase === apiBase &&
          selectCurrentThreadId(current) === threadId &&
          sameInputDraft(current.promptDraft ?? textInputDraft(""), expected)
        )
      }}
      setPromptDraft={setPromptDraft}
      removePromptExcerpt={(id) => {
        if (
          useSessionStore.getState().sessionSelectionIntentRevision ===
          selectionRevision
        )
          removePromptExcerpt(id)
      }}
      updatePromptExcerpt={(excerpt) => {
        if (
          useSessionStore.getState().sessionSelectionIntentRevision ===
          selectionRevision
        )
          updatePromptExcerpt(excerpt)
      }}
      onSubmit={(parts, mode) => {
        const text = inputContentText(parts)
        const images = inputContentAttachments(parts)
        conversationScroll?.jumpToBottom()
        if (images.length === 0 && excerpts.length === 0) {
          if (text === "/status" || text === "/mcp") {
            useUiOverlayStore
              .getState()
              .openCommandPanel(text.slice(1) as "status" | "mcp")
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
          if (text === "/rename" && sessionId) {
            useUiOverlayStore.getState().openRenameDialog()
            setPromptDraft(textInputDraft(""))
            return
          }
          if (text === "/usage") {
            useUiOverlayStore.getState().openSettings("subscriptions")
            setPromptDraft(textInputDraft(""))
            return
          }
          if (/^\/side(?:\s|$)/.test(text)) {
            const question = text.slice(5).trim()
            const project = useSidebarStore.getState()
            const parent = useSessionStore.getState().selectedSession
            const cwd =
              parent?.workingDirectory ??
              project.projects.find(
                (item) => item.id === project.currentProject,
              )?.roots[0]
            const projectId = parent?.projectId ?? project.currentProject
            useWorkspaceStore.getState().addTab("chat", sessionId, {
              ...(question ? { question } : {}),
              ...(cwd ? { cwd } : {}),
              ...(projectId ? { projectId } : {}),
            })
            setPromptDraft(textInputDraft(""))
            return
          }
          if (sessionId && (text === "/archive" || text === "/pin")) {
            const selected = useSessionStore.getState().selectedSession
            if (!selected) return
            void changeSidebar({
              type: "session",
              sessionId,
              ...(text === "/archive"
                ? { archived: true }
                : {
                    sectionId:
                      selected.sectionId === "pinned" ? null : "pinned",
                  }),
            }).then((changed) => {
              if (
                changed &&
                useSessionStore.getState().selection.sessionId === sessionId &&
                useSessionStore.getState().sessionSelectionIntentRevision ===
                  selectionRevision &&
                sameInputDraft(
                  trimInputDraft(
                    useSessionStore.getState().promptDraft ??
                      textInputDraft(""),
                  ),
                  parts,
                )
              )
                setPromptDraft(textInputDraft(""))
            })
            return
          }
          if (text === "/init") {
            const cwd =
              useSessionStore.getState().selectedSession?.workingDirectory ??
              useSidebarStore
                .getState()
                .projects.find(
                  (project) =>
                    project.id === useSidebarStore.getState().currentProject,
                )?.roots[0]
            if (!cwd) {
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
              setPromptDraft(attachmentInputDraft(parts.attachments))
              openGoalDialog()
              return
            }
            const saved = await setGoal({
              sessionId: goalSessionId,
              objective: goalCommand,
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
        void admitInput(parts, mode)
      }}
      onCancel={() => {
        if (activeTurnId) void cancelTurn(activeTurnId)
      }}
      onResume={
        sessionId !== undefined &&
        lastTurn !== undefined &&
        canResumeTurn(lastTurn[1].outcome)
          ? () => {
              conversationScroll?.jumpToBottom()
              void resumeTurn(lastTurn[0], effectiveModel)
            }
          : undefined
      }
      modelControls={
        <>
          <ContextWindowIndicator
            usedTokens={contextTokens?.activeContextTokens}
            capacity={contextCapacity}
          />
          <ModelSelector routePreview={{ value: preview }} />
        </>
      }
      importAttachments={importAttachments}
      readingAttachments={readingAttachments}
      submissionBlocked={routeError !== undefined}
      attachmentError={attachmentError ?? routeError}
      onAttachmentError={setAttachmentError}
      searchFiles={fileSearchCwd ? searchFiles : undefined}
      fileSearchRoot={fileSearchCwd}
      placeholder={
        sessionId === undefined
          ? t("Describe what you want to work on")
          : activeTurnId !== undefined
            ? sendShortcut === "enter"
              ? t("Steer this turn · ⌘ / Ctrl + Enter queues for the next")
              : t("⌘ / Ctrl + Enter steers · Shift + ⌘ / Ctrl + Enter queues")
            : t("Ask anything")
      }
    />
  )
}

function rankFileMatches(
  index: readonly string[],
  query: string,
  limit: number,
): string[] {
  const needle = query.toLowerCase()
  return index
    .flatMap((path) => {
      if (needle.length === 0) return [{ path, rank: 1 }]
      const name = path.split("/").at(-1) ?? path
      if (name.toLowerCase().includes(needle)) return [{ path, rank: 0 }]
      return path.toLowerCase().includes(needle) ? [{ path, rank: 1 }] : []
    })
    .sort(
      (left, right) =>
        left.rank - right.rank ||
        left.path.length - right.path.length ||
        left.path.localeCompare(right.path),
    )
    .slice(0, limit)
    .map((entry) => entry.path)
}
