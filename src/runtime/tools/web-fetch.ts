import { hash } from "node:crypto"
import { isIPv4 } from "node:net"
import { noToolApprovalRequired } from "./approval-requirements.ts"
import {
  completeWebFetchExecution,
  webFetchExecution,
} from "./execution-descriptors.ts"
import { fitText, recoverablePreview, textPreview } from "./result-output.ts"
import { plainToolName } from "./tool-name.ts"
import type {
  RuntimeTool,
  ToolExecutionContext,
  ToolExecutionResult,
} from "./types.ts"

// web_fetch deliberately performs no SSRF protection: it runs with the host
// user's full network authority, same as exec_command. Private-network targets
// are legitimate in this local coding-agent harness.

const MAX_URL_CHARACTERS = 2_048
const MAX_REDIRECTS = 5
const MAX_BODY_BYTES = 5 * 1024 * 1024
const MAX_TEXT_CHARACTERS = 100_000
const DEFAULT_TIMEOUT_MS = 30_000
const renderedPageHint =
  "If the desktop browser is available, use browser_inspect read with the URL for rendered page text."

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const TEXTUAL_APPLICATION_TYPES = new Set([
  "application/json",
  "application/xml",
  "application/javascript",
  "application/x-javascript",
  "application/x-www-form-urlencoded",
])

export type WebFetchToolOptions = {
  readonly timeoutMs?: number
  readonly maxBodyBytes?: number
  readonly maxTextCharacters?: number
  readonly maxRedirects?: number
}

export function createWebFetchTool(
  options: WebFetchToolOptions = {},
): RuntimeTool {
  const limits = {
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    maxBodyBytes: options.maxBodyBytes ?? MAX_BODY_BYTES,
    maxTextCharacters: options.maxTextCharacters ?? MAX_TEXT_CHARACTERS,
    maxRedirects: options.maxRedirects ?? MAX_REDIRECTS,
  }

  return {
    toolName: plainToolName("web_fetch"),
    description:
      "Fetch a specific http(s) URL and return its content as text. Read-only. HTML is converted to markdown with links resolved against the page URL. Redirects to a different origin are not followed; call web_fetch again with the redirect URL instead. Binary content types are not supported. Not a search tool — use it only when you already have a URL.",
    approvalRequirement(input) {
      const parsed = parseWebFetchInput(input)
      return parsed.ok
        ? {
            kind: "approval",
            action: "network_fetch",
            subject: parsed.url.href,
          }
        : noToolApprovalRequired
    },
    effect: "observe",
    supportsParallelToolCalls: true,
    describeExecution: webFetchExecution,
    completeExecution: completeWebFetchExecution,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        url: {
          type: "string",
          maxLength: MAX_URL_CHARACTERS,
          description:
            "The http(s) URL to fetch. http URLs are upgraded to https.",
        },
      },
      required: ["url"],
    },
    async execute(input, context): Promise<ToolExecutionResult> {
      const parsed = parseWebFetchInput(input)
      if (!parsed.ok) return failure("invalid_url", parsed.message)
      if (context.signal?.aborted) {
        return failure(
          "aborted",
          "web_fetch was aborted before the request started.",
        )
      }

      // One deadline for the whole exchange, including the body read:
      // aborting the fetch signal also errors a slow-drip response body
      // mid-read, so the timer stays armed until buildResult has consumed
      // the body.
      const timeout = new AbortController()
      const timer = setTimeout(() => timeout.abort(), limits.timeoutMs)
      const signal =
        context.signal === undefined
          ? timeout.signal
          : AbortSignal.any([timeout.signal, context.signal])
      let current = parsed.url
      let redirects = 0
      try {
        for (;;) {
          const fetched = await fetch(current, {
            redirect: "manual",
            signal,
            headers: {
              "user-agent": "yakitori web_fetch",
              accept:
                "text/markdown,text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            },
          })

          const location = redirectLocation(fetched)
          if (location !== undefined) {
            await fetched.body?.cancel()
            const target = parseRedirectTarget(location, current)
            if (!target.ok) return target.result
            if (target.url.origin !== current.origin) {
              return failure(
                "cross_origin_redirect",
                `web_fetch does not follow redirects to a different origin. The server responded ${fetched.status} with Location: ${target.url.href}. To read that page, call web_fetch again with the new URL.`,
              )
            }
            redirects += 1
            if (redirects > limits.maxRedirects) {
              return failure(
                "too_many_redirects",
                `web_fetch stopped after ${limits.maxRedirects} same-origin redirects (last Location: ${target.url.href}).`,
              )
            }
            current = target.url
            continue
          }

          return await buildResult(fetched, current, redirects, limits, context)
        }
      } catch (error) {
        if (context.signal?.aborted) {
          return failure("aborted", "web_fetch was aborted.")
        }
        if (timeout.signal.aborted) {
          return failure(
            "fetch_timeout",
            `web_fetch timed out after ${Math.round(limits.timeoutMs / 1_000)}s waiting for ${current.href}. ${renderedPageHint}`,
          )
        }
        return failure(
          "network_error",
          `web_fetch failed to fetch ${current.href}: ${error instanceof Error ? error.message : String(error)}. ${renderedPageHint}`,
        )
      } finally {
        clearTimeout(timer)
      }
    },
  }
}

function redirectLocation(response: Response): string | undefined {
  if (!REDIRECT_STATUSES.has(response.status)) return undefined
  return response.headers.get("location") ?? undefined
}

function parseRedirectTarget(
  location: string,
  base: URL,
):
  | { readonly ok: true; readonly url: URL }
  | { readonly ok: false; readonly result: ToolExecutionResult } {
  let target: URL
  try {
    target = new URL(location, base)
  } catch {
    return {
      ok: false,
      result: failure(
        "invalid_redirect",
        `web_fetch received an unparseable redirect Location: ${location}`,
      ),
    }
  }
  if (target.protocol !== "http:" && target.protocol !== "https:") {
    return {
      ok: false,
      result: failure(
        "invalid_redirect",
        `web_fetch only follows redirects to http(s) URLs, got Location: ${target.href}`,
      ),
    }
  }
  if (target.username !== "" || target.password !== "") {
    return {
      ok: false,
      result: failure(
        "invalid_redirect",
        "web_fetch does not follow redirects to URLs with embedded credentials.",
      ),
    }
  }
  return { ok: true, url: upgradeToHttps(target) }
}

async function buildResult(
  response: Response,
  url: URL,
  redirects: number,
  limits: Required<WebFetchToolOptions>,
  context: ToolExecutionContext,
): Promise<ToolExecutionResult> {
  const contentType = response.headers.get("content-type")
  const kind = classifyContentType(contentType)
  if (kind === "binary") {
    await response.body?.cancel()
    const hint = contentType?.trimStart().toLowerCase().startsWith("image/")
      ? " To view the image with the desktop browser and an image-capable model, use browser_act new_tab with background:true, then browser_inspect screenshot with the returned tabId."
      : ""
    return failure(
      "unsupported_content_type",
      `web_fetch cannot return "${contentType ?? "unknown"}" content from ${url.href}. Only textual content (HTML, text/*, JSON, XML) is supported.${hint}`,
    )
  }

  const declaredLength = Number(response.headers.get("content-length"))
  if (Number.isFinite(declaredLength) && declaredLength > limits.maxBodyBytes) {
    await response.body?.cancel()
    return failure(
      "response_too_large",
      `web_fetch refused ${url.href}: content-length ${declaredLength} bytes exceeds the ${limits.maxBodyBytes}-byte limit.`,
    )
  }

  const body = await readBody(response, limits.maxBodyBytes)
  const charset = charsetOf(contentType)
  const decoded = new TextDecoder(charset).decode(body.bytes)
  const rendered =
    kind === "html"
      ? await htmlToText(decoded, url)
      : stripCarriageReturns(decoded)

  const truncated = rendered.length > limits.maxTextCharacters
  const text = truncated
    ? rendered.slice(0, limits.maxTextCharacters)
    : rendered
  const statusLine = `HTTP ${response.status}${response.statusText === "" ? "" : ` ${response.statusText}`}`
  const markers = [
    ...(kind === "html" && response.ok && decoded.trim() && !rendered.trim()
      ? [renderedPageHint]
      : []),
    ...(body.truncated
      ? [
          `(Response body exceeded ${limits.maxBodyBytes} bytes; content truncated.)`,
        ]
      : []),
    ...(truncated
      ? [
          `(Content truncated at ${limits.maxTextCharacters} of ${rendered.length} characters.)`,
        ]
      : []),
  ]
  const content = [statusLine, "", text, ...markers].join("\n")
  const fullContent = [
    statusLine,
    "",
    rendered,
    ...(body.truncated
      ? ["[Response reception limit reached; saved content is incomplete.]"]
      : []),
  ].join("\n")
  const saved =
    truncated &&
    context.rolloutAssets !== undefined &&
    context.rolloutId !== undefined &&
    context.toolCallId !== undefined
      ? await context.rolloutAssets.saveToolFile(
          context.rolloutId,
          context.toolCallId,
          "page.txt",
          Buffer.from(fullContent),
        )
      : undefined
  const metadata = {
    url: url.href,
    status: response.status,
    contentType: contentType ?? null,
    redirects,
    truncated: truncated || body.truncated,
    characters: text.length,
  }
  return {
    ok: true,
    output: {
      ...metadata,
      ...(saved === undefined ? {} : { outputPath: saved.path }),
      content,
    },
    content,
    ...(saved === undefined
      ? {}
      : {
          // The preview can stay identical while the end of the page changes.
          stableObservation: { ...metadata, sha256: hash("sha256", fullContent) },
          presentation: {
            toModelContent(budget) {
              const notice = `[Page preview truncated. Full received text saved to ${saved.path}. Use read_file with offset and limit, or a bounded command for long lines.${body.truncated ? " Response reception limit reached; saved text is incomplete." : ""}]`
              const previewBudget = {
                maxBytes: Math.min(budget.maxBytes, Buffer.byteLength(content)),
                maxLines: budget.maxLines,
              }
              if (fitText(notice, previewBudget) !== notice)
                return {
                  ...recoverablePreview(
                    [{ type: "text", text: fullContent }],
                    previewBudget,
                    notice,
                    saved.path,
                  ),
                  recoveryFiles: [saved.reference],
                }
              return {
                recoveryFiles: [saved.reference],
                content: [
                  {
                    type: "text",
                    text: textPreview(fullContent, previewBudget, notice),
                  },
                ],
              }
            },
          },
        }),
  }
}

async function readBody(
  response: Response,
  maxBodyBytes: number,
): Promise<{ readonly bytes: Buffer; readonly truncated: boolean }> {
  if (response.body === null)
    return { bytes: Buffer.alloc(0), truncated: false }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let received = 0
  let truncated = false
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    received += value.byteLength
    if (received > maxBodyBytes) {
      const kept = value.subarray(
        0,
        value.byteLength - (received - maxBodyBytes),
      )
      if (kept.byteLength > 0) chunks.push(kept)
      truncated = true
      await reader.cancel().catch(() => {})
      break
    }
    chunks.push(value)
  }
  return { bytes: Buffer.concat(chunks), truncated }
}

type BodyKind = "html" | "text" | "binary"

function classifyContentType(contentType: string | null): BodyKind {
  if (contentType === null) return "text"
  const mediaType = (contentType.split(";")[0] ?? "").trim().toLowerCase()
  if (mediaType === "text/html" || mediaType === "application/xhtml+xml") {
    return "html"
  }
  if (
    mediaType.startsWith("text/") ||
    TEXTUAL_APPLICATION_TYPES.has(mediaType) ||
    mediaType.endsWith("+json") ||
    mediaType.endsWith("+xml")
  ) {
    return "text"
  }
  return "binary"
}

function charsetOf(contentType: string | null): string {
  const label = /charset\s*=\s*"?([^\s;"]+)/i.exec(contentType ?? "")?.[1]
  if (label === undefined) return "utf-8"
  try {
    return new TextDecoder(label).encoding
  } catch {
    return "utf-8"
  }
}

function stripCarriageReturns(text: string): string {
  return text.replace(/\r\n?/g, "\n")
}

// Grok's web_fetch design: parse HTML, detach boilerplate, then use a Markdown
// converter. Real parsers handle raw-text elements and malformed markup without
// letting a script's apparent tags consume the remainder of the article.
export async function htmlToText(html: string, pageUrl?: URL): Promise<string> {
  const [{ load }, { default: TurndownService }, { gfm }] = await Promise.all([
    import("cheerio"),
    import("turndown"),
    import("turndown-plugin-gfm"),
  ])
  const document = load(html)
  const baseHref = document("base[href]").first().attr("href")
  const baseUrl =
    baseHref === undefined ? pageUrl : (URL.parse(baseHref, pageUrl) ?? pageUrl)
  document(
    "head, script, style, noscript, template, svg, iframe, object, embed, nav, footer, " +
      "[class*='cookie'], [class*='sidebar'], [id*='cookie'], [id*='sidebar']",
  )
    .not("html")
    .remove()
  document("header").not("article header, main header").remove()
  const advert =
    /(?:^|\s)(?:ad|ads|advert|advertising|advertisement)(?:[-_]|\s|$)/i
  document("[id], [class]")
    .not("html, body")
    .each((_index, element) => {
      const node = document(element)
      if (advert.test(`${node.attr("id") ?? ""} ${node.attr("class") ?? ""}`))
        node.remove()
    })
  for (const [selector, attribute] of [
    ["a[href]", "href"],
    ["img[src]", "src"],
  ] as const) {
    document(selector).each((_index, element) => {
      const node = document(element)
      const value = node.attr(attribute) ?? ""
      const resolved = URL.parse(value, baseUrl)
      if (
        resolved !== null &&
        ["javascript:", "vbscript:", "data:"].includes(resolved.protocol)
      ) {
        node.removeAttr(attribute)
      } else if (resolved !== null) {
        node.attr(attribute, resolved.href)
      }
    })
  }
  document("pre").each((_index, element) => {
    const node = document(element)
    if (node.children("code").length === 0) {
      const code = document("<code>").text(node.text())
      node.empty().append(code)
    }
  })
  const converter = new TurndownService({
    headingStyle: "atx",
    codeBlockStyle: "fenced",
    bulletListMarker: "-",
  })
  converter.use(gfm)
  return converter.turndown(document.html())
}

function parseWebFetchInput(
  input: unknown,
):
  | { readonly ok: true; readonly url: URL }
  | { readonly ok: false; readonly message: string } {
  if (
    typeof input !== "object" ||
    input === null ||
    Array.isArray(input) ||
    typeof (input as Record<string, unknown>).url !== "string"
  ) {
    return { ok: false, message: "web_fetch url must be a string." }
  }
  const unknown = Object.keys(input).find((key) => key !== "url")
  if (unknown !== undefined)
    return { ok: false, message: `web_fetch does not accept ${unknown}.` }
  const raw = (input as Record<string, unknown>).url as string
  if (raw.length === 0 || raw.length > MAX_URL_CHARACTERS) {
    return {
      ok: false,
      message: `web_fetch url must be 1-${MAX_URL_CHARACTERS} characters.`,
    }
  }
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return { ok: false, message: `web_fetch could not parse the URL: ${raw}` }
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return {
      ok: false,
      message: `web_fetch only supports http(s) URLs, got "${url.protocol}".`,
    }
  }
  if (url.username !== "" || url.password !== "") {
    return {
      ok: false,
      message: "web_fetch does not accept URLs with embedded credentials.",
    }
  }
  return { ok: true, url: upgradeToHttps(url) }
}

// Plain http is upgraded to https, except for loopback: local dev servers
// speak http and would break.
function upgradeToHttps(url: URL): URL {
  if (url.protocol !== "http:" || isLoopback(url)) return url
  const upgraded = new URL(url.href)
  upgraded.protocol = "https:"
  return upgraded
}

function isLoopback(url: URL): boolean {
  const { hostname } = url
  return (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname === "[::1]" ||
    (isIPv4(hostname) && hostname.startsWith("127."))
  )
}

function failure(code: string, message: string): ToolExecutionResult {
  return {
    ok: false,
    code,
    message,
    content: `${code}: ${message}`,
  }
}
