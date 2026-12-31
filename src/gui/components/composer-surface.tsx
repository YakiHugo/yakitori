import {
  ArrowUp,
  FolderSearch,
  ImagePlus,
  LoaderCircle,
  MessageSquarePlus,
  Play,
  Plus,
  Target,
  X,
} from "lucide-react"
import {
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react"
import type { ApiSkillSummary } from "../../protocol/application.ts"
import type { UserAttachment } from "../../protocol/asset-types.ts"
import { assetSourceKey } from "../../protocol/asset-types.ts"
import type { ContextExcerpt } from "../../protocol/input-context.ts"
import type { ModelRoutePreview } from "../../protocol/model-routing.ts"
import type { InputDraft } from "../../protocol/user-input.ts"
import {
  inputContentAttachments,
  inputContentText,
} from "../../protocol/user-input.ts"
import {
  appendAttachmentFiles,
  appendPickedAttachments,
  attachmentUrl,
  discardDraftAttachments,
  discardPickedAttachments,
  pickAttachmentFiles,
  pickAttachments as selectAttachments,
  validateAttachmentFiles,
} from "../composer-attachments.ts"
import {
  browserTabMentionTarget,
  sessionMentionTarget,
} from "../../shared/prompt-mentions.ts"
import { useComposerMentionSources } from "../hooks/use-composer-mention-sources.ts"
import { useDictation } from "../hooks/use-dictation.ts"
import { useWorkspaceFileSearch } from "../hooks/use-workspace-file-search.ts"
import { translate, useTranslation } from "../i18n/use-translation.ts"
import { inputAttachmentOwnership } from "../input-attachment-ownership.ts"
import { textInputDraft, trimInputDraft } from "../input-draft.ts"
import { isUnmodifiedEscape } from "../lib/escape-key.ts"
import { usePreferencesStore } from "../store/preferences-store.ts"
import {
  composerScopeKey,
  registerThreadScopeDisposer,
  useThreadScopeState,
} from "../store/thread-scope-store.ts"
import { spinActivityIcon } from "./activity-motion.ts"
import {
  type ComposerCommand,
  type ComposerSuggestion,
  ComposerSuggestions,
  isSuggestionDisabled,
} from "./composer-suggestions.tsx"
import { ContextExcerpts } from "./context-excerpts.tsx"
import { DictationBar, DictationButton } from "./dictation-bar.tsx"
import type { ExcerptTone } from "./excerpt-source.tsx"
import { ComposerNoticeTray, type NoticeItem } from "./notice-primitives.tsx"
import { ImageLightbox } from "./image-lightbox.tsx"
import { VideoAttachmentCard } from "./video-attachment.tsx"
import { openPdfAttachment, PdfAttachmentCard } from "./pdf-attachment.tsx"
import {
  browserTabMentionText,
  fileMentionText,
  promptPartsText,
  sessionMentionText,
  skillMentionText,
} from "./prompt-document.ts"
import { PromptEditor, type PromptEditorHandle } from "./prompt-editor.tsx"
import { Button } from "./ui/button.tsx"

const NO_COMMANDS: readonly ComposerCommand[] = []

function shortDirectoryLabel(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean)
  return parts.at(-1) ?? path
}

function hostFromUrl(url: string | undefined): string {
  if (!url) return ""
  try {
    return new URL(url).host || url
  } catch {
    return url
  }
}

function nextEnabledSuggestionIndex(
  items: readonly ComposerSuggestion[],
  current: number,
  delta: 1 | -1,
): number {
  if (items.length === 0) return 0
  for (let step = 1; step <= items.length; step++) {
    const candidate = (current + delta * step + items.length) % items.length
    const item = items[candidate]
    if (item && !isSuggestionDisabled(item)) return candidate
  }
  return 0
}

function firstEnabledSuggestionIndex(
  items: readonly ComposerSuggestion[],
): number {
  const index = items.findIndex((item) => !isSuggestionDisabled(item))
  return index === -1 ? 0 : index
}

function matchesActionQuery(query: string, ...terms: string[]): boolean {
  const needle = query.trim().toLowerCase()
  if (!needle) return true
  return terms.some((term) => term.toLowerCase().includes(needle))
}

export type ComposerAttachmentImport = (
  prepare: () => Promise<
    | {
        collect(sessionId?: string): Promise<readonly UserAttachment[]>
        cleanup?: (() => Promise<void>) | undefined
      }
    | undefined
  >,
  validate?: () => void,
) => Promise<readonly UserAttachment[] | undefined>

// Session creation and submission belong to the caller. Editor behavior and
// presentation are shared by the main conversation and temporary chats.
export function ComposerSurface({
  sessionId,
  parentSessionId,
  engineId,
  editorKey,
  draft: parts,
  excerptOwnerId,
  excerptTone,
  excerpts,
  selectionSummary,
  sessionSkills,
  sessionSkillsError,
  commandPanel,
  dismissCommandPanel,
  apiBase,
  focusRevision = 0,
  busy = false,
  submissionBlocked = false,
  sending = false,
  editableWhileSending = false,
  stopping = false,
  activeTurnId,
  supportsImages = true,
  videoRoute,
  historyParts,
  isCurrentDraft,
  setPromptDraft,
  removePromptExcerpt,
  updatePromptExcerpt,
  onSubmit,
  onCancel,
  onResume,
  modelControls,
  modeControls,
  importAttachments,
  readingAttachments,
  inFlightAttachments,
  attachmentError,
  onAttachmentError,
  notices,
  queuedTray,
  fileSearchRoot,
  label,
  sideChatTarget,
  canSteer = true,
  className = "conversation-composer-footer pt-3 pb-3",
  commands = NO_COMMANDS,
  allowAttachments = true,
  onOpenGoal,
  onOpenSideChat,
  sendLabel,
  stopLabel,
}: Readonly<{
  sessionId?: string | undefined
  parentSessionId?: string | undefined
  engineId?: string | undefined
  editorKey?: string | number | undefined
  draft: InputDraft
  excerptOwnerId?: string
  excerptTone?: ExcerptTone | undefined
  excerpts: readonly ContextExcerpt[]
  selectionSummary?: ReactNode
  sessionSkills: readonly ApiSkillSummary[]
  sessionSkillsError?: string | undefined
  commandPanel?: ReactNode
  dismissCommandPanel?: () => void
  apiBase: string
  focusRevision?: number
  busy?: boolean
  submissionBlocked?: boolean
  sending?: boolean
  editableWhileSending?: boolean
  stopping?: boolean
  activeTurnId?: string | undefined
  supportsImages?: boolean
  videoRoute?: ModelRoutePreview | undefined
  historyParts: readonly InputDraft[]
  isCurrentDraft(expected: InputDraft): boolean
  setPromptDraft(parts: InputDraft): void
  removePromptExcerpt(id: string): void
  updatePromptExcerpt(excerpt: ContextExcerpt): void
  onSubmit(parts: InputDraft, mode?: "auto" | "queue"): void
  onCancel(): void
  onResume?: (() => void) | undefined
  modelControls: ReactNode
  modeControls?: ReactNode
  importAttachments: ComposerAttachmentImport
  readingAttachments: boolean
  inFlightAttachments?: readonly UserAttachment[] | undefined
  attachmentError?: string | undefined
  onAttachmentError(error: string | undefined): void
  notices?: readonly NoticeItem[] | undefined
  queuedTray?: ReactNode
  fileSearchRoot?: string | undefined
  label?: string
  sideChatTarget?: string
  canSteer?: boolean
  className?: string
  commands?: readonly ComposerCommand[]
  allowAttachments?: boolean
  onOpenGoal?: (() => void) | undefined
  onOpenSideChat?: (() => void) | undefined
  sendLabel?: string
  stopLabel?: string
}>) {
  const { t } = useTranslation()
  const searchFiles = useWorkspaceFileSearch(apiBase, fileSearchRoot)
  const suggestionsId = useId()
  const sendShortcut = usePreferencesStore((state) => state.sendShortcut)
  const placeholder =
    activeTurnId !== undefined
      ? !canSteer
        ? t("Queue a follow-up for after this reply")
        : sendShortcut === "enter"
          ? t("Steer this turn · ⌘ / Ctrl + Enter queues for the next")
          : t("⌘ / Ctrl + Enter steers · Shift + ⌘ / Ctrl + Enter queues")
      : sideChatTarget
        ? t("Ask in this side chat")
        : sessionId === undefined
          ? t("Describe what you want to work on")
          : t("Ask anything")
  const draft = promptPartsText(parts)
  const attachments = inputContentAttachments(parts)
  const composerScopeId = composerScopeKey(apiBase, editorKey ?? sessionId)
  const editorRef = useRef<PromptEditorHandle | null>(null)
  const importTail = useRef(Promise.resolve())
  const importCount = useRef(0)
  const [importsPending, setImportsPending] = useState(false)
  const surfaceRef = useRef<HTMLElement>(null)
  const dictationDisabled = sending || importsPending || readingAttachments
  const dictation = useDictation(editorRef, surfaceRef, dictationDisabled, {
    apiBase,
    cwd: fileSearchRoot,
  })
  const dictating = dictation.phase !== undefined
  const contextPanelRef = useRef<HTMLDivElement>(null)
  const addContextRef = useRef<HTMLButtonElement>(null)
  const menuSession = useRef(sessionId)
  const [addMenuOpen, setAddMenuOpen] = useState(false)
  const [addHighlight, setAddHighlight] = useState(0)
  const [previewIndex, setPreviewIndex] = useState<number>()
  const [historyNavigation, setHistoryNavigation] = useThreadScopeState<
    | Readonly<{
        sessionId: string | undefined
        stepsBack: number
        savedDraft: InputDraft
      }>
    | undefined
  >(composerScopeId, "composer.history", undefined)
  // A recalled input temporarily replaces the editor, but this surface still
  // owns the unsent snapshot, including across session-keyed editor remounts.
  const parkedOwner = useRef<InputDraft | undefined>(undefined)
  const currentOwner = useRef({
    parts,
    apiBase,
    onAttachmentError,
    inFlightAttachments,
  })
  useLayoutEffect(() => {
    currentOwner.current = {
      parts,
      apiBase,
      onAttachmentError,
      inFlightAttachments,
    }
  })
  const releaseParked = useCallback(
    (previous: InputDraft, next: InputDraft = textInputDraft("")) => {
      const live = new Set([
        ...[currentOwner.current.parts, next].flatMap((draft) =>
          inputAttachmentOwnership
            .resolveDraft(currentOwner.current.apiBase, draft)
            .attachments.map((attachment) => assetSourceKey(attachment.file)),
        ),
        ...(currentOwner.current.inFlightAttachments ?? []).map((attachment) =>
          assetSourceKey(attachment.file),
        ),
      ])
      const unused = inputContentAttachments(
        inputAttachmentOwnership.resolveDraft(
          currentOwner.current.apiBase,
          previous,
        ),
      ).filter(
        (image) =>
          !("url" in image.file) &&
          image.file.path.startsWith("attachments/staging/") &&
          !live.has(assetSourceKey(image.file)),
      )
      if (unused.length)
        void discardDraftAttachments(
          unused,
          currentOwner.current.apiBase,
        ).catch((error: unknown) =>
          currentOwner.current.onAttachmentError(
            error instanceof Error
              ? error.message
              : translate("Unused attachments could not be released."),
          ),
        )
    },
    [],
  )
  const historyScope = useRef(composerScopeId)
  useLayoutEffect(() => {
    const previous = parkedOwner.current
    const next = historyNavigation?.savedDraft
    const scopeChanged = historyScope.current !== composerScopeId
    historyScope.current = composerScopeId
    parkedOwner.current = next
    if (previous && previous !== next && !scopeChanged)
      releaseParked(previous, next)
  }, [composerScopeId, historyNavigation?.savedDraft, releaseParked])
  useEffect(() => {
    registerThreadScopeDisposer(composerScopeId, "composer-history", () => {
      if (parkedOwner.current) releaseParked(parkedOwner.current)
    })
  }, [composerScopeId, releaseParked])
  const [dismissedQuery, setDismissedQuery] = useState<string>()
  const [highlight, setHighlight] = useState<{ query: string; index: number }>()
  const [selection, setSelection] = useState({
    from: draft.length,
    to: draft.length,
  })
  const [fileMatches, setFileMatches] = useState<{
    key: string
    items: readonly Readonly<{
      name: string
      path: string
      kind?: "file" | "folder"
    }>[]
  }>()
  const cursor = selection.from
  const hasSelection = selection.from !== selection.to

  useLayoutEffect(() => {
    if (
      focusRevision > 0 &&
      !(
        document.activeElement instanceof HTMLElement &&
        document.activeElement.closest("[data-inline-rename]")
      )
    )
      editorRef.current?.focus()
  }, [focusRevision])

  useEffect(() => {
    if (menuSession.current !== sessionId) {
      menuSession.current = sessionId
      setAddMenuOpen(false)
    }
  }, [sessionId])

  useEffect(() => {
    if (!addMenuOpen) return
    const closeOnOutsideClick = (event: PointerEvent) => {
      if (
        event.target instanceof Node &&
        !contextPanelRef.current?.contains(event.target) &&
        !addContextRef.current?.contains(event.target)
      )
        setAddMenuOpen(false)
    }
    const closeOnEscape = (event: KeyboardEvent) => {
      if (isUnmodifiedEscape(event)) {
        event.preventDefault()
        setAddMenuOpen(false)
      }
    }
    document.addEventListener("pointerdown", closeOnOutsideClick)
    document.addEventListener("keydown", closeOnEscape)
    return () => {
      document.removeEventListener("pointerdown", closeOnOutsideClick)
      document.removeEventListener("keydown", closeOnEscape)
    }
  }, [addMenuOpen])

  // Navigation parked for another session must not leak into this one.
  const activeHistoryNavigation =
    historyNavigation?.sessionId === sessionId ? historyNavigation : undefined

  const prefix = draft.slice(0, cursor)
  const token = /(?:^|[\s\uFFFC])([/$@])([\p{L}\p{N}_:./-]*)$/u.exec(prefix)
  const query = token?.[2] ?? ""
  const trigger = token?.[1]
  const tokenStart = cursor - query.length - 1
  const tokenEnd =
    cursor + (/^[\p{L}\p{N}_:./-]*/u.exec(draft.slice(cursor))?.[0].length ?? 0)
  const queryKey = `${sessionId}:${fileSearchRoot}:${tokenStart}:${trigger}:${query}`
  const menuOpen =
    !dictating &&
    token !== null &&
    !hasSelection &&
    dismissedQuery !== queryKey &&
    (trigger !== "/" || commands.length > 0)
  const mentionSources = useComposerMentionSources({
    open: addMenuOpen || (menuOpen && trigger === "@"),
    query: addMenuOpen ? "" : trigger === "@" ? query : "",
    apiBase,
    sessionId,
    parentSessionId,
    engineId,
  })
  const filterSkills = (skillQuery: string): ComposerSuggestion[] =>
    [...sessionSkills]
      .sort((a, b) => a.name.localeCompare(b.name))
      .filter(
        (skill) =>
          !draft.includes(skillMentionText(skill)) &&
          `${skill.name} ${skill.description}`
            .toLowerCase()
            .includes(skillQuery.toLowerCase()),
      )
      .map((skill) => ({
        kind: "skill",
        name: skill.name,
        description: skill.description,
        skill,
      }))
  const matchingSkills = filterSkills(query)
  const buildContextSuggestions = (
    contextQuery: string,
    includeFilesAction: boolean,
  ): ComposerSuggestion[] => {
    const items: ComposerSuggestion[] = []
    if (includeFilesAction) {
      items.push({
        kind: "action",
        id: "files",
        name: t("Files and folders"),
        ariaLabel: t("Files and folders"),
        description: searchFiles
          ? t("Type to search files or conversations")
          : t("Select a project to browse"),
        icon: FolderSearch,
        disabled: !searchFiles,
        onSelect: () => {
          setAddMenuOpen(false)
          if (!searchFiles) return
          const padBefore =
            selection.from > 0 && !/\s/u.test(draft[selection.from - 1] ?? "")
              ? " "
              : ""
          const padAfter =
            selection.to < draft.length &&
            !/\s/u.test(draft[selection.to] ?? "")
              ? " "
              : ""
          editorRef.current?.replaceRange(
            selection.from,
            selection.to,
            `${padBefore}@${padAfter}`,
            padBefore.length + 1,
          )
        },
      })
    }
    if (
      allowAttachments &&
      matchesActionQuery(
        contextQuery,
        t("Images, videos or PDFs"),
        "images",
        "video",
        "pdf",
        "attachment",
        t("Attach from your computer"),
      )
    ) {
      items.push({
        kind: "action",
        id: "attachments",
        name: t("Images, videos or PDFs"),
        ariaLabel: t("Add images, videos or PDFs"),
        description: t("Attach from your computer"),
        shortcut: "⌘U",
        icon: ImagePlus,
        onSelect: () => {
          void pickAttachments()
        },
      })
    }
    if (
      onOpenGoal &&
      matchesActionQuery(
        contextQuery,
        t("Goal"),
        "goal",
        t("Set a persistent goal for this session"),
      )
    ) {
      items.push({
        kind: "action",
        id: "goal",
        name: t("Goal"),
        description: t("Set a persistent goal for this session"),
        icon: Target,
        onSelect: () => {
          setAddMenuOpen(false)
          onOpenGoal()
        },
      })
    }
    if (
      onOpenSideChat &&
      matchesActionQuery(
        contextQuery,
        t("New side chat"),
        "side",
        t("Side chat"),
        t("Explore in a parallel side chat"),
      )
    ) {
      items.push({
        kind: "action",
        id: "side-chat",
        name: t("New side chat"),
        description: t("Explore in a parallel side chat"),
        icon: MessageSquarePlus,
        onSelect: () => {
          setAddMenuOpen(false)
          onOpenSideChat()
        },
      })
    }
    for (const chat of mentionSources.sideChats) {
      if (draft.includes(sessionMentionTarget("side_chat", chat.id))) continue
      items.push({
        kind: "side_chat",
        name: chat.title,
        description: "",
        sessionId: chat.id,
        running: chat.running,
        open: chat.open,
      })
    }
    items.push(...filterSkills(contextQuery))
    for (const conversation of mentionSources.conversations) {
      if (draft.includes(sessionMentionTarget("session", conversation.id)))
        continue
      items.push({
        kind: "session",
        name: conversation.title,
        description: conversation.workingDirectory
          ? shortDirectoryLabel(conversation.workingDirectory)
          : "",
        sessionId: conversation.id,
        engineLabel: conversation.engineLabel,
      })
    }
    for (const tab of mentionSources.browserTabs) {
      if (draft.includes(browserTabMentionTarget(tab.id))) continue
      items.push({
        kind: "browser_tab",
        name: tab.title,
        description: hostFromUrl(tab.url),
        tabId: tab.id,
        url: tab.url,
      })
    }
    return items
  }
  const addMenuItems: ComposerSuggestion[] = addMenuOpen
    ? buildContextSuggestions("", true)
    : []
  const fileSuggestions: ComposerSuggestion[] = (
    fileMatches?.key === queryKey ? fileMatches.items : []
  ).map((file) => ({
    kind: "file",
    name: file.name,
    description: file.path,
    file,
  }))
  const atBaseSuggestions: ComposerSuggestion[] =
    trigger === "@" ? buildContextSuggestions(query, false) : []
  const showTrailingFileHint =
    trigger === "@" &&
    query === "" &&
    searchFiles !== undefined &&
    atBaseSuggestions.length > 0
  const suggestions: ComposerSuggestion[] =
    trigger === "@"
      ? [...atBaseSuggestions, ...(showTrailingFileHint ? [] : fileSuggestions)]
      : [
          ...(trigger === "/" &&
          tokenStart === 0 &&
          draft.slice(tokenEnd).replaceAll("\uFFFC", "").trim().length === 0
            ? commands
                .filter(({ name }) =>
                  name.slice(1).toLowerCase().startsWith(query.toLowerCase()),
                )
                .map((command) => ({ ...command, kind: "command" as const }))
            : []),
          ...matchingSkills,
        ]
  const activeHighlight =
    highlight?.query === queryKey
      ? Math.min(highlight.index, Math.max(0, suggestions.length - 1))
      : firstEnabledSuggestionIndex(suggestions)
  const highlightedAddItem = addMenuItems[addHighlight]
  const activeAddHighlight =
    highlightedAddItem && !isSuggestionDisabled(highlightedAddItem)
      ? addHighlight
      : firstEnabledSuggestionIndex(addMenuItems)

  useLayoutEffect(() => {
    const panel = contextPanelRef.current
    const composer = panel?.parentElement
    if ((!menuOpen && !addMenuOpen) || !panel || !composer) return
    const updateAvailableHeight = () => {
      panel.style.setProperty(
        "--composer-popup-available",
        `${Math.max(72, composer.getBoundingClientRect().top - 12)}px`,
      )
    }
    updateAvailableHeight()
    const observer =
      typeof ResizeObserver === "undefined"
        ? undefined
        : new ResizeObserver(updateAvailableHeight)
    observer?.observe(composer)
    window.addEventListener("resize", updateAvailableHeight)
    window.addEventListener("scroll", updateAvailableHeight, true)
    return () => {
      observer?.disconnect()
      window.removeEventListener("resize", updateAvailableHeight)
      window.removeEventListener("scroll", updateAvailableHeight, true)
    }
  }, [menuOpen, addMenuOpen])

  useEffect(() => {
    if (trigger !== "@" || searchFiles === undefined || !menuOpen) return
    let current = true
    const timer = setTimeout(() => {
      void searchFiles(query).then(
        (items) => {
          if (current) setFileMatches({ key: queryKey, items })
        },
        () => {
          if (current) setFileMatches({ key: queryKey, items: [] })
        },
      )
    }, 150)
    return () => {
      current = false
      clearTimeout(timer)
    }
  }, [trigger, query, queryKey, menuOpen, searchFiles])

  const text = inputContentText(parts).trim()
  const previewAttachment =
    previewIndex === undefined ? undefined : attachments[previewIndex]
  const containsInput =
    text.length > 0 || attachments.length > 0 || excerpts.length > 0
  const attachmentBlockReason =
    attachments.length > 0 || excerpts.length > 0
      ? commands.find(({ name }) => name === text)?.blocksAttachments
      : undefined
  const videoBytes = attachments.reduce(
    (bytes, attachment) =>
      "storyboard" in attachment
        ? bytes + 4 * Math.ceil(attachment.sizeBytes / 3)
        : bytes,
    0,
  )
  const hasVideo = videoBytes > 0
  const videoInput = videoRoute?.nativeVideo
  const originalFor =
    videoInput &&
    (videoInput.mode === "hosted" || videoBytes < videoInput.maxRequestBytes)
      ? videoRoute?.target?.provider
      : undefined
  const canSend =
    containsInput &&
    (!hasVideo || supportsImages) &&
    !dictating &&
    !busy &&
    !sending &&
    !readingAttachments &&
    !importsPending &&
    attachmentBlockReason === undefined &&
    !submissionBlocked
  const canResume =
    !containsInput && onResume !== undefined && activeTurnId === undefined

  // Queue intent, not decoded bytes. The insertion belongs to the originating
  // editor, so navigation or replacing its draft also invalidates queued work.
  const enqueueAttachments = (
    prepare: Parameters<ComposerAttachmentImport>[0],
    validate?: () => void,
  ) => {
    const insertion = editorRef.current?.captureAttachmentInsertion()
    if (!insertion) return
    if (importCount.current++ === 0) onAttachmentError(undefined)
    setImportsPending(true)
    const operation = importTail.current.then(async () => {
      try {
        if (!insertion.isCurrent()) return
        const added = await importAttachments(prepare, validate)
        if (added?.length && !insertion.insert(added))
          await discardDraftAttachments(added, apiBase)
      } catch (error) {
        if (insertion.isCurrent())
          onAttachmentError(
            error instanceof Error
              ? error.message
              : t("Attachments could not be imported."),
          )
      } finally {
        insertion.cancel()
        if (--importCount.current === 0) setImportsPending(false)
      }
    })
    importTail.current = operation
  }

  const addFiles = (files: readonly File[]) => {
    if (!files.length || dictating) return
    enqueueAttachments(
      async () => ({
        collect: (importSessionId) =>
          appendAttachmentFiles([], importSessionId, files, apiBase),
      }),
      () => validateAttachmentFiles(files),
    )
  }

  const pickAttachments = () => {
    setAddMenuOpen(false)
    if (window.yakitoriDesktop === undefined) {
      // Opening the picker after importTail.then() loses the browser gesture.
      const selection = pickAttachmentFiles()
      enqueueAttachments(async () => {
        const files = await selection
        if (!files.length) return
        validateAttachmentFiles(files)
        return {
          collect: (importSessionId) =>
            appendAttachmentFiles([], importSessionId, files, apiBase),
        }
      })
      return
    }
    enqueueAttachments(async () => {
      const selection = await selectAttachments()
      if (selection === undefined) return
      return {
        collect: (importSessionId) =>
          appendPickedAttachments(
            [],
            importSessionId,
            selection.selectionId,
            apiBase,
          ),
        cleanup: () => discardPickedAttachments(selection.selectionId),
      }
    })
  }

  const insertInlineMentionAtSelection = (mention: string) => {
    const padBefore =
      selection.from > 0 && !/\s/u.test(draft[selection.from - 1] ?? "")
        ? " "
        : ""
    const padAfter =
      selection.to < draft.length && !/\s/u.test(draft[selection.to] ?? "")
        ? " "
        : " "
    editorRef.current?.replaceRange(
      selection.from,
      selection.to,
      `${padBefore}${mention}${padAfter}`,
    )
  }

  const pickAddMenuItem = (item: ComposerSuggestion): void => {
    if (isSuggestionDisabled(item)) return
    setAddMenuOpen(false)
    if (item.kind === "action") {
      item.onSelect()
      editorRef.current?.focus()
      return
    }
    if (item.kind === "side_chat") {
      insertInlineMentionAtSelection(
        sessionMentionText({
          kind: "side_chat",
          sessionId: item.sessionId,
          title: item.name,
        }),
      )
    } else if (item.kind === "session") {
      insertInlineMentionAtSelection(
        sessionMentionText({
          kind: "session",
          sessionId: item.sessionId,
          title: item.name,
        }),
      )
    } else if (item.kind === "browser_tab") {
      insertInlineMentionAtSelection(
        browserTabMentionText({
          kind: "browser_tab",
          tabId: item.tabId,
          title: item.name,
          url: item.url,
        }),
      )
    } else if (item.kind === "skill") {
      insertInlineMentionAtSelection(skillMentionText(item.skill))
    } else if (item.kind === "file") {
      insertInlineMentionAtSelection(fileMentionText(item.file))
    }
    editorRef.current?.focus()
  }

  const submit = (mode?: "auto" | "queue") => {
    if (!canSend) return
    setHistoryNavigation(undefined)
    dictation.clearError()
    onAttachmentError(undefined)
    // Preserve source metadata in durable history and admission identity.
    // Runtime projects it to the selected model before preparing image bytes.
    const draft = trimInputDraft(parts)
    if (!hasVideo) return onSubmit(draft, mode)
    // A recalled draft may have been submitted to a different connection.
    onSubmit(
      {
        ...draft,
        attachments: draft.attachments.map((attachment) => {
          if (!("storyboard" in attachment)) return attachment
          const { originalFor: _, ...video } = attachment
          return originalFor ? { ...video, originalFor } : video
        }),
      },
      mode,
    )
  }

  const pickCommand = (command: ComposerCommand): void => {
    if (command.completeOnly) {
      editorRef.current?.replaceRange(tokenStart, tokenEnd, `${command.name} `)
      return
    }
    // Complete in place if executing would replace an attachment or the
    // command is temporarily unavailable.
    if (
      attachments.length > 0 ||
      (command.requiresSession && sessionId === undefined) ||
      (!command.allowWhileBusy && (busy || sending)) ||
      (command.blocksAttachments !== undefined && excerpts.length > 0)
    ) {
      editorRef.current?.replaceRange(tokenStart, tokenEnd, command.name)
      return
    }
    setDismissedQuery(
      `${sessionId}:${fileSearchRoot}:0:/:${command.name.slice(1)}`,
    )
    // The caller clears the draft after the action succeeds. This preserves
    // the command when an asynchronous operation fails.
    const commandDraft = textInputDraft(command.name)
    setPromptDraft(commandDraft)
    onSubmit(commandDraft)
  }

  const pickSuggestion = (item: ComposerSuggestion): void => {
    if (isSuggestionDisabled(item)) return
    setDismissedQuery(queryKey)
    setHighlight(undefined)
    const trailingSpace = /^\s/u.test(draft.slice(tokenEnd)) ? "" : " "
    if (item.kind === "command") pickCommand(item)
    else if (item.kind === "action") {
      editorRef.current?.replaceRange(tokenStart, tokenEnd, "")
      item.onSelect()
    } else if (item.kind === "side_chat")
      editorRef.current?.replaceRange(
        tokenStart,
        tokenEnd,
        `${sessionMentionText({
          kind: "side_chat",
          sessionId: item.sessionId,
          title: item.name,
        })}${trailingSpace}`,
      )
    else if (item.kind === "session")
      editorRef.current?.replaceRange(
        tokenStart,
        tokenEnd,
        `${sessionMentionText({
          kind: "session",
          sessionId: item.sessionId,
          title: item.name,
        })}${trailingSpace}`,
      )
    else if (item.kind === "browser_tab")
      editorRef.current?.replaceRange(
        tokenStart,
        tokenEnd,
        `${browserTabMentionText({
          kind: "browser_tab",
          tabId: item.tabId,
          title: item.name,
          url: item.url,
        })}${trailingSpace}`,
      )
    else if (item.kind === "file")
      editorRef.current?.replaceRange(
        tokenStart,
        tokenEnd,
        `${fileMentionText(item.file)}${trailingSpace}`,
      )
    else
      editorRef.current?.replaceRange(
        tokenStart,
        tokenEnd,
        `${skillMentionText(item.skill)} `,
      )
    editorRef.current?.focus()
  }

  const handleDraftKeyDown = (event: globalThis.KeyboardEvent): boolean => {
    if (event.isComposing || event.keyCode === 229) return false
    if (dictating) return false
    if (event.key === "Escape" && !isUnmodifiedEscape(event)) return false
    if (
      (event.metaKey || event.ctrlKey) &&
      !event.altKey &&
      !event.shiftKey &&
      event.key.toLowerCase() === "u" &&
      allowAttachments &&
      !sending &&
      !readingAttachments
    ) {
      event.preventDefault()
      setAddMenuOpen(false)
      setDismissedQuery(queryKey)
      void pickAttachments()
      return true
    }
    if (addMenuOpen) {
      if (event.key === "Escape") {
        event.preventDefault()
        event.stopPropagation()
        setAddMenuOpen(false)
        return true
      }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault()
        setAddHighlight(
          nextEnabledSuggestionIndex(
            addMenuItems,
            activeAddHighlight,
            event.key === "ArrowDown" ? 1 : -1,
          ),
        )
        return true
      }
      const item = addMenuItems[activeAddHighlight]
      if (
        item &&
        !isSuggestionDisabled(item) &&
        ((event.key === "Enter" && !event.shiftKey) || event.key === "Tab")
      ) {
        event.preventDefault()
        pickAddMenuItem(item)
        return true
      }
    }
    if (!menuOpen && commandPanel && event.key === "Escape") {
      event.preventDefault()
      dismissCommandPanel?.()
      return true
    }
    if (menuOpen) {
      if (event.key === "Escape") {
        event.preventDefault()
        event.stopPropagation()
        setDismissedQuery(queryKey)
        return true
      }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault()
        if (suggestions.length > 0)
          setHighlight({
            query: queryKey,
            index: nextEnabledSuggestionIndex(
              suggestions,
              activeHighlight,
              event.key === "ArrowDown" ? 1 : -1,
            ),
          })
        return true
      }
      const item = suggestions[activeHighlight]
      if (
        item &&
        !isSuggestionDisabled(item) &&
        ((event.key === "Enter" && !event.shiftKey) || event.key === "Tab")
      ) {
        event.preventDefault()
        pickSuggestion(item)
        return true
      }
    }
    if (event.key === "Escape" && (dictation.error || attachmentError)) {
      event.preventDefault()
      event.stopPropagation()
      dictation.clearError()
      onAttachmentError(undefined)
      return true
    }
    if (event.key === "ArrowUp") {
      const cursorAtStart = cursor === 0 && !hasSelection
      if (activeHistoryNavigation === undefined && !cursorAtStart) return false
      event.preventDefault()
      const stepsBack = (activeHistoryNavigation?.stepsBack ?? 0) + 1
      const entry = historyParts[historyParts.length - stepsBack]
      if (entry === undefined) return false
      setHistoryNavigation({
        sessionId,
        stepsBack,
        savedDraft: activeHistoryNavigation?.savedDraft ?? parts,
      })
      setPromptDraft(entry)
      return true
    }
    if (event.key === "ArrowDown" && activeHistoryNavigation !== undefined) {
      event.preventDefault()
      const stepsBack = activeHistoryNavigation.stepsBack - 1
      if (stepsBack === 0) {
        setPromptDraft(activeHistoryNavigation.savedDraft)
        setHistoryNavigation(undefined)
        return true
      }
      const entry = historyParts[historyParts.length - stepsBack]
      if (entry === undefined) return false
      setHistoryNavigation({ ...activeHistoryNavigation, stepsBack })
      setPromptDraft(entry)
      return true
    }
    if (event.key === "Enter" && !event.altKey) {
      const mod = event.metaKey || event.ctrlKey
      // Queue-for-next-turn gestures: Mod+Enter in enter mode (plain Enter
      // already sends); Shift+Mod+Enter in mod-enter mode (the plain chord
      // is already "send"). Sending steers an active Turn; queueing runs the
      // input as the next Turn.
      const queue =
        mod && (sendShortcut === "enter" ? !event.shiftKey : event.shiftKey)
      if (queue) {
        event.preventDefault()
        submit(activeTurnId === undefined ? undefined : "queue")
        return true
      }
      if (!event.shiftKey && (sendShortcut === "enter" || mod)) {
        event.preventDefault()
        submit()
        return true
      }
    }
    return false
  }

  useEffect(() => {
    if (attachmentError === undefined) return
    const timer = setTimeout(() => onAttachmentError(undefined), 4500)
    return () => clearTimeout(timer)
  }, [attachmentError, onAttachmentError])

  const trayNotices: NoticeItem[] = [
    ...(notices ?? []),
    ...(dictation.error
      ? [
          {
            id: "composer:dictation-error",
            tone: "error" as const,
            role: "alert" as const,
            message: dictation.error.message,
            ...(dictation.error.pane
              ? {
                  action: {
                    label: t("Open System Settings"),
                    kind: "link" as const,
                    onClick: dictation.openSettings,
                  },
                }
              : {}),
            onDismiss: dictation.clearError,
          },
        ]
      : []),
    ...(attachmentError === undefined
      ? []
      : [
          {
            id: "composer:attachment-error",
            tone: "error" as const,
            role: "alert" as const,
            message: attachmentError,
            onDismiss: () => onAttachmentError(undefined),
          },
        ]),
  ]

  return (
    <footer
      ref={surfaceRef}
      className={className}
      data-composer-surface=""
      data-dictation-surface=""
      data-dictating={dictating ? "" : undefined}
    >
      <form
        className="conversation-composer mx-auto w-full"
        onSubmit={(event) => {
          event.preventDefault()
          submit()
        }}
        onDragOver={(event) => {
          if (event.dataTransfer.types.includes("Files")) event.preventDefault()
        }}
        onDrop={(event) => {
          if (!event.dataTransfer.types.includes("Files")) return
          event.preventDefault()
          void addFiles(Array.from(event.dataTransfer.files))
        }}
      >
        {(queuedTray || trayNotices.length > 0) && (
          <div className="composer-dock-tray">
            {queuedTray}
            <ComposerNoticeTray items={trayNotices} embedded />
          </div>
        )}
        <div className="composer-card relative z-[2] overflow-visible rounded-[18px] border bg-card shadow-[0_1px_2px_color-mix(in_oklab,var(--foreground)_7%,transparent),0_8px_24px_-10px_color-mix(in_oklab,var(--foreground)_14%,transparent)] transition-shadow focus-within:shadow-[0_1px_2px_color-mix(in_oklab,var(--foreground)_8%,transparent),0_10px_30px_-10px_color-mix(in_oklab,var(--foreground)_20%,transparent)]">
          <div
            ref={contextPanelRef}
            hidden={dictating || (!addMenuOpen && !menuOpen && !commandPanel)}
            aria-hidden={
              dictating || (!addMenuOpen && !menuOpen && !commandPanel)
            }
            inert={dictating || (!addMenuOpen && !menuOpen && !commandPanel)}
            className="composer-suggestion-panel absolute bottom-full left-0 z-20 mb-1.5 w-full overflow-hidden rounded-[20px] border bg-popover shadow-[0_12px_32px_-16px_color-mix(in_oklab,var(--foreground)_15%,transparent),0_2px_8px_-4px_color-mix(in_oklab,var(--foreground)_10%,transparent)]"
          >
            {addMenuOpen ? (
              <ComposerSuggestions
                id={`${suggestionsId}-add`}
                items={addMenuItems}
                activeIndex={activeAddHighlight}
                listLabel="Add context"
                showHeaders
                error={undefined}
                onHighlight={setAddHighlight}
                onPick={pickAddMenuItem}
              />
            ) : menuOpen ? (
              <ComposerSuggestions
                id={suggestionsId}
                items={suggestions}
                activeIndex={activeHighlight}
                listLabel={
                  trigger === "@"
                    ? "Context"
                    : trigger === "$"
                      ? "Skills"
                      : "Slash commands"
                }
                showHeaders={trigger === "@" || query.length === 0}
                trailingHint={
                  showTrailingFileHint
                    ? {
                        section: "Files and folders",
                        text: t("Type to search files or conversations"),
                      }
                    : undefined
                }
                error={trigger === "@" ? undefined : sessionSkillsError}
                emptyLabel={
                  trigger === "@"
                    ? query === ""
                      ? t("Type to search files or conversations")
                      : t("No matching context")
                    : undefined
                }
                onHighlight={(index) =>
                  setHighlight({ query: queryKey, index })
                }
                onPick={pickSuggestion}
              />
            ) : (
              commandPanel
            )}
          </div>
          <div
            className="composer-draft-slot"
            inert={dictating}
            aria-hidden={dictating || undefined}
          >
            <div className="composer-draft-content">
              {selectionSummary}
              <ContextExcerpts
                key={excerptOwnerId}
                ownerId={excerptOwnerId}
                tone={excerptTone}
                excerpts={excerpts}
                onRemove={removePromptExcerpt}
                onChange={updatePromptExcerpt}
              />
              {attachments.length > 0 ? (
                <div className="flex items-center gap-2 overflow-x-auto px-4 pt-3 pb-0.5">
                  {attachments.map((attachment, index) => (
                    <div
                      // biome-ignore lint/suspicious/noArrayIndexKey: Part slots distinguish repeated references to the same asset.
                      key={`${index}:${assetSourceKey(attachment.file)}`}
                      className={
                        attachment.mediaType === "application/pdf" ||
                        "storyboard" in attachment
                          ? "relative shrink-0 max-w-60"
                          : "group/image relative size-14 shrink-0 rounded-xl border bg-muted shadow-sm"
                      }
                    >
                      {"storyboard" in attachment ? (
                        <VideoAttachmentCard
                          attachment={attachment}
                          apiBase={apiBase}
                          compact
                        />
                      ) : attachment.mediaType === "application/pdf" ? (
                        <PdfAttachmentCard
                          attachment={attachment}
                          apiBase={apiBase}
                          compact
                          onError={onAttachmentError}
                        />
                      ) : (
                        <button
                          type="button"
                          aria-label={t("Preview {0}", attachment.name)}
                          onClick={() => setPreviewIndex(index)}
                          className="block size-full cursor-zoom-in overflow-hidden rounded-[calc(var(--radius-xl)-1px)]"
                        >
                          <img
                            src={attachmentUrl(attachment, apiBase)}
                            alt={attachment.name}
                            className="size-full object-cover"
                          />
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={sending || dictating}
                        aria-label={t("Remove {0}", attachment.name)}
                        onClick={() =>
                          editorRef.current?.removeAttachment(index)
                        }
                        className="absolute -top-1.5 -right-1.5 grid size-5 place-items-center rounded-full border border-white/80 bg-black/75 text-white shadow-sm transition-[transform,background-color] hover:scale-105 hover:bg-black focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <X className="size-3" />
                      </button>
                    </div>
                  ))}
                </div>
              ) : null}
              {hasVideo && !supportsImages ? (
                <p className="px-3 pt-2 text-xs text-amber-700 dark:text-amber-300">
                  {t(
                    "Choose a model that accepts videos or images to send this attachment.",
                  )}
                </p>
              ) : hasVideo &&
                (!originalFor || videoInput?.mode === "hosted") ? (
                <p className="px-3 pt-2 text-xs text-muted-foreground">
                  {originalFor
                    ? t(
                        "Steps with local tools will use timestamped images instead of the video.",
                      )
                    : t("Video will be sent as timestamped images.")}
                </p>
              ) : attachments.some(
                  (attachment) => attachment.mediaType !== "application/pdf",
                ) && !supportsImages ? (
                <p className="px-3 pt-2 text-xs text-amber-700 dark:text-amber-300">
                  {submissionBlocked
                    ? t(
                        "No connected account supports these images with the current model options. Change the model options or remove the images.",
                      )
                    : t(
                        "The selected model does not support images. Attachments will be omitted and the model will receive a notice.",
                      )}
                </p>
              ) : null}

              <PromptEditor
                key={composerScopeId}
                scopeKey={composerScopeId}
                ref={editorRef}
                label={label ?? t("Message the Mate")}
                value={parts}
                isCurrentDraft={isCurrentDraft}
                parkedParts={historyNavigation?.savedDraft}
                apiBase={apiBase}
                placeholder={placeholder}
                disabled={sending && !editableWhileSending}
                readOnly={dictating}
                onChange={(text, provisional) => {
                  if (!provisional) {
                    dismissCommandPanel?.()
                    setAddMenuOpen(false)
                    setDismissedQuery(undefined)
                    setHistoryNavigation(undefined)
                    dictation.clearError()
                    if (importCount.current === 0) onAttachmentError(undefined)
                  }
                  setPromptDraft(text)
                }}
                onSelection={(from, to) => {
                  setSelection({ from, to })
                }}
                menuOpen={menuOpen && !addMenuOpen}
                suggestionsId={suggestionsId}
                activeSuggestion={
                  menuOpen && !addMenuOpen && suggestions.length > 0
                    ? `${suggestionsId}-${activeHighlight}`
                    : undefined
                }
                onBlur={() => setDismissedQuery(queryKey)}
                onFocus={() => {
                  setDismissedQuery(undefined)
                  setAddMenuOpen(false)
                }}
                onOpenDocument={(document) => {
                  void openPdfAttachment(document, apiBase).catch(
                    (error: unknown) =>
                      onAttachmentError(
                        error instanceof Error
                          ? error.message
                          : t("Could not open PDF."),
                      ),
                  )
                }}
                onPasteAttachments={(images) => void addFiles(images)}
                onDiscardAttachments={(images) => {
                  const retained = new Set(
                    (inFlightAttachments ?? []).map((attachment) =>
                      assetSourceKey(attachment.file),
                    ),
                  )
                  const discardable = images.filter(
                    (image) => !retained.has(assetSourceKey(image.file)),
                  )
                  if (!discardable.length) return
                  void discardDraftAttachments(discardable, apiBase).catch(
                    (error: unknown) =>
                      onAttachmentError(
                        error instanceof Error
                          ? error.message
                          : t("Unused attachments could not be released."),
                      ),
                  )
                }}
                onKeyDown={handleDraftKeyDown}
              />
            </div>
          </div>
          <div className="composer-toolbar flex min-h-11 items-center justify-between gap-3 px-2.5 pb-2.5">
            {dictation.phase ? (
              <>
                <DictationBar
                  phase={dictation.phase}
                  meter={dictation.meter}
                  cancel={() => dictation.cancel()}
                  finish={dictation.finish}
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  disabled
                  aria-label={sendLabel ?? t("Send")}
                  className="size-7 rounded-full bg-muted text-muted-foreground disabled:opacity-60"
                >
                  <ArrowUp />
                </Button>
              </>
            ) : null}
            <div
              hidden={dictating}
              className="composer-toolbar-context relative flex items-center gap-1"
            >
              {(allowAttachments ||
                searchFiles ||
                onOpenGoal ||
                onOpenSideChat ||
                sessionId !== undefined) && (
                <Button
                  ref={addContextRef}
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  disabled={readingAttachments || sending}
                  aria-label={t("Add context")}
                  aria-expanded={addMenuOpen}
                  aria-controls={`${suggestionsId}-add`}
                  title={t("Add context")}
                  className={`relative size-7 rounded-full text-muted-foreground hover:text-foreground ${addMenuOpen ? "z-20" : ""}`}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => {
                    editorRef.current?.focus()
                    setAddHighlight(searchFiles ? 0 : 1)
                    setAddMenuOpen((open) => !open)
                    setDismissedQuery(queryKey)
                  }}
                >
                  {readingAttachments ? (
                    <LoaderCircle ref={spinActivityIcon} />
                  ) : (
                    <Plus
                      className={`transition-transform duration-150 ${addMenuOpen ? "rotate-45" : ""}`}
                    />
                  )}
                </Button>
              )}
              {modeControls}
            </div>

            <div
              hidden={dictating}
              className="composer-toolbar-actions flex min-w-0 items-center gap-1"
            >
              {modelControls}
              {dictation.available && (
                <DictationButton
                  disabled={dictationDisabled}
                  onClick={dictation.start}
                />
              )}
              {canResume ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  disabled={busy || sending || readingAttachments}
                  aria-busy={sending}
                  aria-label={sending ? t("Resuming") : t("Resume")}
                  title={t("Resume the interrupted turn")}
                  className="size-7 rounded-full border border-foreground/15 bg-foreground/12 text-foreground hover:bg-foreground/20 disabled:opacity-60"
                  onClick={onResume}
                >
                  {sending ? (
                    <LoaderCircle ref={spinActivityIcon} className="size-3.5" />
                  ) : (
                    <Play className="size-3.5 translate-x-[0.5px] fill-current" />
                  )}
                  <span className="sr-only">{t("Resume")}</span>
                </Button>
              ) : activeTurnId === undefined ? (
                <Button
                  type="submit"
                  variant={canSend ? "default" : "ghost"}
                  size="icon-sm"
                  disabled={!canSend}
                  aria-busy={sending}
                  aria-label={sending ? t("Sending") : (sendLabel ?? t("Send"))}
                  title={
                    sending
                      ? t("Sending…")
                      : (attachmentBlockReason ?? t("Send message"))
                  }
                  className={
                    canSend
                      ? "size-7 rounded-full"
                      : sending
                        ? "size-7 rounded-full bg-foreground/14 text-foreground disabled:opacity-100"
                        : "size-7 rounded-full bg-muted text-muted-foreground disabled:opacity-60"
                  }
                >
                  {sending ? (
                    <LoaderCircle ref={spinActivityIcon} className="size-3.5" />
                  ) : (
                    <ArrowUp />
                  )}
                  <span className="sr-only">
                    {sending ? t("Sending") : t("Send")}
                  </span>
                </Button>
              ) : (
                // A stop action, not a submit: Enter still follows the
                // unchanged input path while the turn is active.
                <Button
                  type="button"
                  variant={stopping ? "ghost" : "default"}
                  size="icon-sm"
                  disabled={stopping}
                  aria-busy={stopping}
                  aria-label={
                    stopping ? t("Stopping") : (stopLabel ?? t("Interrupt"))
                  }
                  title={stopping ? t("Stopping") : t("Interrupt (Esc)")}
                  className={
                    stopping
                      ? "size-7 rounded-full bg-muted text-muted-foreground disabled:opacity-60"
                      : "size-7 rounded-full"
                  }
                  onClick={onCancel}
                >
                  {stopping ? (
                    <LoaderCircle ref={spinActivityIcon} className="size-3.5" />
                  ) : (
                    <span
                      aria-hidden="true"
                      className="size-[9px] rounded-[2px] bg-current"
                    />
                  )}
                  <span className="sr-only">
                    {stopping ? t("Stopping") : t("Interrupt")}
                  </span>
                </Button>
              )}
            </div>
          </div>
        </div>
      </form>
      {previewAttachment === undefined ||
      previewAttachment.mediaType === "application/pdf" ||
      "storyboard" in previewAttachment ? null : (
        <ImageLightbox
          src={attachmentUrl(previewAttachment, apiBase)}
          name={previewAttachment.name}
          onClose={() => setPreviewIndex(undefined)}
        />
      )}
    </footer>
  )
}
