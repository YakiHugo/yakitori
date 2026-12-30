import type { Nodes } from "mdast"
import remarkParse from "remark-parse"
import { unified } from "unified"
import type { VisualizationReference } from "../protocol/visualization.ts"
import { markdownRemarkPlugins } from "./markdown-plugins.ts"

// Match the GUI parser. Regex removal cannot distinguish literal punctuation,
// code, escaped text and table delimiters.
const markdownParser = unified().use(remarkParse).use(markdownRemarkPlugins)

// Use source offsets from the same parser as the transcript. Keep the original
// Markdown intact for citations, code fences, and footnote definitions.
export function visualizationText(
  markdown: string,
  references: readonly VisualizationReference[],
  formatTitle: (title: string) => string = (title) => title,
) {
  const positions = new Map<number, VisualizationReference>()
  const pending = new Map(references.map((ref) => [ref.id, ref]))
  let copy = ""
  let cursor = 0
  if (markdown.includes("yakitori-viz:")) {
    const document = markdownParser.parse(markdown)
    const visit = (node: Nodes, paragraphOffset?: number): void => {
      if (
        node.type === "link" &&
        node.url.startsWith("yakitori-viz:") &&
        node.position
      ) {
        const id = node.url.slice("yakitori-viz:".length)
        const ref = pending.get(id)
        if (ref && paragraphOffset !== undefined) {
          positions.set(paragraphOffset, ref)
          pending.delete(id)
        }
        const { start, end } = node.position
        const first = node.children[0]?.position?.start.offset
        const last = node.children.at(-1)?.position?.end.offset
        if (start.offset !== undefined && end.offset !== undefined) {
          copy += markdown.slice(cursor, start.offset)
          if (ref && paragraphOffset !== undefined)
            copy += formatTitle(ref.title)
          else if (first !== undefined && last !== undefined)
            copy += markdown.slice(first, last)
          cursor = end.offset
        }
      } else if ("children" in node) {
        for (const child of node.children) visit(child)
      }
    }
    for (const node of document.children) {
      const [only] =
        node.type === "paragraph" && node.children.length === 1
          ? node.children
          : []
      if (only?.type === "link") visit(only, node.position?.start.offset)
      else visit(node)
    }
  }
  const missing = Array.from(pending.values())
  copy += markdown.slice(cursor)
  return {
    positions,
    missing,
    copy: [...missing.map((ref) => formatTitle(ref.title)), copy].join("\n\n"),
  }
}

export function markdownVisibleText(
  markdown: string,
  references?: readonly VisualizationReference[],
  options?: { proseOnly?: boolean },
): string {
  // Search reparses the Markdown. Encode punctuation so title text survives
  // math delimiters and formatting, while clipboard text stays literal.
  if (references?.length)
    markdown = visualizationText(markdown, references, (title) =>
      title.replace(/[\p{P}\p{S}]/gu, (char) =>
        char.charCodeAt(0) < 128 ? `&#${char.charCodeAt(0)};` : char,
      ),
    ).copy
  const document = markdownParser.parse(markdown)
  const footnotes = new Map<
    string,
    Extract<Nodes, { type: "footnoteDefinition" }>
  >()
  const collectFootnotes = (node: Nodes): void => {
    // Definitions can occur in containers. Like the GUI's mdast-to-hast
    // conversion, the first definition owns an identifier throughout the tree.
    if (node.type === "footnoteDefinition" && !footnotes.has(node.identifier))
      footnotes.set(node.identifier, node)
    if ("children" in node) node.children.forEach(collectFootnotes)
  }
  collectFootnotes(document)
  const referencedFootnotes: string[] = []
  const visible = (node: Nodes): string => {
    switch (node.type) {
      case "text":
      case "inlineCode":
      case "inlineMath":
        return node.value
      case "code":
      case "math":
      // react-markdown's default skipHtml=false displays raw HTML as text;
      // it does not interpret markup or decode entities within that markup.
      case "html":
        if (options?.proseOnly) return " "
        return node.type === "code" || node.type === "math"
          ? ` ${node.value} `
          : node.value
      case "break":
      case "thematicBreak":
        return " "
      case "definition":
      case "footnoteDefinition":
      case "image":
      case "imageReference":
        return ""
      case "footnoteReference": {
        let index = referencedFootnotes.indexOf(node.identifier)
        if (index === -1) index = referencedFootnotes.push(node.identifier) - 1
        return String(index + 1)
      }
      default: {
        if (!("children" in node)) return ""
        const phrasing =
          node.type === "paragraph" ||
          node.type === "heading" ||
          node.type === "tableCell" ||
          node.type === "emphasis" ||
          node.type === "strong" ||
          node.type === "delete" ||
          node.type === "link" ||
          node.type === "linkReference"
        const content = node.children.map(visible).join(phrasing ? "" : " ")
        return node.type === "emphasis" ||
          node.type === "strong" ||
          node.type === "delete" ||
          node.type === "link" ||
          node.type === "linkReference"
          ? content
          : ` ${content} `
      }
    }
  }
  let text = visible(document)
  // Footnote definitions are rendered after the body in first-reference order.
  // Iteration also visits definitions referenced from another footnote.
  for (const identifier of referencedFootnotes) {
    const definition = footnotes.get(identifier)
    if (definition) text += ` ${definition.children.map(visible).join("")} `
  }
  return text.replace(/\s+/gu, " ").trim()
}
