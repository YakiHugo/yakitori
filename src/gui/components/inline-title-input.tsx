import {
  type KeyboardEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react"
import { useTranslation } from "../i18n/use-translation.ts"
import { isUnmodifiedEscape } from "../lib/escape-key.ts"
import { cn } from "../lib/utils.ts"
import { useUiOverlayStore } from "../store/renderer-stores.ts"

export function InlineTitleInput({
  initialValue,
  ariaLabel,
  className,
  onCommit,
  onCancel,
}: Readonly<{
  initialValue: string
  ariaLabel: string
  className?: string | undefined
  onCommit(value: string): void
  onCancel(): void
}>) {
  const [value, setValue] = useState(initialValue)
  const inputRef = useRef<HTMLInputElement>(null)
  // Enter and Escape blur the input as it unmounts; that blur must not commit again.
  const settled = useRef(false)

  useLayoutEffect(() => {
    const input = inputRef.current
    if (!input) return
    input.focus()
    input.select()
  }, [])

  const commit = () => {
    if (settled.current) return
    settled.current = true
    const trimmed = value.trim()
    if (!trimmed || trimmed === initialValue.trim()) {
      onCancel()
      return
    }
    onCommit(trimmed)
  }

  const cancel = () => {
    if (settled.current) return
    settled.current = true
    onCancel()
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    event.stopPropagation()
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229)
      return
    if (event.key === "Enter") {
      event.preventDefault()
      commit()
    } else if (event.key === "Escape") {
      const dismiss = isUnmodifiedEscape(event.nativeEvent)
      event.preventDefault()
      if (dismiss) cancel()
    }
  }

  return (
    <input
      ref={inputRef}
      type="text"
      dir="auto"
      data-inline-rename="true"
      aria-label={ariaLabel}
      value={value}
      onChange={(event) => setValue(event.target.value)}
      onKeyDown={handleKeyDown}
      onBlur={() => {
        if (!settled.current) commit()
      }}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
      onContextMenu={(event) => event.stopPropagation()}
      className={cn("inline-title-input", className)}
    />
  )
}

export function EditableSessionHeadingTitle({
  title,
  fallbackTitle,
  onRename,
}: Readonly<{
  title: string | undefined
  fallbackTitle: string
  onRename(title: string): Promise<boolean>
}>) {
  const { t } = useTranslation()
  const revision = useUiOverlayStore((state) => state.sessionRenameRevision)
  const [renaming, setRenaming] = useState(false)
  const [pendingTitle, setPendingTitle] = useState<string>()
  const renameSeq = useRef(0)
  const previousRevision = useRef(revision)

  useEffect(() => {
    if (previousRevision.current === revision) return
    previousRevision.current = revision
    setRenaming(true)
  }, [revision])

  const displayTitle = pendingTitle ?? title ?? fallbackTitle

  if (renaming) {
    return (
      <InlineTitleInput
        initialValue={pendingTitle ?? title ?? ""}
        ariaLabel={t("Rename conversation")}
        className="window-session-rename-input"
        onCancel={() => setRenaming(false)}
        onCommit={(nextTitle) => {
          setRenaming(false)
          setPendingTitle(nextTitle)
          const seq = ++renameSeq.current
          void onRename(nextTitle).finally(() => {
            if (renameSeq.current === seq) setPendingTitle(undefined)
          })
        }}
      />
    )
  }

  return (
    <h2
      data-inline-rename-trigger="true"
      className="window-session-title truncate text-sm font-semibold"
      title={t("Double-click to rename")}
      onDoubleClick={(event) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
          return
        event.preventDefault()
        setRenaming(true)
      }}
    >
      {displayTitle}
    </h2>
  )
}
