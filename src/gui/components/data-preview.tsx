import {
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
} from "lucide-react"
import { useMemo, useRef, useState } from "react"
import type { Message } from "../i18n/messages.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import "./data-preview.css"

type DataPreviewProps = Readonly<{
  kind: "csv" | "tsv" | "json" | "jsonl"
  content: string
  truncated: boolean
}>

type TableRow = { number: number } & (
  | { fields: Record<number, string> }
  | { raw: string; issue?: Message }
)

type TableData = {
  headers: string[]
  rows: TableRow[]
  columns: number
  unequalRows?: boolean
  remainder: string
  issue?: Message
}

const SHORTENED = "…[line truncated]…"

function parseDelimited(
  content: string,
  delimiter: "," | "\t" | ";",
  truncated: boolean,
): TableData {
  const table: TableData = { headers: [], rows: [], columns: 0, remainder: "" }
  let start = content.charCodeAt(0) === 0xfeff ? 1 : 0
  while (content[start] === "\n" || content[start] === "\r") start++
  const marker = content.indexOf(SHORTENED)
  let fieldStart = start
  let row: string[] = []
  let state: "start" | "plain" | "quoted" | "closed" = "start"

  function finishField(end: number) {
    row.push(
      state === "closed"
        ? content.slice(fieldStart + 1, end - 1).replaceAll('""', '"')
        : content.slice(fieldStart, end),
    )
    state = "start"
    fieldStart = end + 1
  }

  function finishRow(end: number) {
    finishField(end)
    if (table.headers.length === 0) table.headers = row
    else {
      table.rows.push({ number: table.rows.length + 1, fields: row })
      if (row.length !== table.headers.length) table.unequalRows = true
    }
    table.columns = Math.max(table.columns, row.length)
    row = []
  }

  function stop(issue?: Message) {
    table.remainder = content.slice(start)
    if (issue) table.issue = issue
    return table
  }

  for (let index = start; index < content.length; index++) {
    // A shortened line may have lost quotes or delimiters. The next physical
    // newline is no longer a safe place to resume parsing this file.
    if (index === marker) return stop("A source line was shortened.")
    const character = content[index]
    if (state === "quoted") {
      if (character === '"') {
        if (content[index + 1] === '"') index++
        else state = "closed"
      }
    } else if (character === "\r" || character === "\n") {
      finishRow(index)
      if (character === "\r" && content[index + 1] === "\n") index++
      start = fieldStart = index + 1
    } else if (character === delimiter) {
      finishField(index)
    } else if (state === "closed") {
      return stop("Unexpected text after a quoted field.")
    } else if (character === '"') {
      if (state !== "start")
        return stop("Unexpected quote in an unquoted field.")
      state = "quoted"
    } else {
      state = "plain"
    }
  }
  if (start < content.length) {
    if (truncated) return stop()
    if (state === "quoted") return stop("Unclosed quoted field.")
    finishRow(content.length)
  }
  return table
}

function parseCsv(content: string, truncated: boolean) {
  const csv = parseDelimited(content, ",", truncated)
  // A European export can use semicolons, leaving commas inside names and
  // decimal values. Require evidence from both the header and a data row.
  if (csv.headers.length <= 1 && content.includes(";")) {
    const alternate = parseDelimited(content, ";", truncated)
    if (
      alternate.headers.length > 1 &&
      alternate.rows.length > 0 &&
      !alternate.unequalRows
    )
      return alternate
  }
  return csv
}

function parseJsonLines(content: string, truncated: boolean): TableData {
  const lines = content.split(/\r\n?|\n/)
  const remainder = truncated ? (lines.pop() ?? "") : ""
  const rows: TableRow[] = []
  const indexes = new Map<string, number>()
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue
    const number = index + 1
    if (line.includes(SHORTENED)) {
      rows.push({ number, raw: line, issue: "A source line was shortened." })
      continue
    }
    let value: unknown
    try {
      value = JSON.parse(line)
    } catch (cause) {
      if (!(cause instanceof SyntaxError)) throw cause
      rows.push({ number, raw: line, issue: "Invalid JSON" })
      continue
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      rows.push({ number, raw: line })
      continue
    }
    // Keep sparse objects sparse, even if every record adds a different key.
    const fields: Record<number, string> = {}
    for (const [key, field] of Object.entries(value)) {
      const column = indexes.get(key) ?? indexes.size
      indexes.set(key, column)
      fields[column] = typeof field === "string" ? field : JSON.stringify(field)
    }
    rows.push({ number, fields })
  }
  return {
    headers: [...indexes.keys()],
    columns: Math.max(indexes.size, rows.length ? 1 : 0),
    rows,
    remainder,
  }
}

// Bound each page to 1,024 data cells while retaining native table layout,
// selection and wrapping for multiline records of arbitrary height.
const PAGE_ROWS = 64
const PAGE_COLUMNS = 16

function PageControls({
  axis,
  start,
  count,
  onChange,
}: Readonly<{
  axis: "rows" | "columns"
  start: number
  count: number
  onChange: (start: number) => void
}>) {
  const { t } = useTranslation()
  const rows = axis === "rows"
  const size = rows ? PAGE_ROWS : PAGE_COLUMNS
  if (count <= size) return null
  const last = Math.floor((count - 1) / size) * size
  const end = Math.min(start + size, count)
  const button = (label: string, target: number, Icon: typeof ChevronLeft) => (
    <button
      type="button"
      title={label}
      aria-label={label}
      disabled={target === start || target < 0 || target > last}
      onClick={() => onChange(target)}
    >
      <Icon size={14} />
    </button>
  )
  return (
    <div className="data-preview-pages">
      {button(rows ? t("First rows") : t("First columns"), 0, ChevronsLeft)}
      {button(
        rows ? t("Previous rows") : t("Previous columns"),
        start - size,
        ChevronLeft,
      )}
      <span aria-live="polite">
        {rows
          ? t("Rows {0}–{1} of {2}", start + 1, end, count)
          : t("Columns {0}–{1} of {2}", start + 1, end, count)}
      </span>
      {button(
        rows ? t("Next rows") : t("Next columns"),
        start + size,
        ChevronRight,
      )}
      {button(rows ? t("Last rows") : t("Last columns"), last, ChevronsRight)}
    </div>
  )
}

function PreviewTable({ table }: Readonly<{ table: TableData }>) {
  const { t } = useTranslation()
  const scroll = useRef<HTMLDivElement>(null)
  const [firstRow, setFirstRow] = useState(0)
  const [firstColumn, setFirstColumn] = useState(0)
  const row = firstRow < table.rows.length ? firstRow : 0
  const column = firstColumn < table.columns ? firstColumn : 0
  const columns = Array.from(
    { length: Math.min(PAGE_COLUMNS, table.columns - column) },
    (_, index) => column + index,
  )
  return (
    <div className="data-preview-grid">
      <div className="data-preview-navigation">
        <PageControls
          axis="rows"
          start={row}
          count={table.rows.length}
          onChange={(next) => {
            setFirstRow(next)
            if (scroll.current) scroll.current.scrollTop = 0
          }}
        />
        <PageControls
          axis="columns"
          start={column}
          count={table.columns}
          onChange={(next) => {
            setFirstColumn(next)
            if (scroll.current) scroll.current.scrollLeft = 0
          }}
        />
      </div>
      <div className="data-preview-table-scroll" ref={scroll}>
        <table
          className="data-preview-table"
          aria-rowcount={table.rows.length + 1}
          aria-colcount={table.columns + 1}
        >
          <thead>
            <tr aria-rowindex={1}>
              <th scope="col" aria-colindex={1} className="data-preview-index">
                #
              </th>
              {columns.map((index) => (
                <th scope="col" key={index} aria-colindex={index + 2}>
                  <span>
                    {table.headers[index] ||
                      (table.headers.length === 0
                        ? t("JSON value")
                        : index < table.headers.length
                          ? t("Column {0}", index + 1)
                          : t("Extra {0}", index + 1))}
                  </span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {table.rows.slice(row, row + PAGE_ROWS).map((record, index) => (
              <tr key={record.number} aria-rowindex={row + index + 2}>
                <th
                  scope="row"
                  aria-colindex={1}
                  className="data-preview-index"
                >
                  {record.number}
                </th>
                {"raw" in record ? (
                  <td colSpan={columns.length}>
                    {record.issue ? (
                      <strong className="data-preview-issue">
                        {t(record.issue)}
                      </strong>
                    ) : null}
                    {record.raw}
                  </td>
                ) : (
                  columns.map((index) => (
                    <td key={index} aria-colindex={index + 2}>
                      {record.fields[index] ?? (
                        <span
                          className="data-preview-missing"
                          title={t("Missing field")}
                        >
                          —
                        </span>
                      )}
                    </td>
                  ))
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

export function DataPreview({ kind, content, truncated }: DataPreviewProps) {
  const { t } = useTranslation()
  const table = useMemo(() => {
    if (kind === "csv") return parseCsv(content, truncated)
    if (kind === "tsv") return parseDelimited(content, "\t", truncated)
    if (kind === "jsonl") return parseJsonLines(content, truncated)
  }, [kind, content, truncated])
  const partialJson =
    kind === "json" && (truncated || content.includes(SHORTENED))
  const json = useMemo(() => {
    if (kind !== "json" || partialJson || !content.trim()) return undefined
    try {
      return JSON.stringify(JSON.parse(content), null, 2)
    } catch (cause) {
      if (cause instanceof SyntaxError) return undefined
      throw cause
    }
  }, [kind, content, partialJson])

  if (!table) {
    return (
      <div className="data-preview">
        {json === undefined ? (
          <p className="data-preview-notice" role="status">
            {partialJson
              ? t(
                  "Partial JSON content. The complete structure cannot be shown.",
                )
              : t("Invalid JSON. Showing the original content.")}
          </p>
        ) : null}
        <pre className="data-preview-json">{json ?? content}</pre>
      </div>
    )
  }
  return (
    <div className="data-preview">
      {truncated ? (
        <p className="data-preview-notice" role="status">
          {kind === "jsonl"
            ? t(
                "Partial JSON Lines content. Only complete records are shown below.",
              )
            : kind === "tsv"
              ? t("Partial TSV content. Only complete records are shown below.")
              : t(
                  "Partial CSV content. Only complete records are shown below.",
                )}
        </p>
      ) : null}
      {table.issue ? (
        <p className="data-preview-notice" role="status">
          {t(
            "Record {0} could not be parsed: {1}",
            table.rows.length + (table.headers.length ? 2 : 1),
            t(table.issue),
          )}
        </p>
      ) : null}
      {table.unequalRows ? (
        <p className="data-preview-notice" role="status">
          {t(
            "Some records have a different number of fields than the header. Missing fields are marked with a dash; extra fields have numbered columns.",
          )}
        </p>
      ) : null}
      {table.columns > 0 ? <PreviewTable key={kind} table={table} /> : null}
      {table.remainder ? (
        <div className="data-preview-remainder">
          <p>
            {table.issue ? t("Unparsed record") : t("Incomplete final record")}
          </p>
          <pre>{table.remainder}</pre>
        </div>
      ) : null}
    </div>
  )
}
