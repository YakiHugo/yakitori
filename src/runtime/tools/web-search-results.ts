import type { WebSearchProviderId } from "../../protocol/configuration.ts"
import { citationURL } from "../../shared/citation-sources.ts"
import { fitText } from "./result-output.ts"

export const NUM_RESULTS = 8
export const SEARCH_WINDOW_MS = 25_000

export type WebSearchFailureCode =
  | "search_timeout"
  | "aborted"
  | "network_error"
  | "search_rate_limited"
  | "search_access_denied"
  | "search_error"

export type WebSearchOutcome =
  | Readonly<{
      ok: true
      text: string
      links?: { title: string; url: string }[]
      provider?: WebSearchProviderId
    }>
  | Readonly<{
      ok: false
      code: WebSearchFailureCode
      message: string
      terminal?: boolean
    }>

export type SearchResult = Readonly<{
  title: string
  url: string
  content?: string
  published?: string
}>

export function parseExaResults(text: string): SearchResult[] {
  const blocks = text.replaceAll("\r\n", "\n").split(/\n---\n|\n\n(?=Title:)/)
  return blocks.flatMap((block) => {
    // A page excerpt can itself contain URL: lines and other metadata.
    const [header = "", body] = block.split(/^(?:Highlights|Text):([\s\S]*)/m)
    const title = header.match(/^\s*Title:(.*)/)?.[1]?.trim()
    const url = header.match(/^URL:(.*)$/m)?.[1]?.trim()
    if (title === undefined || !url) return []
    const published = header.match(/^Published(?: Date)?:(.*)$/m)?.[1]?.trim()
    const content = body?.trim()
    return [
      {
        title: title === "N/A" ? "" : title,
        url,
        ...(published && published !== "N/A" ? { published } : {}),
        ...(content ? { content } : {}),
      },
    ]
  })
}

export function formatSearchResults(results: readonly SearchResult[]): {
  text: string
  links: { title: string; url: string }[]
} {
  const links: { title: string; url: string }[] = []
  const excerpts: string[] = []
  for (const result of results) {
    const raw = result.url.trim()
    if (!/^https?:\/\/\S+$/i.test(raw)) continue
    const url = citationURL(raw)
    if (!url || links.some((link) => link.url === url)) continue
    const title = result.title.trim().replace(/\s+/g, " ")
    links.push({ title: title && title !== "N/A" ? title : url, url })
    const detail = [result.published, result.content].join(" ").trim()
    if (detail)
      excerpts.push(`[${links.length}] ${detail.replace(/\s+/g, " ")}`)
    if (links.length === NUM_RESULTS) break
  }

  // Batched calls share the history budget. Put sources first, with at most
  // 1,280 bytes of titles, then spend the remaining 10,000-byte allowance.
  let text = links
    .map(({ title, url }, index) => {
      const label = fitText(title, { maxBytes: 160, maxLines: 1 })
      return `[${index + 1}] ${title === url ? url : `${label} — ${url}`}`
    })
    .join("\n")
  const maxBytes = Math.floor(
    (10_000 - Buffer.byteLength(text)) / Math.max(1, excerpts.length),
  )
  if (maxBytes > 0)
    for (const excerpt of excerpts)
      text += fitText(`\n${excerpt}`, { maxBytes, maxLines: 2 })
  return { text, links }
}
