import type { Nodes } from "mdast"
import remarkParse from "remark-parse"
import { unified } from "unified"
import { markdownRemarkPlugins } from "./markdown-plugins.ts"

// Match the GUI parser. Regex removal cannot distinguish literal punctuation,
// code, escaped text and table delimiters.
const markdownParser = unified().use(remarkParse).use(markdownRemarkPlugins)

export function markdownVisibleText(markdown: string): string {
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
      case "code":
      case "math":
      // react-markdown's default skipHtml=false displays raw HTML as text;
      // it does not interpret markup or decode entities within that markup.
      case "html":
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
