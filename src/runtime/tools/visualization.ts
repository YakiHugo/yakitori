import { isJsonObject } from "../../protocol/json.ts"
import {
  isVisualizationId,
  isVisualizationTitle,
  visualizationHtmlBytes,
  visualizationTitleLength,
} from "../../protocol/visualization.ts"
import { noToolApprovalRequired } from "./approval-requirements.ts"
import { plainToolName } from "./tool-name.ts"
import type { RuntimeTool, ToolFailure } from "./types.ts"

export function createVisualizationTool(): RuntimeTool {
  return {
    toolName: plainToolName("create_visualization"),
    description:
      "Register a self-contained interactive HTML fragment for this answer. Call directly. This tool records the fragment without running scripts or writing workspace files. Copy the returned Markdown anchor into a standalone paragraph in your final answer.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["title", "html"],
      properties: {
        title: {
          type: "string",
          minLength: 1,
          maxLength: visualizationTitleLength,
          description: "Short single-line caption above the visual in chat.",
        },
        html: {
          type: "string",
          minLength: 1,
          description: [
            "A responsive body fragment up to 256 KiB UTF-8. Use visible HTML or SVG, inline CSS and classic inline scripts after their controls.",
            "Start with <main data-viz>…</main> for a padded, single-column grid with 12px gaps, themed typography, controls, tables and CSS variables --viz-bg, --viz-text, --viz-muted, --viz-line and --viz-accent. Customize for the subject. Avoid a second title, outer card, decorative banners or numbered panels. Reserve color for meaningful differences. Support narrow panes, accessible controls and both themes (html.dark).",
            "For charts use <canvas data-chartjs> to enable the offline Chart.js 4.5.1 global Chart. Label datasets and choose series colors legible in both themes. Give the canvas a dedicated, relatively positioned parent with a fixed height and set maintainAspectRatio: false.",
            "Give single selects, ranges, checkboxes, radios and details stable ids for restoration. Use distinct readable radio values. Mark scroll containers with an id and data-scroll. Add data-selection with a short label only to controls whose choices may help a follow-up question. Listen for change to redraw restored selections.",
            "No external libraries, URLs, filesystem access, network, navigation or parent access.",
          ].join(" "),
        },
      },
    },
    effect: "observe",
    supportsParallelToolCalls: true,
    approvalRequirement: noToolApprovalRequired,
    describeExecution(input) {
      return {
        type: "visualization",
        title:
          isJsonObject(input) && isVisualizationTitle(input.title)
            ? input.title
            : "",
      }
    },
    completeExecution(started, output, succeeded) {
      if (started.type !== "visualization" || !succeeded) return started
      if (!isJsonObject(output) || !isVisualizationId(output.id))
        throw new Error("Missing visualization identity.")
      return { ...started, visualizationId: output.id }
    },
    async execute(input, context) {
      if (context.parentToolCallId !== undefined)
        return invalid(
          "Call create_visualization directly from the answer turn.",
        )
      if (
        !isJsonObject(input) ||
        Object.keys(input).some((key) => key !== "title" && key !== "html") ||
        !isVisualizationTitle(input.title) ||
        typeof input.html !== "string"
      )
        return invalid(
          `Provide only a single-line title of 1–${visualizationTitleLength} characters and an HTML fragment.`,
        )
      const { title, html } = input
      if (
        !html.isWellFormed() ||
        Buffer.byteLength(html) > visualizationHtmlBytes
      )
        return invalid("Provide at most 256 KiB of valid UTF-8 HTML.")
      const issue = await fragmentIssue(html)
      if (issue) return invalid(issue)
      context.signal?.throwIfAborted()
      const id = `viz_${globalThis.crypto.randomUUID()}`
      const label = title.replace(/[\\[\]`*_~<>!|&$]/gu, "\\$&")
      const anchor = `[${label}](yakitori-viz:${id})`
      return {
        ok: true,
        output: { id, title, anchor },
        content: `Accepted for this answer. Rendering is unconfirmed. Place this anchor in its own paragraph.\n\n${anchor}`,
      }
    },
  }
}

// Give the model feedback on unsupported markup. The desktop sandbox still
// enforces isolation at runtime, including resources constructed by scripts.
async function fragmentIssue(html: string): Promise<string | undefined> {
  if (/^\s*<(?:!doctype|html|head|body)\b/iu.test(html))
    return "Provide only the contents of the body, without document wrappers."
  const { load } = await import("cheerio")
  const doc = load(html, {}, false)
  if (
    doc(
      "base, meta, link, iframe, frame, object, embed, [src], [srcset], [poster], [action], [formaction], input[type=file], script[type=module]",
    ).length
  )
    return "Use only inline content and classic scripts. Remove external resources, frames and file or form actions."
  const elements = doc("*")
  if (!elements.not("style, script, template, noscript, title").length)
    return "Include visible HTML or SVG markup in the fragment."
  // CSS references can also occur in SVG presentation attributes.
  const external = (value: string) =>
    /@import\b|\burl\((?!\s*['"]?#)/iu.test(value)
  for (const node of elements) {
    if (!("attribs" in node)) continue
    const href = node.attribs.href
    if (href !== undefined && !href.trim().startsWith("#"))
      return "Only in-document fragment references such as #chart are supported."
    if (
      (node.name === "style" && external(doc(node).text())) ||
      Object.entries(node.attribs).some(
        ([key, value]) =>
          /^(?:style|fill|stroke|filter|mask|clip-path|cursor|marker(?:-start|-mid|-end)?)$/u.test(
            key,
          ) && external(value),
      )
    )
      return "Inline all CSS and remove external url() and @import dependencies."
  }
}

function invalid(message: string): ToolFailure {
  return { ok: false, code: "invalid_tool_input", message, content: message }
}
