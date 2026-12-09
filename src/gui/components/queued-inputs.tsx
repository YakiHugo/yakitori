import { ArrowDown, ArrowUp, Pencil, Play, X } from "lucide-react"
import { useRef, useState } from "react"
import type { InputContent, InputDraft } from "../../protocol/user-input.ts"
import {
  inputContentAttachments,
  inputContentText,
} from "../../protocol/user-input.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { textInputDraft, trimInputDraft } from "../input-draft.ts"
import { isUnmodifiedEscape } from "../lib/escape-key.ts"
import { useSessionStore } from "../store/renderer-stores.ts"
import { openPdfAttachment } from "./pdf-attachment.tsx"
import { PromptEditor } from "./prompt-editor.tsx"
import { Badge } from "./ui/badge.tsx"
import { Button } from "./ui/button.tsx"
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip.tsx"

export function QueuedInputs() {
  const apiBase = useSessionStore((state) => state.apiBase)
  const queued = useSessionStore((state) => state.queuedItems)
  const inFlightActions = useSessionStore((state) => state.inFlightActions)
  const cancelQueuedInput = useSessionStore((state) => state.cancelQueuedInput)
  const updateQueuedInput = useSessionStore((state) => state.updateQueuedInput)
  const reorderQueuedInputs = useSessionStore(
    (state) => state.reorderQueuedInputs,
  )
  const startQueuedInput = useSessionStore((state) => state.startQueuedInput)
  return (
    <QueuedInputsView
      apiBase={apiBase}
      queued={queued}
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
  startDisabled?: boolean
  cancelPending?: (id: string) => boolean
  cancelQueuedInput(id: string): Promise<unknown>
  updateQueuedInput(id: string, draft: InputDraft): Promise<boolean>
  reorderQueuedInputs(ids: readonly string[]): Promise<unknown>
  startQueuedInput(id: string): Promise<unknown>
}>) {
  const { t } = useTranslation()
  const [editingId, setEditingId] = useState<string>()
  const [openError, setOpenError] = useState<string>()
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

  return (
    <div className="space-y-1 border-t bg-muted/40 px-4 py-2">
      {openError === undefined ? null : <p role="alert">{openError}</p>}
      {queued.map((item, index) => (
        <div
          key={item.id}
          className="flex items-center gap-2 text-xs text-muted-foreground"
        >
          <Badge variant="secondary">
            {paused ? t("Queue paused") : "queued"}
          </Badge>
          {editingId === item.id ? (
            <form
              className="flex min-w-0 flex-1 gap-1"
              onSubmit={(event) => {
                event.preventDefault()
                saveEdit(item.id)
              }}
            >
              <PromptEditor
                label={t("Edit queued input")}
                apiBase={apiBase}
                className="min-w-0 flex-1 rounded border bg-background px-2 py-1 text-foreground"
                value={editingParts}
                disabled={saving}
                onChange={setEditingParts}
                onOpenDocument={(document) => {
                  void openPdfAttachment(document, apiBase).catch(
                    (error: unknown) =>
                      setOpenError(
                        error instanceof Error
                          ? error.message
                          : t("Could not open PDF."),
                      ),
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
              <Button type="submit" size="sm" disabled={saving}>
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
            </form>
          ) : (
            <>
              <span className="min-w-0 flex-1 truncate">
                {inputContentText(item.input.content) || t("Attachment")}
                {inputContentAttachments(item.input.content).length > 0
                  ? t(
                      "· {0} attachment(s)",
                      inputContentAttachments(item.input.content).length,
                    )
                  : ""}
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
                <Pencil />
              </QueueButton>
              <QueueButton
                label={t("Move queued input up")}
                disabled={index === 0}
                onClick={() => {
                  const ids = queued.map((entry) => entry.id)
                  const [moved] = ids.splice(index, 1)
                  if (moved !== undefined) {
                    ids.splice(index - 1, 0, moved)
                    void reorderQueuedInputs(ids)
                  }
                }}
              >
                <ArrowUp />
              </QueueButton>
              <QueueButton
                label={t("Move queued input down")}
                disabled={index === queued.length - 1}
                onClick={() => {
                  const ids = queued.map((entry) => entry.id)
                  const [moved] = ids.splice(index, 1)
                  if (moved !== undefined) {
                    ids.splice(index + 1, 0, moved)
                    void reorderQueuedInputs(ids)
                  }
                }}
              >
                <ArrowDown />
              </QueueButton>
              <QueueButton
                label={t("Start queued input")}
                disabled={startDisabled}
                onClick={() => void startQueuedInput(item.id)}
              >
                <Play />
              </QueueButton>
              <QueueButton
                label={t("Cancel queued input")}
                disabled={cancelPending?.(item.id) === true}
                onClick={() => void cancelQueuedInput(item.id)}
              >
                <X />
              </QueueButton>
            </>
          )}
        </div>
      ))}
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
