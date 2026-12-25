import { Globe } from "lucide-react"
import type { MouseEvent, ReactNode } from "react"
import {
  createContext,
  Fragment,
  isValidElement,
  memo,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import type { Components, ExtraProps } from "react-markdown"
import Markdown, { defaultUrlTransform } from "react-markdown"
import rehypeKatex from "rehype-katex"
import rehypeRaw from "rehype-raw"
import rehypeSanitize, {
  defaultSchema,
  type Options as SanitizeOptions,
} from "rehype-sanitize"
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
import {
  type MarkdownFrame,
  streamingFrame,
} from "../lib/streaming-markdown.ts"
import {
  type BundledLanguage,
  normalizeLanguage,
  useHighlighter,
} from "../lib/syntax-highlighter.ts"
import { cn } from "../lib/utils.ts"
import { useSessionStore } from "../store/renderer-stores.ts"
import { useWorkspaceStore } from "../store/workspace-store.ts"
import { FileGlyph } from "./file-glyph.tsx"
import {
  InlineVisualization,
  type VisualizationPlacement,
} from "./inline-visualization.tsx"
import { MarkdownCitation } from "./markdown-citation.tsx"
import {
  MarkdownImage,
  type MarkdownImageContext,
  MarkdownImageInLink,
} from "./markdown-image.tsx"
import { MarkdownTable } from "./markdown-table.tsx"
import { MermaidDiagram } from "./mermaid-diagram.tsx"
import { CopyIconButton } from "./response-actions.tsx"
import { TranscriptVisibilityContext } from "./transcript-disclosure.tsx"

// Model streams commonly deliver several deltas within one animation window;
// this brief quiet period coalesces them while keeping completed blocks prompt.
const highlightSettleMs = 120
const trustedHtmlSchema: SanitizeOptions = {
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

const FencedCode = memo(function FencedCode({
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
})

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

type ParsedFileHref = {
  path: string
  line?: number
  endLine?: number
}

const localFileUrlPrefix = /^file:\/\/(?:localhost)?\//i
const localFileLineSuffix =
  /^[^:/?#]*\.[^:/?#]+:\d+(?::\d+)?(?:-\d+(?::\d+)?)?(?:[?#].*)?$/

function parseLineRange(
  startText: string,
  endText?: string,
): { line?: number; endLine?: number } {
  const start = Number(startText)
  if (!Number.isSafeInteger(start) || start < 1) return {}
  if (endText === undefined) return { line: start }
  const end = Number(endText)
  if (!Number.isSafeInteger(end) || end < 1) return { line: start }
  const low = Math.min(start, end)
  const high = Math.max(start, end)
  return high > low ? { line: low, endLine: high } : { line: low }
}

function parseLineAnchor(fragment: string): {
  line?: number
  endLine?: number
} {
  const match = /^L(\d+)(?:(?:C|:)\d+)?(?:-L?(\d+)(?:(?:C|:)\d+)?)?$/i.exec(
    fragment,
  )
  if (match === null) return {}
  return parseLineRange(match[1] ?? "", match[2])
}

function parseFileHref(href: string): ParsedFileHref {
  const isFileUrl = localFileUrlPrefix.test(href)
  const withoutScheme = isFileUrl
    ? href.replace(/^file:\/\/(?:localhost)?/i, "")
    : href
  // Split URI fragment and query before percent-decoding so an encoded %23 or
  // %3F inside a filename remains part of the path.
  const hashIndex = withoutScheme.indexOf("#")
  const beforeHash =
    hashIndex === -1 ? withoutScheme : withoutScheme.slice(0, hashIndex)
  const fragment = hashIndex === -1 ? "" : withoutScheme.slice(hashIndex + 1)
  const queryIndex = beforeHash.indexOf("?")
  const rawPath =
    queryIndex === -1 ? beforeHash : beforeHash.slice(0, queryIndex)
  let decoded = rawPath
  try {
    decoded = decodeURIComponent(rawPath)
  } catch {
    // Malformed percent escapes: use the raw path segment as-is.
  }
  if (isFileUrl) decoded = decoded.replace(/^\/([a-z]:[\\/])/i, "$1")
  const colonMatch = /^(.*?):(\d+)(?::\d+)?(?:-(\d+)(?::\d+)?)?$/.exec(decoded)
  const path = colonMatch?.[1] ?? decoded
  const fragmentRange = fragment === "" ? {} : parseLineAnchor(fragment)
  const colonRange =
    colonMatch === null
      ? {}
      : parseLineRange(colonMatch[2] ?? "", colonMatch[3])
  const range = fragmentRange.line !== undefined ? fragmentRange : colonRange
  return {
    path,
    ...(range.line === undefined ? {} : { line: range.line }),
    ...(range.endLine === undefined ? {} : { endLine: range.endLine }),
  }
}

function isLocalFileHref(href: string): boolean {
  return localFileUrlPrefix.test(href) || localFileLineSuffix.test(href)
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
  const file = parseFileHref(href)
  if (file.path === "") return <span>{children}</span>
  // Codex-style file chip: language glyph plus a line suffix. The suffix is
  // skipped when the authored label already ends with the line, and hidden
  // from the accessible name either way.
  const labelText = typeof children === "string" ? children.trim() : undefined
  const labelHasLine =
    labelText !== undefined &&
    /(?::\d+(?::\d+)?(?:-\d+(?::\d+)?)?|#L\d+(?:(?:C|:)\d+)?(?:-L?\d+(?:(?:C|:)\d+)?)?)$/i.test(
      labelText,
    )
  const lineSuffix =
    file.line !== undefined && !labelHasLine
      ? file.endLine !== undefined
        ? `${file.line}-${file.endLine}`
        : `${file.line}`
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
  const lineRange =
    file.line === undefined
      ? undefined
      : {
          startLine: file.line,
          ...(file.endLine === undefined ? {} : { endLine: file.endLine }),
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
                lineRange,
              )
            return
          }
          if (workspaceRoot) {
            useWorkspaceStore
              .getState()
              .openFile(file.path, workspaceRoot, lineRange)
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
  placements: VisualizationPlacement | undefined,
): Components {
  return {
    ...(placements?.positions.size
      ? {
          p: ({ node, ...props }) => {
            const offset = node?.position?.start.offset
            const source =
              offset === undefined
                ? undefined
                : placements.positions.get(offset)
            return source ? (
              <InlineVisualization
                key={source.id}
                placements={placements}
                source={source}
              />
            ) : (
              <p {...props} />
            )
          },
        }
      : {}),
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

// Limit continuous bursts to 20 display updates/s. A quiet stream pays no
// delay, and the deadline is measured from the last flush, not the last token.
const streamIntervalMs = 50

function useMarkdownSections(
  text: string,
  enabled: boolean,
): MarkdownFrame["sections"] {
  const visible = useContext(TranscriptVisibilityContext)
  const [frame, setFrame] = useState(() =>
    enabled ? streamingFrame(text) : undefined,
  )
  const lastInput = useRef(text)
  const lastFlush = useRef<number | undefined>(undefined)
  useLayoutEffect(() => {
    // Closed disclosures retain their children. Cancel queued work and
    // show the latest text immediately when the disclosure reopens.
    if (!enabled || !visible) {
      lastFlush.current = undefined
      if (!enabled && frame) setFrame(undefined)
      return
    }
    const appended = text.startsWith(lastInput.current)
    lastInput.current = text
    if (frame?.text === text) return
    function flush() {
      lastFlush.current = performance.now()
      setFrame(streamingFrame(text, appended ? frame : undefined))
    }
    const remaining =
      (lastFlush.current ?? 0) + streamIntervalMs - performance.now()
    if (!appended || lastFlush.current === undefined || remaining <= 0) {
      flush()
      return
    }
    const timer = window.setTimeout(flush, remaining)
    return () => window.clearTimeout(timer)
  }, [text, enabled, visible, frame])

  return enabled && frame ? frame.sections : [{ offset: 0, text }]
}

const MarkdownSection = memo(function MarkdownSection({
  text,
  streaming,
  components,
  remarkPlugins,
  rehypePlugins,
}: Readonly<{
  text: string
  streaming: boolean
  components: Components
  remarkPlugins: PluggableList
  rehypePlugins: PluggableList
}>) {
  return (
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
  )
})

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
  placements,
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
  placements?: VisualizationPlacement | undefined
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
  const citationSources =
    streaming || allowRawHtml || citationListId === undefined
      ? undefined
      : sources
  const citations = useMemo(
    () =>
      (citationSources ?? []).flatMap((source, index) =>
        (source.mentions ?? []).map((mention) => ({
          ...mention,
          source,
          number: index + 1,
        })),
      ),
    [citationSources],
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
        placements,
      ),
    [
      workspaceRoot,
      documentPath,
      resolvedImageContext,
      apiBase,
      citations,
      citationListId,
      compactImages,
      placements,
    ],
  )
  const sections = useMarkdownSections(text, streaming && !allowRawHtml)
  const remarkPlugins = useMemo<PluggableList>(
    () => [
      ...markdownRemarkPlugins,
      ...(citations.length ? [createMarkdownCitationPlugin(citations)] : []),
    ],
    [citations],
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
      {placements?.missing.map((source) => (
        <InlineVisualization
          key={source.id}
          placements={placements}
          source={source}
        />
      ))}
      {sections.map(({ offset, text, fence }) => (
        <Fragment key={offset}>
          {offset > 0 ? "\n" : null}
          {fence ? (
            <FencedCode {...fence} />
          ) : (
            <MarkdownSection
              text={text}
              streaming={streaming}
              components={components}
              remarkPlugins={remarkPlugins}
              rehypePlugins={rehypePlugins}
            />
          )}
        </Fragment>
      ))}
    </div>
  )
})
