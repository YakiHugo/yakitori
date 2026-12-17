import remarkParse from "remark-parse"
import { unified } from "unified"
import { markdownRemarkPlugins } from "../../shared/markdown-plugins.ts"

const parser = unified().use(remarkParse).use(markdownRemarkPlugins)
const tableDivider = /\|[ \t]*:?-|-:?[ \t]*\|/

type Section = Readonly<{
  offset: number
  text: string
  fence?: Readonly<{ code: string; language: string | undefined }>
}>

export type MarkdownFrame = Readonly<{
  text: string
  sections: readonly Section[]
}>

function openFence(text: string): Section["fence"] {
  const opening = /^(?:`{3,}|~{3,})[ \t]*(?:([\w#+-]+)[ \t]*)?\n/.exec(text)
  if (!opening || /^(math|mermaid)$/i.test(opening[1] ?? "")) return
  const body = text.slice(opening[0].length)
  // Leave closing fences, empty blocks and character normalization to remark.
  if (
    !body ||
    body === "\n" ||
    body.includes("\0") ||
    /^ {0,3}(?:`{3,}|~{3,})[ \t]*$/m.test(body)
  )
    return
  return {
    code: body.endsWith("\n") ? body : `${body}\n`,
    language: opening[1] || undefined,
  }
}

function lastBoundary(text: string): number | undefined {
  if (!/\n[ \t]*\n\S/.test(text)) return
  // Blank lines inside lists, quotes and code are not document boundaries.
  const { children } = parser.parse(text)
  for (let index = children.length - 1; index > 0; index--) {
    const start = children[index]?.position?.start
    const previous = children[index - 1]
    const end = previous?.position?.end.offset
    if (start?.column !== 1 || start.offset === undefined || end === undefined)
      continue
    if (!/\n[ \t]*\n/.test(text.slice(end, start.offset))) continue
    // A partial marker can still extend the preceding list on the next delta.
    if (previous?.type === "list" && /^[\d*+-]/.test(text.slice(start.offset)))
      continue
    return start.offset
  }
}

export function streamingFrame(
  text: string,
  previous?: MarkdownFrame,
): MarkdownFrame {
  // References and multiline LaTeX can change earlier blocks. Keep stateful
  // images and diagrams in the same React tree through the final full parse.
  if (/[\r\uFEFF]|\]:|\[\^|\\\[|!\[|(?:```|~~~)[ \t]*mermaid/i.test(text))
    return { text, sections: [{ offset: 0, text }] }

  // A GFM table can have an open preview. Keep potential tables in the
  // first section so the final full parse preserves that component's state.
  let offset = previous?.sections.at(-1)?.offset ?? 0
  if (offset && tableDivider.test(text.slice(offset))) offset = 0
  const sections = offset && previous ? previous.sections.slice(0, -1) : []
  let tail = text.slice(offset)
  let fence = openFence(tail)
  const canSplit =
    !previous ||
    previous.text.endsWith("\n") ||
    text.slice(previous.text.length).includes("\n")
  const boundary = !fence && canSplit ? lastBoundary(tail) : undefined
  if (boundary !== undefined && !tableDivider.test(tail.slice(boundary))) {
    sections.push({ offset, text: tail.slice(0, boundary) })
    offset += boundary
    tail = text.slice(offset)
    fence = openFence(tail)
  }
  sections.push({ offset, text: tail, ...(fence && { fence }) })
  return { text, sections }
}
