import { ArrowDown, ArrowUp, ChevronDown, Pencil, Play, X } from "lucide-react"
import { useId, useRef, useState } from "react"
import type { InputContent, InputDraft } from "../../protocol/user-input.ts"
import {
  inputContentAttachments,
  inputContentText,
} from "../../protocol/user-input.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { textInputDraft, trimInputDraft } from "../input-draft.ts"
import { isUnmodifiedEscape } from "../lib/escape-key.ts"
import { useNoticeStore } from "../store/notice-store.ts"
import { useSessionStore } from "../store/renderer-stores.ts"
import { openPdfAttachment } from "./pdf-attachment.tsx"
import { PromptEditor } from "./prompt-editor.tsx"
import { Badge } from "./ui/badge.tsx"
import { Button } from "./ui/button.tsx"
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip.tsx"

export function QueuedInputs({
  embedded = false,
}: Readonly<{ embedded?: boolean }> = {}) {
  const apiBase = useSessionStore((state) => state.apiBase)
  const queued = useSessionStore((state) => state.queuedItems)
  const inFlightActions = useSessionStore((state) => state.inFlightActions)
  const cancelQueuedInput = useSessionStore((state) => state.cancelQueuedInput)
  const updateQueuedInput = useSessionStore((state) => state.updateQueuedInput)
  const reorderQueuedInputs = useSessionStore(
    (state) => state.reorderQueuedInputs,
  )
  const startQueuedInput = useSessionStore((state) => state.startQueuedInput)
  if (queued.length === 0) return null

  return (
    <QueuedInputsView
      key={queued[0]?.sessionId}
      apiBase={apiBase}
      queued={queued}
      embedded={embedded}
      cancelQueuedInput={cancelQueuedInput}
      updateQueuedInput={updateQueuedInput}
      reorderQueuedInputs={reorderQueuedInputs}
      startQueuedInput={startQueuedInput}
      cancelPending={(id) => inFlightActions.has(`cancel-input:${id}`)}
    />
  )
}

export function QueuedInputsView({
  apiBase,
  queued,
  paused = false,
  embedded = false,
  startDisabled = false,
  cancelPending,
  cancelQueuedInput,
  updateQueuedInput,
  reorderQueuedInputs,
  startQueuedInput,
}: Readonly<{
  apiBase: string
  queued: readonly { id: string; input: { content: InputContent } }[]
  paused?: boolean
  embedded?: boolean
  startDisabled?: boolean
  cancelPending?: (id: string) => boolean
  cancelQueuedInput(id: string): Promise<unknown>
  updateQueuedInput(id: string, draft: InputDraft): Promise<boolean>
  reorderQueuedInputs(ids: readonly string[]): Promise<unknown>
  startQueuedInput(id: string): Promise<unknown>
}>) {
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(false)
  const listId = useId()
  const [editingId, setEditingId] = useState<string>()
  const [editingParts, setEditingParts] = useState<InputDraft>(
    textInputDraft(""),
  )

  const editRevision = useRef(0)
  const pendingSave = useRef<number | undefined>(undefined)
  const [saving, setSaving] = useState(false)
  const closeEditor = () => {
    editRevision.current += 1
    pendingSave.current = undefined
    setSaving(false)
    setEditingId(undefined)
  }
  const saveEdit = (inputId: string) => {
    const revision = editRevision.current
    if (pendingSave.current === revision) return
    pendingSave.current = revision
    setSaving(true)
    void updateQueuedInput(inputId, trimInputDraft(editingParts)).then(
      (saved) => {
        // Cancel/reopen owns a new draft; an old reply must not close that editor.
        if (editRevision.current !== revision) return
        pendingSave.current = undefined
        setSaving(false)
        if (saved) closeEditor()
      },
    )
  }

  if (queued.length === 0) return null

  const preview = (content: InputContent) => {
    const text = inputContentText(content)
    const count = inputContentAttachments(content).length
    if (!count) return text || t("Attachment")
    const attachments =
      count === 1 ? t("1 attachment") : t("{0} attachments", count)
    return text ? `${text} · ${attachments}` : attachments
  }

  return (
    <div
      className="queued-inputs"
      data-embedded={embedded ? "true" : undefined}
    >
      {queued.length > 1 && (
        <button
          type="button"
          className="queued-inputs-toggle flex min-h-7 w-full shrink-0 items-center gap-1.5 px-3 py-1 text-left text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
          aria-controls={listId}
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          <ChevronDown
            className={
              expanded ? "size-3.5 rotate-180 transition-transform" : "size-3.5 transition-transform"
            }
          />
          <span className="tabular-nums">
            {t("Queued · {0}", queued.length)}
          </span>
        </button>
      )}
      <div
        id={listId}
        className="queued-inputs-list min-h-0 flex-1 overflow-y-auto"
      >
        {(expanded ? queued : queued.slice(0, 1)).map((item, index) => (
          <div
            key={item.id}
            className="queued-input-row flex items-center gap-1.5 text-[12.5px]"
          >
            {paused ? (
              <Badge variant="secondary" className="shrink-0">
                {t("Queue paused")}
              </Badge>
            ) : (
              <span className="w-4 shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
                {index + 1}.
              </span>
            )}
            {editingId === item.id ? (
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
                <PromptEditor
                  label={t("Edit queued input")}
                  apiBase={apiBase}
                  className="min-w-0 flex-auto basis-full rounded border bg-background px-2 py-1 text-foreground"
                  value={editingParts}
                  disabled={saving}
                  onChange={setEditingParts}
                  onOpenDocument={(document) => {
                    void openPdfAttachment(document, apiBase).catch(
                      (error: unknown) =>
                        useNoticeStore.getState().push({
                          message:
                            error instanceof Error
                              ? error.message
                              : t("Could not open PDF."),
                          tone: "error",
                          key: `open-pdf:queue:${item.id}`,
                        }),
                    )
                  }}
                  onKeyDown={(event) => {
                    if (isUnmodifiedEscape(event)) {
                      event.preventDefault()
                      closeEditor()
                      return true
                    }
                    if (event.key === "Enter" && !event.shiftKey) {
                      event.preventDefault()
                      saveEdit(item.id)
                      return true
                    }
                    return false
                  }}
                />
                <Button
                  type="button"
                  size="sm"
                  disabled={saving}
                  onClick={() => saveEdit(item.id)}
                >
                  {t("Save")}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={closeEditor}
                >
                  {t("Cancel")}
                </Button>
              </div>
            ) : (
              <>
                <span className="queued-input-preview min-w-0 flex-1 truncate">
                  {preview(item.input.content)}
                </span>
                <QueueButton
                  label={t("Edit queued input")}
                  onClick={() => {
                    editRevision.current += 1
                    pendingSave.current = undefined
                    setSaving(false)
                    setEditingId(item.id)
                    setEditingParts(item.input.content)
                  }}
                >
                  <Pencil className="size-3.5" />
                </QueueButton>
                {expanded && queued.length > 1 && index > 0 && (
                  <QueueButton
                    label={t("Move queued input up")}
                    onClick={() => {
                      const ids = queued.map((entry) => entry.id)
                      const [moved] = ids.splice(index, 1)
                      if (moved !== undefined) {
                        ids.splice(index - 1, 0, moved)
                        void reorderQueuedInputs(ids)
                      }
                    }}
                  >
                    <ArrowUp className="size-3.5" />
                  </QueueButton>
                )}
                {expanded &&
                  queued.length > 1 &&
                  index < queued.length - 1 && (
                    <QueueButton
                      label={t("Move queued input down")}
                      onClick={() => {
                        const ids = queued.map((entry) => entry.id)
                        const [moved] = ids.splice(index, 1)
                        if (moved !== undefined) {
                          ids.splice(index + 1, 0, moved)
                          void reorderQueuedInputs(ids)
                        }
                      }}
                    >
                      <ArrowDown className="size-3.5" />
                    </QueueButton>
                  )}
                <QueueButton
                  label={t("Start queued input")}
                  disabled={startDisabled}
                  onClick={() => void startQueuedInput(item.id)}
                >
                  <Play className="size-3.5" />
                </QueueButton>
                <QueueButton
                  label={t("Cancel queued input")}
                  disabled={cancelPending?.(item.id) === true}
                  onClick={() => void cancelQueuedInput(item.id)}
                >
                  <X className="size-3.5" />
                </QueueButton>
              </>
            )}
          </div>
        ))}
      </div>
    </div>
  )
}

function QueueButton({
  label,
  onClick,
  disabled,
  children,
}: {
  label: string
  onClick: () => void
  disabled?: boolean
  children: React.ReactNode
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="size-6"
          aria-label={label}
          disabled={disabled}
          onClick={onClick}
        >
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}
