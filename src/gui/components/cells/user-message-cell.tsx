import { ImageOff, LoaderCircle, PencilLine, Target } from "lucide-react"
import { type ReactNode, useLayoutEffect, useRef, useState } from "react"
import type { ImageAttachment } from "../../../protocol/asset-types.ts"
import type { ReplayedInputPart } from "../../../protocol/execution-view.ts"
import { inputContent } from "../../../protocol/user-input.ts"
import { attachmentUrl } from "../../composer-attachments.ts"
import { contextSourceAttributes } from "../../conversation-context.ts"
import type { ExecutionEntry } from "../../execution-view.ts"
import { useTranslation } from "../../i18n/use-translation.ts"
import {
  type EditorPart,
  hasInputDraft,
  inputDisplayParts,
  trimInputDraft,
} from "../../input-draft.ts"
import { isUnmodifiedEscape } from "../../lib/escape-key.ts"
import { usePreferencesStore } from "../../store/preferences-store.ts"
import { useSessionStore } from "../../store/renderer-stores.ts"
import { useNoticeStore } from "../../store/notice-store.ts"
import { useThreadScopeState } from "../../store/thread-scope-store.ts"
import { useWorkspaceStore } from "../../store/workspace-store.ts"
import { ContextExcerpts } from "../context-excerpts.tsx"
import { useConversationScope } from "../conversation-scope.tsx"
import { messageExcerptOwner } from "../excerpt-source.tsx"
import { ImageLightbox } from "../image-lightbox.tsx"
import { openCitationLink } from "../markdown-citation.tsx"
import { openPdfAttachment, PdfAttachmentCard } from "../pdf-attachment.tsx"
import { parsePrompt } from "../prompt-document.ts"
import { PromptEditor, type PromptEditorHandle } from "../prompt-editor.tsx"
import { CopyIconButton, MessageTimestamp } from "../response-actions.tsx"
import { Badge } from "../ui/badge.tsx"
import { Button } from "../ui/button.tsx"
import { ImageOutputCell } from "./image-output-cell.tsx"

function MessageText({ text }: Readonly<{ text: string }>) {
  const { t } = useTranslation()
  const paragraphs: ReactNode[] = []
  parsePrompt(text).forEach((paragraph, paragraphOffset) => {
    const content: ReactNode[] = []
    paragraph.forEach((node, offset) => {
      content.push(
        node.isText ? (
          node.text
        ) : node.type.name === "skill" ? (
          <button
            type="button"
            // biome-ignore lint/suspicious/noArrayIndexKey: ProseMirror supplies document offsets, not array indices; admitted messages are immutable.
            key={offset}
            title={node.attrs.path}
            aria-label={t("View {0} skill", node.attrs.name)}
            className="mx-0.5 inline-flex cursor-pointer items-center rounded-md bg-current/10 px-1.5 py-0.5 align-baseline font-medium leading-[1.35] hover:bg-current/15 focus-visible:outline-2 focus-visible:outline-offset-2"
            onClick={() =>
              useWorkspaceStore
                .getState()
                .openSkill(node.attrs.path, node.attrs.name)
            }
          >
            ${node.attrs.name}
          </button>
        ) : (
          <span
            // biome-ignore lint/suspicious/noArrayIndexKey: ProseMirror supplies document offsets, not array indices; admitted messages are immutable.
            key={offset}
            title={node.attrs.path}
            className="mx-0.5 inline-flex items-center rounded-md bg-current/10 px-1.5 py-0.5 align-baseline font-medium leading-[1.35]"
          >
            @{node.attrs.name}
          </span>
        ),
      )
    })
    paragraphs.push(
      // biome-ignore lint/suspicious/noArrayIndexKey: This is a ProseMirror document offset in an immutable admitted message.
      <p key={paragraphOffset}>{content.length ? content : <br />}</p>,
    )
  })
  return <div className="px-4 py-2.5 whitespace-pre-wrap">{paragraphs}</div>
}

type MessagePart = EditorPart | ReplayedInputPart
type MessageImagePart = Extract<MessagePart, { type: "image" }>

function groupMessageImages(parts: readonly MessagePart[]) {
  const rows: (Exclude<MessagePart, MessageImagePart> | MessageImagePart[])[] =
    []
  for (const part of parts) {
    if (part.type !== "image") {
      rows.push(part)
      continue
    }
    const previous = rows.at(-1)
    if (Array.isArray(previous)) previous.push(part)
    else rows.push([part])
  }
  return rows
}

export function UserMessageCell({
  entry,
  queued,
}: Readonly<{
  entry: Extract<ExecutionEntry, { kind: "user_input" }>
  queued: boolean
}>) {
  const { t } = useTranslation()
  const scope = useConversationScope()
  const { sessionId, threadId, apiBase, capabilities } = scope
  const storeBusy = useSessionStore((state) => state.busy)
  const busy = scope.editBusy ?? storeBusy
  const editable =
    capabilities.editable && (scope.canEditInput?.(entry.inputId) ?? true)
  const goalInputId = useSessionStore((state) =>
    state.selectedSession?.id === sessionId
      ? state.selectedSession?.goal?.inputId
      : undefined,
  )
  const sentAsGoal =
    editable && goalInputId !== undefined && goalInputId === entry.inputId
  const revertSession = useSessionStore((state) => state.revertSession)
  const sendShortcut = usePreferencesStore((state) => state.sendShortcut)
  const [editing, setEditing] = useThreadScopeState(
    threadId,
    `message:${entry.inputId}:editing`,
    false,
  )
  const [draft, setDraft] = useThreadScopeState(
    threadId,
    `message:${entry.inputId}:draft`,
    entry.content,
  )
  const [preview, setPreview] = useState<ImageAttachment>()
  const edited = trimInputDraft(draft)
  const editorRef = useRef<PromptEditorHandle>(null)
  useLayoutEffect(() => {
    if (editing) {
      editorRef.current?.focus(true)
    }
  }, [editing])
  const contextAttachments = entry.contextAttachments ?? []
  const displayParts = entry.replayedParts ?? inputDisplayParts(entry.content)
  const submitEdit = () => {
    if ((!hasInputDraft(edited) && contextAttachments.length === 0) || busy)
      return
    const content = inputContent(edited)
    if (scope.onEditInput) void scope.onEditInput(entry.inputId, content)
    else void revertSession(entry.inputId, "edit", content)
  }

  return (
    <div className="group flex flex-col items-end gap-1.5">
      {!editable || !editing ? (
        <>
          {contextAttachments.length > 0 ? (
            <section
              className="message-attachments"
              aria-label={t("Message sources")}
            >
              <ContextExcerpts
                excerpts={contextAttachments}
                ownerId={
                  sessionId
                    ? messageExcerptOwner(sessionId, entry.inputId)
                    : undefined
                }
              />
            </section>
          ) : null}
          {groupMessageImages(displayParts).map((part, index) => {
            const key = `${entry.inputId}:${index}`
            if (Array.isArray(part))
              return (
                <div
                  key={key}
                  className="message-attachments message-image-row"
                >
                  {part.map((image, slot) =>
                    "id" in image ? (
                      <ReplayedInput
                        key={image.id}
                        part={image}
                        apiBase={apiBase}
                      />
                    ) : (
                      <MessageImage
                        // biome-ignore lint/suspicious/noArrayIndexKey: A sent message can contain multiple copies of the same image.
                        key={slot}
                        src={attachmentUrl(image, apiBase)}
                        name={image.name}
                        onClick={() => setPreview(image)}
                      />
                    ),
                  )}
                </div>
              )
            if ("id" in part)
              return (
                <ReplayedInput key={part.id} part={part} apiBase={apiBase} />
              )
            if (part.type === "document")
              return (
                <PdfAttachmentCard
                  key={key}
                  attachment={part}
                  apiBase={apiBase}
                />
              )
            return part.text ? (
              <div
                key={key}
                className="message-bubble overflow-hidden"
                {...contextSourceAttributes(
                  sessionId
                    ? {
                        kind: "message",
                        label: t("User message"),
                        messageId: entry.inputId,
                        sessionId,
                      }
                    : undefined,
                )}
              >
                <MessageText text={part.text} />
              </div>
            ) : null
          })}
          {sentAsGoal ? (
            <div className="flex items-center gap-1 text-caption text-muted-foreground">
              <Target className="size-3" />
              <span>{t("Sent as goal")}</span>
            </div>
          ) : null}
          <div className="flex min-h-5 items-center gap-1">
            {queued ? <Badge variant="secondary">queued</Badge> : null}
            <div className="message-actions opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100">
              <MessageTimestamp at={entry.at} />
              <CopyIconButton text={entry.text} label="message" />
              {editable ? (
                <button
                  type="button"
                  disabled={busy}
                  aria-label={t("Edit & resubmit")}
                  title={t("Edit & resubmit")}
                  onClick={() => {
                    setDraft(entry.content)
                    setEditing(true)
                  }}
                  className="rounded-md p-1 transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                >
                  <PencilLine className="size-4" />
                </button>
              ) : null}
            </div>
          </div>
        </>
      ) : null}
      {editable && editing ? (
        <form
          className="conversation-inline-edit w-full rounded-2xl bg-muted p-4"
          onSubmit={(event) => {
            event.preventDefault()
            submitEdit()
          }}
        >
          <PromptEditor
            ref={editorRef}
            label={t("Edit message")}
            value={draft}
            apiBase={apiBase}
            disabled={busy}
            onChange={setDraft}
            onOpenDocument={(document) => {
              void openPdfAttachment(document, apiBase).catch(
                (error: unknown) =>
                  useNoticeStore.getState().push({
                    message:
                      error instanceof Error
                        ? error.message
                        : t("Could not open PDF."),
                    tone: "error",
                    key: `open-pdf:${entry.inputId}`,
                  }),
              )
            }}
            onKeyDown={(event) => {
              if (isUnmodifiedEscape(event)) {
                event.preventDefault()
                setEditing(false)
                return true
              }
              if (
                event.key === "Enter" &&
                !event.shiftKey &&
                !event.altKey &&
                (sendShortcut === "enter" || event.metaKey || event.ctrlKey)
              ) {
                submitEdit()
                return true
              }
              return false
            }}
          />
          <div className="mt-2 flex justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => setEditing(false)}
            >
              {t("Cancel")}
            </Button>
            <Button
              type="submit"
              size="sm"
              disabled={
                busy ||
                (!hasInputDraft(edited) && contextAttachments.length === 0)
              }
            >
              {t("Send")}
            </Button>
          </div>
        </form>
      ) : null}
      {preview === undefined ? null : (
        <ImageLightbox
          src={attachmentUrl(preview, apiBase)}
          name={preview.name}
          onClose={() => setPreview(undefined)}
        />
      )}
    </div>
  )
}

function ReplayedInput({
  part,
  apiBase,
}: Readonly<{
  part: ReplayedInputPart
  apiBase: string
}>) {
  const { t } = useTranslation()
  if (part.type === "image")
    return (
      <ImageOutputCell
        image={part.image}
        apiBase={apiBase}
        label={t("User image")}
      />
    )
  if (part.type === "text")
    return (
      <p className="message-bubble px-4 py-2.5 whitespace-pre-wrap">
        {part.text}
      </p>
    )
  return (
    <div className="message-bubble px-4 py-2.5">
      {part.source.url === undefined ? (
        part.source.label
      ) : (
        <a
          href={part.source.url}
          onClick={openCitationLink}
          className="underline"
        >
          {part.source.label}
        </a>
      )}
      {part.text === undefined ? null : (
        <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap">
          {part.text}
        </pre>
      )}
    </div>
  )
}

function MessageImage({
  src,
  name,
  onClick,
}: Readonly<{ src: string; name: string; onClick(): void }>) {
  const { t } = useTranslation()
  const [status, setStatus] = useState<"loading" | "loaded" | "error">(
    "loading",
  )
  return (
    <button
      type="button"
      aria-label={t("Preview {0}", name)}
      title={name}
      className="message-image"
      onClick={onClick}
      data-status={status}
    >
      <img
        src={src}
        alt={name}
        onLoad={() => setStatus("loaded")}
        onError={() => setStatus("error")}
      />
      {status === "loading" && (
        <span
          className="message-image-placeholder"
          role="status"
          aria-label={t("Loading {0}", name)}
        >
          <LoaderCircle
            size={16}
            className="animate-spin motion-reduce:animate-none"
          />
        </span>
      )}
      {status === "error" && (
        <span className="message-image-placeholder">
          <ImageOff size={18} />
          <span>{t("Preview unavailable")}</span>
        </span>
      )}
    </button>
  )
}
