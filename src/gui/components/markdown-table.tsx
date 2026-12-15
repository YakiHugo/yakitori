import { Maximize2, X } from "lucide-react"
import {
  type ComponentProps,
  type ReactNode,
  useLayoutEffect,
  useRef,
  useState,
} from "react"
import { createPortal } from "react-dom"
import type { ExtraProps } from "react-markdown"
import { useTranslation } from "../i18n/use-translation.ts"
import { CopyIconButton } from "./response-actions.tsx"

function TablePreview({
  children,
  onClose,
}: Readonly<{
  children: ReactNode
  onClose(): void
}>) {
  const { t } = useTranslation()
  const ref = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    ref.current?.showModal()
  }, [])
  function dismiss() {
    ref.current?.close()
    onClose()
  }
  return createPortal(
    // biome-ignore lint/a11y/useKeyWithClickEvents: The native dialog handles Escape and the close button is keyboard accessible.
    <dialog
      ref={ref}
      aria-label={t("Expanded table")}
      className="fixed inset-0 m-0 h-dvh max-h-none w-full max-w-none grid-cols-1 grid-rows-1 place-items-center border-0 bg-transparent px-4 py-14 text-foreground backdrop:bg-black/85 open:grid sm:px-10"
      onCancel={(event) => {
        if (event.target !== event.currentTarget) return
        event.preventDefault()
        dismiss()
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) dismiss()
      }}
    >
      <button
        type="button"
        title={t("Close preview")}
        aria-label={t("Close preview")}
        onClick={dismiss}
        className="absolute end-4 top-4 grid size-9 place-items-center rounded-full bg-background text-foreground hover:bg-accent"
      >
        <X className="size-4" />
      </button>
      <div className="markdown markdown-table-preview max-h-full max-w-full overflow-auto overscroll-contain rounded-xl bg-background p-5 shadow-lg sm:p-8">
        {children}
      </div>
    </dialog>,
    document.body,
  )
}

export function MarkdownTable({
  node: _node,
  ...props
}: ComponentProps<"table"> & ExtraProps) {
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(false)
  const ref = useRef<HTMLTableElement>(null)
  return (
    <div className="markdown-table relative w-fit min-w-0 max-w-full">
      <div className="markdown-table-scroll max-w-full overflow-x-auto pb-1">
        <table ref={ref} {...props} />
      </div>
      <div className="markdown-table-actions absolute end-0 top-0.5 flex items-center gap-0.5 rounded-full border border-border/60 bg-background/95 p-0.5 text-muted-foreground shadow-sm backdrop-blur-xs [&>button]:grid [&>button]:size-7 [&>button]:place-items-center [&>button]:rounded-full [&_svg]:size-4 [&_svg]:stroke-[1.65]">
        <CopyIconButton
          label="table"
          text={() =>
            Array.from(ref.current?.rows ?? [], (row) =>
              Array.from(row.cells, (cell) =>
                cell.innerText.replace(/[\t\r\n]+/g, " "),
              ).join("\t"),
            ).join("\n")
          }
        />
        <button
          type="button"
          aria-haspopup="dialog"
          aria-label={t("Expand table")}
          title={t("Expand table")}
          onClick={() => setExpanded(true)}
          className="transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Maximize2 aria-hidden="true" />
        </button>
      </div>
      {expanded && (
        <TablePreview onClose={() => setExpanded(false)}>
          <table {...props} />
        </TablePreview>
      )}
    </div>
  )
}
