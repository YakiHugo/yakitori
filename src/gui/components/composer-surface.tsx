import {
  Archive,
  ArrowUp,
  BookOpen,
  ChartPie,
  FilePlus2,
  FolderSearch,
  Gauge,
  ImagePlus,
  LoaderCircle,
  type LucideIcon,
  MessageSquarePlus,
  Minimize2,
  Pencil,
  Pin,
  Plus,
  Server,
  SlidersHorizontal,
  Square,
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
import { COMPACT_DIRECTIVE, GOAL_DIRECTIVE } from "../../protocol/directives.ts"
import type { ContextExcerpt } from "../../protocol/input-context.ts"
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
import { useDictation } from "../hooks/use-dictation.ts"
import type { Message } from "../i18n/messages.ts"
import { translate, useTranslation } from "../i18n/use-translation.ts"
import { inputAttachmentOwnership } from "../input-attachment-ownership.ts"
import { textInputDraft, trimInputDraft } from "../input-draft.ts"
import { isUnmodifiedEscape } from "../lib/escape-key.ts"
import { usePreferencesStore } from "../store/preferences-store.ts"
import {
  registerThreadScopeDisposer,
  useThreadScopeState,
} from "../store/thread-scope-store.ts"
import {
  type ComposerSuggestion,
  ComposerSuggestions,
} from "./composer-suggestions.tsx"
import { ContextExcerpts } from "./context-excerpts.tsx"
import { DictationBar, DictationButton } from "./dictation-bar.tsx"
import { ImageLightbox } from "./image-lightbox.tsx"
import { openPdfAttachment, PdfAttachmentCard } from "./pdf-attachment.tsx"
import {
  fileMentionText,
  promptPartsText,
  skillMentionText,
} from "./prompt-document.ts"
import { PromptEditor, type PromptEditorHandle } from "./prompt-editor.tsx"
import { Button } from "./ui/button.tsx"

type SlashCommand = Readonly<{
  name: string
  description: Message
  icon: LucideIcon
}>

const SLASH_COMMANDS: readonly SlashCommand[] = [
  {
    name: "/status",
    description: "Show conversation context and usage limits",
    icon: Gauge,
  },
  { name: "/mcp", description: "Show MCP server status", icon: Server },
  {
    name: "/model",
    description: "Choose a model and reasoning effort",
    icon: SlidersHorizontal,
  },
  { name: "/usage", description: "Open usage and billing", icon: ChartPie },
  {
    name: "/side",
    description: "Start a side chat",
    icon: MessageSquarePlus,
  },
  {
    name: "/archive",
    description: "Archive this conversation",
    icon: Archive,
  },
  { name: "/pin", description: "Pin or unpin this conversation", icon: Pin },
  {
    name: "/rename",
    description: "Rename this conversation",
    icon: Pencil,
  },
  {
    name: "/skills",
    description: "Browse skills in the composer",
    icon: BookOpen,
  },
  {
    name: "/init",
    description: "Ask the agent to create project instructions",
    icon: FilePlus2,
  },
  {
    name: COMPACT_DIRECTIVE,
    description: "Compact the conversation context",
    icon: Minimize2,
  },
  {
    name: GOAL_DIRECTIVE,
    description: "Set or edit the session goal",
    icon: Target,
  },
]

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

const WORKBENCH_SLASH_COMMANDS = SLASH_COMMANDS.filter(({ name }) =>
  ["/rename", "/pin", "/archive", "/usage", "/side"].includes(name),
)

// Session creation and submission belong to the caller. Editor behavior and
// presentation are shared by the main conversation and temporary chats.
export function ComposerSurface({
  sessionId,
  editorKey,
  draft: parts,
  excerptOwnerId,
  excerpts,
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
  historyParts,
  isCurrentDraft,
  setPromptDraft,
  removePromptExcerpt,
  updatePromptExcerpt,
  onSubmit,
  onCancel,
  onResume,
  modelControls,
  fullAccess = false,
  importAttachments,
  readingAttachments,
  attachmentError,
  onAttachmentError,
  searchFiles,
  fileSearchRoot,
  label,
  placeholder,
  className = "conversation-composer-footer pt-3 pb-3",
  commandScope = "native",
  engineCommands = [],
  allowAttachments = true,
  sendLabel,
  stopLabel,
}: Readonly<{
  sessionId?: string | undefined
  editorKey?: string | number | undefined
  draft: InputDraft
  excerptOwnerId?: string
  excerpts: readonly ContextExcerpt[]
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
  historyParts: readonly InputDraft[]
  isCurrentDraft(expected: InputDraft): boolean
  setPromptDraft(parts: InputDraft): void
  removePromptExcerpt(id: string): void
  updatePromptExcerpt(excerpt: ContextExcerpt): void
  onSubmit(parts: InputDraft, mode?: "auto" | "queue"): void
  onCancel(): void
  onResume?: (() => void) | undefined
  modelControls: ReactNode
  fullAccess?: boolean | undefined
  importAttachments: ComposerAttachmentImport
  readingAttachments: boolean
  attachmentError?: string | undefined
  onAttachmentError(error: string | undefined): void
  // Powers the @-mention file picker; without it the @ trigger stays inert.
  searchFiles?:
    | ((query: string) => Promise<
        readonly Readonly<{
          name: string
          path: string
          kind?: "file" | "folder"
        }>[]
      >)
    | undefined
  fileSearchRoot?: string | undefined
  label?: string
  placeholder?: string
  className?: string
  commandScope?: "native" | "workbench" | "none"
  engineCommands?:
    | readonly Readonly<{ name: string; description: string }>[]
    | undefined
  allowAttachments?: boolean
  sendLabel?: string
  stopLabel?: string
}>) {
  const { t } = useTranslation()
  const slashCommands =
    commandScope === "native"
      ? SLASH_COMMANDS
      : commandScope === "workbench"
        ? WORKBENCH_SLASH_COMMANDS
        : []
  const suggestionsId = useId()
  const sendShortcut = usePreferencesStore((state) => state.sendShortcut)
  const draft = promptPartsText(parts)
  const attachments = inputContentAttachments(parts)
  const composerScopeId = `${apiBase}:${editorKey ?? sessionId}`
  const editorRef = useRef<PromptEditorHandle | null>(null)
  const importTail = useRef(Promise.resolve())
  const importCount = useRef(0)
  const [importsPending, setImportsPending] = useState(false)
  const surfaceRef = useRef<HTMLElement>(null)
  const dictationDisabled = sending || importsPending || readingAttachments
  const dictation = useDictation(editorRef, surfaceRef, dictationDisabled)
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
  const currentOwner = useRef({ parts, apiBase, onAttachmentError })
  useLayoutEffect(() => {
    currentOwner.current = { parts, apiBase, onAttachmentError }
  })
  const releaseParked = useCallback(
    (previous: InputDraft, next: InputDraft = textInputDraft("")) => {
      const live = new Set(
        [currentOwner.current.parts, next].flatMap((draft) =>
          inputAttachmentOwnership
            .resolveDraft(currentOwner.current.apiBase, draft)
            .attachments.map((attachment) => assetSourceKey(attachment.file)),
        ),
      )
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
    if (focusRevision > 0) editorRef.current?.focus()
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
  const matchingSkills: ComposerSuggestion[] = [...sessionSkills]
    .sort((a, b) => a.name.localeCompare(b.name))
    .filter(
      (skill) =>
        !draft.includes(skillMentionText(skill)) &&
        `${skill.name} ${skill.description}`
          .toLowerCase()
          .includes(query.toLowerCase()),
    )
    .map((skill) => ({
      kind: "skill",
      name: skill.name,
      description: skill.description,
      skill,
    }))
  const suggestions: ComposerSuggestion[] =
    trigger === "@"
      ? (fileMatches?.key === queryKey ? fileMatches.items : []).map(
          (file) => ({
            kind: "file",
            name: file.name,
            description: file.path,
            file,
          }),
        )
      : [
          ...(trigger === "/" &&
          tokenStart === 0 &&
          draft.slice(tokenEnd).replaceAll("\uFFFC", "").trim().length === 0
            ? [
                ...slashCommands
                  .filter(
                    ({ name }) =>
                      commandScope === "native" ||
                      sessionId !== undefined ||
                      (name !== "/rename" &&
                        name !== "/pin" &&
                        name !== "/archive"),
                  )
                  .map((command) => ({ ...command, kind: "command" as const })),
                ...engineCommands
                  .filter(
                    ({ name }) =>
                      !slashCommands.some((command) => command.name === name),
                  )
                  .map((command) => ({
                    ...command,
                    kind: "engine_command" as const,
                  })),
              ].filter((command) =>
                command.name
                  .slice(1)
                  .toLowerCase()
                  .startsWith(query.toLowerCase()),
              )
            : []),
          ...matchingSkills,
        ]
  const menuOpen =
    !dictating &&
    token !== null &&
    !hasSelection &&
    dismissedQuery !== queryKey &&
    (trigger !== "/" ||
      slashCommands.length > 0 ||
      engineCommands.length > 0) &&
    (trigger !== "@" || searchFiles !== undefined)
  const activeHighlight =
    highlight?.query === queryKey
      ? Math.min(highlight.index, suggestions.length - 1)
      : 0

  useLayoutEffect(() => {
    const panel = contextPanelRef.current
    const composer = panel?.parentElement
    if (!menuOpen || !panel || !composer) return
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
  }, [menuOpen])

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
  const compactBlocked =
    commandScope === "native" &&
    text === COMPACT_DIRECTIVE &&
    (attachments.length > 0 || excerpts.length > 0)
  const canSend =
    containsInput &&
    !dictating &&
    !busy &&
    !sending &&
    !readingAttachments &&
    !importsPending &&
    !compactBlocked &&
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
          appendPickedAttachments([], importSessionId, selection.selectionId),
        cleanup: () => discardPickedAttachments(selection.selectionId),
      }
    })
  }

  const pickAddAction = (action: "files" | "image") => {
    setAddMenuOpen(false)
    if (action === "image") {
      void pickAttachments()
    } else if (searchFiles) {
      const prefix =
        selection.from > 0 && !/\s/u.test(draft[selection.from - 1] ?? "")
          ? " "
          : ""
      const suffix =
        selection.to < draft.length && !/\s/u.test(draft[selection.to] ?? "")
          ? " "
          : ""
      editorRef.current?.replaceRange(
        selection.from,
        selection.to,
        `${prefix}@${suffix}`,
        prefix.length + 1,
      )
    }
  }

  const submit = (mode?: "auto" | "queue") => {
    if (!canSend) return
    setHistoryNavigation(undefined)
    // Preserve source metadata in durable history and admission identity.
    // Runtime projects it to the selected model before preparing image bytes.
    onSubmit(trimInputDraft(parts), mode)
  }

  // Selecting a command dispatches it right away, like codex: the draft
  // clears and the command runs. When execution is currently blocked —
  // mid-restore, busy, or compact with staged images, which the compact lane
  // rejects — the selection only completes the text so nothing is lost.
  const runSlashCommand = (command: SlashCommand): void => {
    // Let users supply a goal or continue typing the engine side-chat question.
    if (
      command.name === GOAL_DIRECTIVE ||
      (commandScope === "workbench" && command.name === "/side")
    ) {
      editorRef.current?.replaceRange(tokenStart, tokenEnd, `${command.name} `)
      editorRef.current?.focus()
      return
    }
    const blocked =
      attachments.length > 0 ||
      (command.name === COMPACT_DIRECTIVE && sessionId === undefined) ||
      (command.name !== "/status" &&
        command.name !== "/mcp" &&
        (busy || sending)) ||
      (command.name === COMPACT_DIRECTIVE && excerpts.length > 0)
    if (blocked) {
      editorRef.current?.replaceRange(tokenStart, tokenEnd, command.name)
      editorRef.current?.focus()
      return
    }
    setDismissedQuery(
      `${sessionId}:${fileSearchRoot}:0:/:${command.name.slice(1)}`,
    )
    // The caller clears the draft after the action succeeds. This preserves
    // the command when an asynchronous operation (notably /compact) fails.
    setPromptDraft(textInputDraft(command.name))
    onSubmit(textInputDraft(command.name))
  }

  const pickSuggestion = (item: ComposerSuggestion): void => {
    setDismissedQuery(queryKey)
    setHighlight(undefined)
    if (item.kind === "command") runSlashCommand(item)
    else if (item.kind === "engine_command")
      editorRef.current?.replaceRange(tokenStart, tokenEnd, `${item.name} `)
    else if (item.kind === "file")
      editorRef.current?.replaceRange(
        tokenStart,
        tokenEnd,
        `${fileMentionText(item.file)}${/^\s/u.test(draft.slice(tokenEnd)) ? "" : " "}`,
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
          searchFiles ? (allowAttachments && addHighlight === 0 ? 1 : 0) : 1,
        )
        return true
      }
      if ((event.key === "Enter" && !event.shiftKey) || event.key === "Tab") {
        event.preventDefault()
        pickAddAction(addHighlight === 0 && searchFiles ? "files" : "image")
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
            index:
              (activeHighlight +
                (event.key === "ArrowDown" ? 1 : -1) +
                suggestions.length) %
              suggestions.length,
          })
        return true
      }
      const item = suggestions[activeHighlight]
      if (
        item &&
        ((event.key === "Enter" && !event.shiftKey) || event.key === "Tab")
      ) {
        event.preventDefault()
        pickSuggestion(item)
        return true
      }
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
        <div className="composer-card relative overflow-visible rounded-[18px] border bg-card shadow-[0_1px_2px_color-mix(in_oklab,var(--foreground)_7%,transparent),0_8px_24px_-10px_color-mix(in_oklab,var(--foreground)_14%,transparent)] transition-shadow focus-within:shadow-[0_1px_2px_color-mix(in_oklab,var(--foreground)_8%,transparent),0_10px_30px_-10px_color-mix(in_oklab,var(--foreground)_20%,transparent)]">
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
              <div
                id={`${suggestionsId}-add`}
                role="listbox"
                aria-label={t("Add context")}
                className="p-2 text-sm"
              >
                <div className="px-2 pt-1 pb-1.5 text-[13px] text-muted-foreground">
                  {t("Add")}
                </div>
                <button
                  type="button"
                  role="option"
                  aria-label={t("Files and folders")}
                  aria-selected={addHighlight === 0}
                  disabled={!searchFiles}
                  title={
                    searchFiles ? undefined : t("Select a project to browse")
                  }
                  onMouseDown={(event) => event.preventDefault()}
                  onMouseEnter={() => {
                    if (searchFiles) setAddHighlight(0)
                  }}
                  onClick={() => pickAddAction("files")}
                  className={`flex w-full items-center gap-2 rounded-xl px-2 py-1 text-left text-[14px] leading-5 transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${addHighlight === 0 ? "bg-accent text-foreground" : "text-foreground/80 hover:bg-accent/60"}`}
                >
                  <FolderSearch className="size-4 shrink-0 text-muted-foreground" />
                  <span>{t("Files and folders")}</span>
                  {!searchFiles ? (
                    <span className="truncate text-muted-foreground">
                      {t("Select a project to browse")}
                    </span>
                  ) : null}
                </button>
                {allowAttachments && (
                  <button
                    type="button"
                    role="option"
                    aria-label={t("Add images or PDFs")}
                    aria-selected={addHighlight === 1}
                    onMouseDown={(event) => event.preventDefault()}
                    onMouseEnter={() => setAddHighlight(1)}
                    onClick={() => pickAddAction("image")}
                    className={`flex w-full items-center gap-2 rounded-xl px-2 py-1 text-left text-[14px] leading-5 transition-colors ${addHighlight === 1 ? "bg-accent text-foreground" : "text-foreground/80 hover:bg-accent/60"}`}
                  >
                    <ImagePlus className="size-4 shrink-0 text-muted-foreground" />
                    <span>{t("Images or PDFs")}</span>
                  </button>
                )}
              </div>
            ) : menuOpen ? (
              <ComposerSuggestions
                id={suggestionsId}
                items={suggestions}
                activeIndex={activeHighlight}
                listLabel={
                  trigger === "@"
                    ? "Files and folders"
                    : trigger === "$"
                      ? "Skills"
                      : "Slash commands"
                }
                showHeaders={query.length === 0}
                error={trigger === "@" ? undefined : sessionSkillsError}
                emptyLabel={
                  trigger === "@"
                    ? query === ""
                      ? t("Type to search for files")
                      : t("No matching files")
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
              <ContextExcerpts
                key={excerptOwnerId}
                ownerId={excerptOwnerId}
                excerpts={excerpts}
                onRemove={removePromptExcerpt}
                onChange={updatePromptExcerpt}
              />
              {attachments.length > 0 ? (
                <div className="flex gap-2 overflow-x-auto px-4 pt-3">
                  {attachments.map((attachment, index) => (
                    <div
                      // biome-ignore lint/suspicious/noArrayIndexKey: Part slots distinguish repeated references to the same asset.
                      key={`${index}:${assetSourceKey(attachment.file)}`}
                      className={
                        attachment.mediaType === "application/pdf"
                          ? "relative shrink-0 max-w-72"
                          : "group/image relative size-14 shrink-0 rounded-xl border bg-muted shadow-sm"
                      }
                    >
                      {attachment.mediaType === "application/pdf" ? (
                        <PdfAttachmentCard
                          attachment={attachment}
                          apiBase={apiBase}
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
              {attachments.some(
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
                placeholder={placeholder ?? t("Ask anything")}
                disabled={sending && !editableWhileSending}
                readOnly={dictating}
                onChange={(text, provisional) => {
                  if (!provisional) {
                    dismissCommandPanel?.()
                    setAddMenuOpen(false)
                    setDismissedQuery(undefined)
                    setHistoryNavigation(undefined)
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
                  void discardDraftAttachments(images, apiBase).catch(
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
          <div className="composer-toolbar flex min-h-12 items-center justify-between gap-3 px-2.5 pb-2.5">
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
                  size="icon-sm"
                  disabled
                  aria-label={sendLabel ?? t("Send")}
                  className="size-7 rounded-full"
                >
                  <ArrowUp />
                </Button>
              </>
            ) : null}
            <div
              hidden={dictating}
              className="relative flex shrink-0 items-center gap-1"
            >
              {(allowAttachments || searchFiles) && (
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
                  className={`relative rounded-full text-muted-foreground hover:text-foreground ${addMenuOpen ? "z-20" : ""}`}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => {
                    editorRef.current?.focus()
                    setAddHighlight(searchFiles ? 0 : 1)
                    setAddMenuOpen((open) => !open)
                    setDismissedQuery(queryKey)
                  }}
                >
                  {readingAttachments ? (
                    <LoaderCircle className="animate-spin" />
                  ) : (
                    <Plus
                      className={`transition-transform duration-150 ${addMenuOpen ? "rotate-45" : ""}`}
                    />
                  )}
                </Button>
              )}
              {fullAccess ? (
                <span className="px-1.5 text-xs font-medium whitespace-nowrap text-amber-800 dark:text-amber-400">
                  {t("Full access")}
                </span>
              ) : null}
            </div>

            <div hidden={dictating} className="flex min-w-0 items-center gap-1">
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
                  size="icon-sm"
                  disabled={busy || sending || readingAttachments}
                  aria-busy={sending}
                  aria-label={sending ? t("Resuming") : t("Resume")}
                  title={t("Resume the interrupted turn")}
                  className="rounded-full"
                  onClick={onResume}
                >
                  {sending ? (
                    <LoaderCircle className="animate-spin motion-reduce:animate-none" />
                  ) : (
                    <ArrowUp />
                  )}
                  <span className="sr-only">{t("Resume")}</span>
                </Button>
              ) : activeTurnId === undefined ? (
                <Button
                  type="submit"
                  size="icon-sm"
                  disabled={!canSend}
                  aria-busy={sending}
                  aria-label={sending ? t("Sending") : (sendLabel ?? t("Send"))}
                  title={
                    sending
                      ? t("Sending…")
                      : compactBlocked
                        ? t("Remove attachments and excerpts before compacting")
                        : t("Send message")
                  }
                  className="rounded-full"
                >
                  {sending ? (
                    <LoaderCircle className="animate-spin motion-reduce:animate-none" />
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
                  size="icon-sm"
                  disabled={stopping}
                  aria-busy={stopping}
                  aria-label={
                    stopping ? t("Stopping") : (stopLabel ?? t("Interrupt"))
                  }
                  title={stopping ? t("Stopping") : t("Interrupt (Esc)")}
                  className="rounded-full"
                  onClick={onCancel}
                >
                  {stopping ? (
                    <LoaderCircle className="animate-spin motion-reduce:animate-none" />
                  ) : (
                    <Square />
                  )}
                  <span className="sr-only">
                    {stopping ? t("Stopping") : t("Interrupt")}
                  </span>
                </Button>
              )}
            </div>
          </div>
        </div>

        {dictation.error && (
          <p role="alert" className="mt-1.5 px-3 text-xs text-destructive">
            {dictation.error.message}{" "}
            {dictation.error.pane && (
              <button
                type="button"
                className="underline"
                onClick={dictation.openSettings}
              >
                {t("Open System Settings")}
              </button>
            )}
          </p>
        )}
        {attachmentError === undefined ? null : (
          <p role="alert" className="mt-1.5 px-3 text-xs text-destructive">
            {attachmentError}
          </p>
        )}
      </form>
      {previewAttachment === undefined ||
      previewAttachment.mediaType === "application/pdf" ? null : (
        <ImageLightbox
          src={attachmentUrl(previewAttachment, apiBase)}
          name={previewAttachment.name}
          onClose={() => setPreviewIndex(undefined)}
        />
      )}
    </footer>
  )
}
