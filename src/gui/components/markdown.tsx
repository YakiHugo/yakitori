import { defaultSchema, type Schema } from "hast-util-sanitize"
import { Globe } from "lucide-react"
import type { MouseEvent, ReactNode } from "react"
import {
  createContext,
  isValidElement,
  memo,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react"
import type { Components, ExtraProps } from "react-markdown"
import Markdown, { defaultUrlTransform } from "react-markdown"
import rehypeKatex from "rehype-katex"
import rehypeRaw from "rehype-raw"
import rehypeSanitize from "rehype-sanitize"
import type { HighlighterCore } from "shiki/core"
import type { SimpleIcon } from "simple-icons"
import {
  siAnthropic,
  siApple,
  siGithub,
  siMedium,
  siNextdotjs,
  siNotion,
  siThreads,
  siVercel,
  siWikipedia,
  siX,
} from "simple-icons"
import type { PluggableList } from "unified"
import "katex/dist/katex.min.css"
import type { CitationSource } from "../../protocol/execution-view.ts"
import { markdownRemarkPlugins } from "../../shared/markdown-plugins.ts"
import {
  createMarkdownCitationPlugin,
  type InlineCitation,
} from "../lib/markdown-citations.ts"
import { openFileTarget, openUrlTarget } from "../lib/open-resource.ts"
import { createStreamingMarkdownPlugin } from "../lib/streaming-markdown.ts"
import {
  type BundledLanguage,
  normalizeLanguage,
  useHighlighter,
} from "../lib/syntax-highlighter.ts"
import { cn } from "../lib/utils.ts"
import { useSessionStore } from "../store/renderer-stores.ts"
import { useWorkspaceStore } from "../store/workspace-store.ts"
import { FileGlyph } from "./file-glyph.tsx"
import { MarkdownCitation } from "./markdown-citation.tsx"
import {
  MarkdownImage,
  type MarkdownImageContext,
  MarkdownImageInLink,
} from "./markdown-image.tsx"
import { MarkdownTable } from "./markdown-table.tsx"
import { MermaidDiagram } from "./mermaid-diagram.tsx"
import { CopyIconButton } from "./response-actions.tsx"

// Model streams commonly deliver several deltas within one animation window;
// this brief quiet period coalesces them while keeping completed blocks prompt.
const highlightSettleMs = 120
const trustedHtmlSchema: Schema = {
  ...defaultSchema,
  attributes: {
    ...defaultSchema.attributes,
    "*": [...(defaultSchema.attributes?.["*"] ?? []), "className", "data*"],
  },
}
const MarkdownStreamingSourceContext = createContext<string | undefined>(
  undefined,
)

function streamingFenceState(
  node: ExtraProps["node"],
  markdown: string | undefined,
): Readonly<{ streaming: boolean; incompleteLastLine: boolean }> {
  if (markdown === undefined)
    return { streaming: false, incompleteLastLine: false }
  const start = node?.position?.start.offset
  const end = node?.position?.end.offset
  if (start === undefined || end === undefined)
    return { streaming: true, incompleteLastLine: false }
  const block = markdown.slice(start, end)
  const opening = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(block)?.[1]
  if (opening === undefined)
    return { streaming: false, incompleteLastLine: false }
  const lineBreak = block.lastIndexOf("\n")
  if (lineBreak === -1) return { streaming: true, incompleteLastLine: true }
  const lastLine = block.slice(lineBreak + 1)
  const closingMatch = /^([ \t>]*)(`{3,}|~{3,})[ \t\r]*$/.exec(lastLine)
  if (closingMatch !== null) {
    const [, closingPrefix = "", closing = ""] = closingMatch
    let lineStart = start
    while (
      lineStart > 0 &&
      markdown[lineStart - 1] !== "\n" &&
      markdown[lineStart - 1] !== "\r"
    )
      lineStart -= 1
    const quoteDepth = (prefix: string) => prefix.replace(/[^>]/g, "").length
    if (
      closing[0] === opening[0] &&
      closing.length >= opening.length &&
      quoteDepth(closingPrefix) === quoteDepth(markdown.slice(lineStart, start))
    )
      return { streaming: false, incompleteLastLine: false }
  }
  return {
    streaming: true,
    incompleteLastLine: !/^[ \t>]*\r?$/.test(lastLine),
  }
}

function highlight(
  highlighter: HighlighterCore,
  code: string,
  language: string,
): string | undefined {
  try {
    return highlighter.codeToHtml(code, {
      lang: language,
      themes: { light: "github-light", dark: "github-dark" },
      defaultColor: false,
    })
  } catch {
    return undefined
  }
}

function FencedCode({
  code,
  language,
}: {
  readonly code: string
  readonly language: string | undefined
}) {
  const normalized =
    language === undefined ? undefined : normalizeLanguage(language)
  const highlighter = useHighlighter(normalized)
  const [highlighted, setHighlighted] = useState<{
    readonly code: string
    readonly language: BundledLanguage
    readonly html: string
  }>()
  useEffect(() => {
    if (highlighter === undefined || normalized === undefined) return
    // Stream deltas replace this timer, so the renderer stays cheap and shows
    // current plain text until the block has settled.
    const timer = window.setTimeout(() => {
      const html = highlight(highlighter, code, normalized)
      if (html !== undefined)
        setHighlighted({ code, language: normalized, html })
    }, highlightSettleMs)
    return () => window.clearTimeout(timer)
  }, [highlighter, code, normalized])
  const html =
    highlighted?.code === code && highlighted.language === normalized
      ? highlighted.html
      : undefined
  return (
    <div className="markdown-code-block group/code relative min-w-0">
      <div className="absolute top-2 right-2 z-10 rounded-md bg-background/90 text-xs text-muted-foreground opacity-0 transition-opacity group-hover/code:opacity-100 focus-within:opacity-100">
        <CopyIconButton text={code} label="code" />
      </div>
      {html === undefined ? (
        <pre>
          <code>{code}</code>
        </pre>
      ) : (
        // biome-ignore lint/security/noDangerouslySetInnerHtml: shiki escapes the code text when generating this markup.
        <div dangerouslySetInnerHTML={{ __html: html }} />
      )}
    </div>
  )
}

function MarkdownPre({
  node,
  children,
}: {
  readonly node?: ExtraProps["node"]
  readonly children?: ReactNode
}) {
  const streamingSource = useContext(MarkdownStreamingSourceContext)
  const codeProps = isValidElement(children)
    ? (children.props as { className?: unknown; children?: unknown })
    : undefined
  const code =
    typeof codeProps?.children === "string" ? codeProps.children : undefined
  if (code === undefined) return <pre>{children}</pre>
  const language =
    typeof codeProps?.className === "string"
      ? /language-([\w#+-]+)/.exec(codeProps.className)?.[1]
      : undefined
  if (language?.toLowerCase() === "mermaid") {
    const fence = streamingFenceState(node, streamingSource)
    return (
      <MermaidDiagram
        source={code}
        streaming={fence.streaming}
        incompleteLastLine={fence.incompleteLastLine}
      />
    )
  }
  return <FencedCode code={code} language={language} />
}

function parseFileHref(href: string): { path: string; line?: number } {
  let decoded = href
  try {
    decoded = decodeURIComponent(href)
  } catch {
    // Malformed percent escapes: use the raw href as the path.
  }
  const match = /^(.*?)(?::(\d+)(?::\d+)?)?$/.exec(decoded)
  const path = match?.[1] ?? decoded
  const line = match?.[2] === undefined ? undefined : Number(match[2])
  return line === undefined ? { path } : { path, line }
}

function isLocalFileHref(href: string): boolean {
  return (
    /^file:\/\/\//i.test(href) || /^[^:/?#]*\.[^:/?#]+:\d+(?::\d+)?$/.test(href)
  )
}

function markdownUrlTransform(url: string, key: string): string {
  // The image renderer classifies sources before loading them; retain local
  // file and image data URLs here rather than losing them to link sanitization.
  if (key === "src") return url
  // Preserve the file targets this renderer handles itself; react-markdown
  // otherwise treats a root filename followed by a line as an unknown scheme.
  return key === "href" && isLocalFileHref(url) ? url : defaultUrlTransform(url)
}

// Monochrome dark-ink sites whose /favicon.ico is black on transparent; draw
// their official mark in currentColor so it follows both light and dark themes.
const monochromeBrandHosts: ReadonlyArray<readonly [string, SimpleIcon]> = [
  ["github.com", siGithub],
  ["vercel.com", siVercel],
  ["x.com", siX],
  ["twitter.com", siX],
  ["notion.so", siNotion],
  ["notion.site", siNotion],
  ["nextjs.org", siNextdotjs],
  ["apple.com", siApple],
  ["medium.com", siMedium],
  ["anthropic.com", siAnthropic],
  ["wikipedia.org", siWikipedia],
  ["threads.net", siThreads],
  ["threads.com", siThreads],
]

function brandLinkIcon(hostname: string): SimpleIcon | undefined {
  const normalized = hostname.toLowerCase()
  return monochromeBrandHosts.find(
    ([domain]) => normalized === domain || normalized.endsWith(`.${domain}`),
  )?.[1]
}

function WebLinkIcon({ href }: { href: string }) {
  const [loaded, setLoaded] = useState(false)
  const [failed, setFailed] = useState(false)
  let url: URL
  try {
    url = new URL(href)
  } catch {
    return (
      <span className="markdown-link-icon" aria-hidden="true">
        <Globe />
      </span>
    )
  }
  const brand = brandLinkIcon(url.hostname)
  if (brand !== undefined) {
    return (
      <span className="markdown-link-icon" aria-hidden="true">
        <svg aria-hidden="true" viewBox="0 0 24 24" data-brand={brand.slug}>
          <path d={brand.path} fill="currentColor" />
        </svg>
      </span>
    )
  }
  return (
    <span className="markdown-link-icon" aria-hidden="true">
      {!loaded && <Globe />}
      {!failed && (
        <img
          src={`${url.origin}/favicon.ico`}
          alt=""
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          style={{ visibility: loaded ? "visible" : "hidden" }}
          onLoad={() => setLoaded(true)}
          onError={() => {
            setLoaded(false)
            setFailed(true)
          }}
        />
      )}
    </span>
  )
}

function MarkdownLink({
  href,
  children,
  workspaceRoot,
  documentPath,
}: Readonly<{
  href?: string | undefined
  children?: ReactNode
  workspaceRoot?: string | undefined
  documentPath?: string | undefined
}>) {
  const [openError, setOpenError] = useState<string>()
  if (href === undefined) return <span>{children}</span>
  if (/^https?:\/\//i.test(href)) {
    return (
      <a
        className="markdown-resource-link"
        href={href}
        title={href}
        onClick={(event: MouseEvent) => {
          event.preventDefault()
          if (event.metaKey || event.ctrlKey)
            void openUrlTarget({ kind: "url", url: href })
          else useWorkspaceStore.getState().openBrowser(href)
        }}
      >
        <WebLinkIcon key={href} href={href} />
        <span className="markdown-link-label">{children}</span>
      </a>
    )
  }
  if (href.startsWith("#")) return <a href={href}>{children}</a>
  const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(href)
  if (hasScheme && !isLocalFileHref(href)) {
    // mailto:, intent:, and other schemes never navigate the app shell.
    return (
      <a
        href={href}
        onClick={(event: MouseEvent) => {
          event.preventDefault()
        }}
      >
        {children}
      </a>
    )
  }
  const file = parseFileHref(href.replace(/^file:\/\//i, ""))
  if (file.path === "") return <span>{children}</span>
  // Codex-style file chip: language glyph plus a line suffix. The suffix is
  // skipped when the authored label already ends with the line, and hidden
  // from the accessible name either way.
  const labelText = typeof children === "string" ? children.trim() : undefined
  const lineSuffix =
    file.line !== undefined &&
    !(labelText !== undefined && /:\d+(?::\d+)?$/.test(labelText))
      ? file.line
      : undefined
  // File documents resolve links from their directory; conversation links
  // continue to resolve from the workspace. Normalize before opening a tab so
  // parent links don't become a path outside that tab's filesystem root.
  if (documentPath?.startsWith("/") && !file.path.startsWith("/")) {
    const segments = documentPath.split("/").slice(0, -1)
    for (const segment of file.path.split("/")) {
      if (segment === "..") segments.pop()
      else if (segment !== "" && segment !== ".") segments.push(segment)
    }
    file.path = `/${segments.filter(Boolean).join("/")}`
  }
  return (
    <a
      className="markdown-resource-link"
      href={href}
      title={openError ?? href}
      onClick={(event: MouseEvent) => {
        event.preventDefault()
        setOpenError(undefined)
        if (!event.metaKey && !event.ctrlKey) {
          if (file.path.startsWith("/")) {
            const separator = file.path.lastIndexOf("/")
            useWorkspaceStore
              .getState()
              .openFile(
                file.path.slice(separator + 1),
                file.path.slice(0, separator) || "/",
              )
            return
          }
          if (workspaceRoot) {
            useWorkspaceStore.getState().openFile(file.path, workspaceRoot)
            return
          }
        }
        void openFileTarget(
          {
            kind: "file",
            path: file.path,
            ...(file.line === undefined ? {} : { line: file.line }),
          },
          workspaceRoot,
        ).catch((reason: unknown) => {
          setOpenError(
            reason instanceof Error ? reason.message : "Could not open file.",
          )
        })
      }}
    >
      <span className="markdown-link-icon" aria-hidden="true">
        <FileGlyph path={file.path} />
      </span>
      <span className="markdown-link-label">{children}</span>
      {lineSuffix === undefined ? null : (
        <span className="markdown-link-line" aria-hidden="true">
          :{lineSuffix}
        </span>
      )}
    </a>
  )
}

function createMarkdownComponents(
  workspaceRoot: string | undefined,
  documentPath: string | undefined,
  imageContext: MarkdownImageContext,
  apiBase: string,
  citations: readonly InlineCitation[],
  citationListId: string | undefined,
  compactImages: boolean,
): Components {
  return {
    a: (props) => (
      <MarkdownImageInLink value={true}>
        <MarkdownLink
          {...props}
          workspaceRoot={workspaceRoot}
          documentPath={documentPath}
        />
      </MarkdownImageInLink>
    ),
    img: ({ src, alt, title }) => (
      <MarkdownImage
        src={typeof src === "string" ? src : undefined}
        alt={alt}
        title={title}
        context={imageContext}
        apiBase={apiBase}
        compact={compactImages}
      />
    ),
    pre: MarkdownPre,
    table: MarkdownTable,
    ...(citations.length && citationListId !== undefined
      ? {
          sup: ({ node, ...props }) => {
            const index = node?.properties.dataCitationIndex
            const citation =
              typeof index === "number" ? citations[index] : undefined
            return citation === undefined ? (
              <sup {...props} />
            ) : (
              <MarkdownCitation citation={citation} listId={citationListId} />
            )
          },
        }
      : {}),
  }
}

export const MarkdownView = memo(function MarkdownView({
  text,
  className,
  workspaceRoot,
  documentPath,
  imageScope,
  sessionId,
  apiBase: apiBaseOverride,
  streaming = false,
  allowRawHtml = false,
  compactImages = false,
  sources,
  citationListId,
}: Readonly<{
  text: string
  className?: string
  workspaceRoot?: string | undefined
  documentPath?: string | undefined
  imageScope?: MarkdownImageContext["kind"] | undefined
  sessionId?: string | undefined
  apiBase?: string | undefined
  streaming?: boolean
  allowRawHtml?: boolean
  compactImages?: boolean
  sources?: readonly CitationSource[] | undefined
  citationListId?: string
}>) {
  const defaultApiBase = useSessionStore((state) => state.apiBase)
  const apiBase = apiBaseOverride ?? defaultApiBase
  const resolvedImageContext = useMemo<MarkdownImageContext>(() => {
    if (imageScope === "conversation") {
      return { kind: "conversation", workspaceRoot, sessionId }
    }
    if (imageScope === "restricted") return { kind: "restricted" }
    if (imageScope === "workspace-document") {
      return documentPath && workspaceRoot
        ? { kind: "workspace-document", workspaceRoot, documentPath }
        : { kind: "restricted" }
    }
    if (imageScope === "workspace-only") {
      return workspaceRoot
        ? { kind: "workspace-only", workspaceRoot }
        : { kind: "restricted" }
    }
    return documentPath && workspaceRoot
      ? { kind: "workspace-document", workspaceRoot, documentPath }
      : workspaceRoot
        ? { kind: "workspace-only", workspaceRoot }
        : { kind: "restricted" }
  }, [imageScope, documentPath, workspaceRoot, sessionId])
  const citations = useMemo(
    () =>
      streaming || allowRawHtml || citationListId === undefined
        ? []
        : (sources ?? []).flatMap((source, index) =>
            (source.mentions ?? []).map((mention) => ({
              ...mention,
              source,
              number: index + 1,
            })),
          ),
    [sources, streaming, allowRawHtml, citationListId],
  )
  const components = useMemo(
    () =>
      createMarkdownComponents(
        workspaceRoot,
        documentPath,
        resolvedImageContext,
        apiBase,
        citations,
        citationListId,
        compactImages,
      ),
    [
      workspaceRoot,
      documentPath,
      resolvedImageContext,
      apiBase,
      citations,
      citationListId,
      compactImages,
    ],
  )
  const useIncrementalParser =
    streaming && /(?:^|\n) {0,3}(?:`{3}|~{3})/.test(text)
  const remarkPlugins = useMemo<PluggableList>(
    () => [
      ...markdownRemarkPlugins,
      ...(useIncrementalParser ? [createStreamingMarkdownPlugin()] : []),
      ...(citations.length ? [createMarkdownCitationPlugin(citations)] : []),
    ],
    [useIncrementalParser, citations],
  )
  const rehypePlugins = useMemo<PluggableList>(() => {
    const plugins: PluggableList = []
    if (allowRawHtml)
      plugins.push(rehypeRaw, [rehypeSanitize, trustedHtmlSchema])
    plugins.push([rehypeKatex, { trust: false, maxSize: 20, maxExpand: 1000 }])
    return plugins
  }, [allowRawHtml])
  return (
    <div className={cn("markdown", className)}>
      <MarkdownStreamingSourceContext value={streaming ? text : undefined}>
        <Markdown
          remarkPlugins={remarkPlugins}
          rehypePlugins={rehypePlugins}
          components={components}
          urlTransform={markdownUrlTransform}
        >
          {text}
        </Markdown>
      </MarkdownStreamingSourceContext>
    </div>
  )
})
