import { Check, Trash2, X } from "lucide-react"
import {
  type Ref,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
} from "react"
import {
  type DictationInsertion,
  useDictation,
} from "../hooks/use-dictation.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { DictationBar, DictationButton } from "./dictation-bar.tsx"

export function ExcerptCommentEditor({
  value,
  cancelDictationRef,
  creating,
  number,
  onChange,
  onSave,
  onCancel,
  onRemove,
}: Readonly<{
  value: string
  cancelDictationRef: Ref<() => void>
  creating: boolean
  number: number
  onChange(value: string): void
  onSave(): void
  onCancel(): void
  onRemove?: (() => void) | undefined
}>) {
  const { t } = useTranslation()
  const surface = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const change = useRef(onChange)
  const current = useRef<{ expected: string; invalidate(): void } | undefined>(
    undefined,
  )
  const caret = useRef<
    | { start: number; end: number; direction: "forward" | "backward" | "none" }
    | undefined
  >(undefined)
  useLayoutEffect(() => {
    change.current = onChange
  }, [onChange])
  const editor = useRef({
    focus() {
      input.current?.focus({ preventScroll: true })
    },
    beginDictation(invalidate: () => void): DictationInsertion | undefined {
      const field = input.current
      if (!field || current.current) return
      const original = field.value
      const selection = {
        start: field.selectionStart,
        end: field.selectionEnd,
        direction: field.selectionDirection,
      }
      const at =
        selection.direction === "backward" ? selection.start : selection.end
      const session = { expected: original, invalidate }
      current.current = session
      let final = ""
      const write = (speech: string, restore = false) => {
        const text = speech.replace(/\r\n?/g, "\n")
        session.expected = original.slice(0, at) + text + original.slice(at)
        caret.current = restore
          ? selection
          : {
              start: at + text.length,
              end: at + text.length,
              direction: "none",
            }
        change.current(session.expected)
      }
      return {
        contextualStrings: [],
        update(finalText, volatileText) {
          final = finalText
          write(finalText + volatileText)
        },
        finish(outcome) {
          if (current.current !== session) return
          current.current = undefined
          if (outcome === "discard") write("", true)
          else if (outcome === "confirm") write(final)
          else caret.current = undefined
        },
      }
    },
  })
  const dictation = useDictation(editor, surface, false)
  const dictating = dictation.phase !== undefined
  useLayoutEffect(() => {
    const field = input.current
    if (!field) return
    if (current.current && current.current.expected !== value)
      current.current.invalidate()
    if (dictating) return
    field.style.height = "auto"
    field.style.height = `${Math.min(160, field.scrollHeight)}px`
    if (caret.current) {
      const { start, end, direction } = caret.current
      field.setSelectionRange(start, end, direction)
      caret.current = undefined
    }
  }, [value, dictating])
  useEffect(() => {
    input.current?.focus({ preventScroll: true })
  }, [])
  useImperativeHandle(cancelDictationRef, () => dictation.cancel, [
    dictation.cancel,
  ])

  return (
    <div
      ref={surface}
      data-dictation-surface=""
      data-dictating={dictating ? "" : undefined}
    >
      <div className="context-excerpt-edit-row">
        <textarea
          ref={input}
          aria-label={t("Excerpt comment (optional)")}
          placeholder={t("Add an optional comment…")}
          rows={1}
          value={value}
          hidden={dictating}
          readOnly={dictating}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={(event) => {
            if (
              event.key === "Enter" &&
              !event.shiftKey &&
              !event.nativeEvent.isComposing &&
              event.nativeEvent.keyCode !== 229
            ) {
              event.preventDefault()
              onSave()
            }
          }}
        />
        {dictation.phase ? (
          <DictationBar
            phase={dictation.phase}
            meter={dictation.meter}
            finish={dictation.finish}
            cancel={() => dictation.cancel()}
          />
        ) : (
          <>
            {!creating && onRemove && (
              <button
                type="button"
                className="context-excerpt-icon"
                aria-label={t("Remove excerpt {0}", number)}
                title={t("Remove annotation")}
                onClick={onRemove}
              >
                <Trash2 size={14} />
              </button>
            )}
            {!creating && (
              <button
                type="button"
                className="context-excerpt-icon"
                aria-label={t("Cancel comment")}
                title={t("Cancel · Esc")}
                onClick={onCancel}
              >
                <X size={15} />
              </button>
            )}
            {dictation.available && (
              <DictationButton onClick={dictation.start} />
            )}
          </>
        )}
        <button
          type="button"
          className="context-excerpt-icon context-excerpt-save"
          aria-label={t("Save comment")}
          title={t("Save · Enter")}
          disabled={dictating}
          onClick={onSave}
        >
          <Check size={16} />
        </button>
      </div>
      {dictation.error && (
        <p role="alert" className="px-2 py-1 text-xs text-destructive">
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
    </div>
  )
}
