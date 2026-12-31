import { ChevronLeft, ChevronRight } from "lucide-react"
import { type ReactNode, useMemo, useState } from "react"
import Markdown from "react-markdown"
import { useTranslation } from "../i18n/use-translation.ts"
import "./notebook-preview.css"

// A page contains at most 72 text blocks (576 KiB of ASCII) and 64 MiB
// of decoded RGBA image pixels, independent of the notebook's file size.
const PAGE_SIZE = 8
const OUTPUT_LIMIT = 8
const TEXT_LIMIT = 8192
const PAGE_PIXELS = 16 * 1024 * 1024

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function readCells(content: string): Record<string, unknown>[] | undefined {
  let notebook: unknown
  try {
    notebook = JSON.parse(content.replace(/^\uFEFF/, ""))
  } catch (cause) {
    if (cause instanceof SyntaxError) return
    throw cause
  }
  if (
    record(notebook) &&
    notebook.nbformat === 4 &&
    Array.isArray(notebook.cells) &&
    notebook.cells.every(
      (cell: unknown) =>
        record(cell) &&
        (cell.cell_type === "markdown" ||
          cell.cell_type === "code" ||
          cell.cell_type === "raw") &&
        (typeof cell.source === "string" ||
          (Array.isArray(cell.source) &&
            cell.source.every((part: unknown) => typeof part === "string"))),
    )
  )
    return notebook.cells
}

function text(value: unknown, separator = "") {
  if (typeof value === "string") return value
  if (Array.isArray(value) && value.every((part) => typeof part === "string"))
    return value.join(separator)
  return ""
}

// Check the embedded raster dimensions before handing a compressed image
// to the browser. A small base64 string can still expand to a huge bitmap.
function imagePixels(data: string, png: boolean) {
  const bytes = atob(data)
  const word = (i: number) =>
    bytes.charCodeAt(i) * 256 + bytes.charCodeAt(i + 1)
  if (png) {
    if (!bytes.startsWith("\x89PNG\r\n\x1a\n\0\0\0\rIHDR")) return 0
    return (word(16) * 65536 + word(18)) * (word(20) * 65536 + word(22))
  }
  if (!bytes.startsWith("\xff\xd8")) return 0
  // JPEG segments carry their own length up to the start-of-frame marker.
  for (let i = 2; i + 9 <= bytes.length && bytes.charCodeAt(i) === 255; ) {
    const marker = bytes.charCodeAt(i + 1)
    const size = word(i + 2)
    if (size < 2 || marker === 0xda) return 0
    if (marker >= 0xc0 && marker <= 0xc3) return word(i + 5) * word(i + 7)
    i += 2 + size
  }
  return 0
}

function CellText({ value, markdown }: { value: string; markdown?: boolean }) {
  const { t } = useTranslation()
  // Even 2,000 nested quote markers overflow the Markdown renderer's stack.
  // Show unusually dense markup as source, leaving room for prose and lists.
  if (
    markdown &&
    value.length <= TEXT_LIMIT &&
    (value.match(/[>*_+[.\]-]/g)?.length ?? 0) < 256
  ) {
    // Notebook-authored URLs must never trigger navigation or resource loads.
    return (
      <div className="markdown">
        <Markdown skipHtml disallowedElements={["a", "img"]} unwrapDisallowed>
          {value}
        </Markdown>
      </div>
    )
  }
  return (
    <>
      <pre>{value.slice(0, TEXT_LIMIT)}</pre>
      {value.length > TEXT_LIMIT && <small>{t("Preview truncated.")}</small>}
    </>
  )
}

export function NotebookPreview({
  content,
  fallbackActions,
}: Readonly<{ content: string; fallbackActions: ReactNode }>) {
  const { t } = useTranslation()
  const cells = useMemo(() => readCells(content), [content])
  const [page, setPage] = useState(0)
  if (!cells) {
    return (
      <div className="notebook-preview">
        <p role="status">
          {t(
            "Cannot preview this notebook. Only Jupyter notebooks in version 4 format are supported.",
          )}
        </p>
        {fallbackActions}
      </div>
    )
  }
  const start = page < cells.length ? page : 0
  const end = Math.min(start + PAGE_SIZE, cells.length)
  let remaining = PAGE_PIXELS

  function outputBody(output: unknown) {
    if (record(output)) {
      const data = record(output.data) ? output.data : {}
      for (const mime of ["image/png", "image/jpeg"]) {
        const base64 = text(data[mime]).replaceAll(/\s/g, "")
        if (
          !base64 ||
          base64.length > 4 * 1024 * 1024 ||
          base64.length % 4 !== 0 ||
          !/^[a-zA-Z0-9+/]+={0,2}$/.test(base64)
        )
          continue
        const pixels = imagePixels(base64, mime === "image/png")
        if (pixels > 0 && pixels <= remaining) {
          remaining -= pixels
          return (
            <img
              loading="lazy"
              decoding="async"
              alt={t("Notebook output")}
              src={`data:${mime};base64,${base64}`}
            />
          )
        }
      }
      const body =
        text(output.text) ||
        text(data["text/plain"]) ||
        text(output.traceback, "\n") ||
        text(output.evalue)
      if (body) {
        // Stored tracebacks often contain ANSI color sequences.
        // biome-ignore lint/suspicious/noControlCharactersInRegex: match terminal escapes
        return <CellText value={body.replace(/\x1b\[[\d;]*m/g, "")} />
      }
    }
    return <small>{t("This output cannot be previewed.")}</small>
  }

  return (
    <div className="notebook-preview">
      {cells.length === 0 ? <p>{t("This notebook has no cells.")}</p> : null}
      {cells.length > PAGE_SIZE ? (
        <div className="notebook-pages">
          <button
            type="button"
            aria-label={t("Previous page")}
            disabled={start === 0}
            onClick={() => setPage(start - PAGE_SIZE)}
          >
            <ChevronLeft size={14} />
          </button>
          <span aria-live="polite">
            {t("Cells {0}–{1} of {2}", start + 1, end, cells.length)}
          </span>
          <button
            type="button"
            aria-label={t("Next page")}
            disabled={end === cells.length}
            onClick={() => setPage(end)}
          >
            <ChevronRight size={14} />
          </button>
        </div>
      ) : null}
      {cells.slice(start, end).map((cell, index) => {
        const code = cell.cell_type === "code"
        const outputs = code && Array.isArray(cell.outputs) ? cell.outputs : []
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: saved cell order is fixed
          <section className="notebook-cell" key={start + index}>
            {code && (
              <span className="notebook-counter">
                [
                {Number.isSafeInteger(cell.execution_count)
                  ? String(cell.execution_count)
                  : " "}
                ]
              </span>
            )}
            <div className="notebook-source">
              <CellText
                value={text(cell.source)}
                markdown={cell.cell_type === "markdown"}
              />
            </div>
            {outputs.slice(0, OUTPUT_LIMIT).map((output, position) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: saved output order is fixed
              <div className="notebook-output" key={position}>
                {outputBody(output)}
              </div>
            ))}
            {outputs.length > OUTPUT_LIMIT && (
              <small>{t("Preview truncated.")}</small>
            )}
          </section>
        )
      })}
    </div>
  )
}
