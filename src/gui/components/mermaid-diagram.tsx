import DOMPurify from "dompurify"
import { Maximize2 } from "lucide-react"
import { useEffect, useId, useRef, useState } from "react"
import { createPortal } from "react-dom"
import { useTranslation } from "../i18n/use-translation.ts"
import { ImageLightbox } from "./image-lightbox.tsx"
import { CopyIconButton } from "./response-actions.tsx"

// Pace live diagram updates during streaming: a short debounce coalesces token
// bursts, and a minimum interval avoids relayout flicker on fast streams.
const STREAM_RENDER_DEBOUNCE_MS = 300
const STREAM_RENDER_INTERVAL_MS = 500
const MAX_DIAGRAM_EDGES = 500

// Pele styles inline SVGs through CSS custom properties, which a standalone
// data URL cannot inherit in the lightbox. Resolve them onto the clone on demand.
const PELE_STYLE_VARIABLES = [
  "--pele-bg",
  "--pele-fg",
  "--pele-muted",
  "--pele-line",
  "--pele-surface",
  "--pele-surface-alt",
  "--pele-border",
  "--pele-accent",
  "--pele-critical",
  "--pele-fg-on-dark",
  "--pele-fg-on-light",
  "--pele-font",
  "--pele-font-mono",
  "--pele-radius",
  ...Array.from({ length: 8 }, (_, index) => `--pele-series-${index + 1}`),
]

let purifier: ReturnType<typeof DOMPurify> | undefined

function sanitizeDiagramSvg(svg: string): string {
  purifier ??= DOMPurify(window)
  return purifier.sanitize(svg, {
    USE_PROFILES: { svg: true, svgFilters: true },
    FORBID_TAGS: ["a", "image", "foreignObject", "style"],
    FORBID_ATTR: ["href", "xlink:href", "src", "srcset"],
  })
}

function hasVisibleDiagramContent(svg: string, requirePrimitives: boolean) {
  const parsed = new DOMParser().parseFromString(svg, "image/svg+xml")
  const root = parsed.documentElement
  if (root.localName !== "svg" || parsed.querySelector("parsererror"))
    return false
  if (!requirePrimitives) return true
  return (
    root.querySelector("path,rect,ellipse,polygon,polyline,line,text") !== null
  )
}

function mermaidCodeToRender(
  source: string,
  streaming: boolean,
  incompleteLastLine: boolean,
): string {
  // mdast-util-to-hast appends a trailing newline to non-empty code blocks.
  const body = source.endsWith("\n") ? source.slice(0, -1) : source
  if (!streaming || !incompleteLastLine) return body
  const lastLineBreak = body.lastIndexOf("\n")
  return lastLineBreak < 0 ? "" : body.slice(0, lastLineBreak)
}

function diagramTypography(): Readonly<{
  fontFamily: string
  fontSize: number
}> {
  const style = getComputedStyle(document.body)
  const parsedSize = Number.parseFloat(style.fontSize)
  return {
    fontFamily: style.fontFamily || "sans-serif",
    fontSize: Number.isFinite(parsedSize) && parsedSize > 0 ? parsedSize : 14,
  }
}

function diagramImageUrl(svg: SVGSVGElement): string {
  const clone = svg.cloneNode(true) as SVGSVGElement
  const computed = getComputedStyle(svg)
  for (const name of PELE_STYLE_VARIABLES) {
    const value = computed.getPropertyValue(name).trim()
    if (value) clone.style.setProperty(name, value)
  }
  const background = getComputedStyle(document.body).backgroundColor
  if (background) clone.style.backgroundColor = background
  clone.style.maxWidth = "none"
  const viewBox = clone
    .getAttribute("viewBox")
    ?.trim()
    .split(/[\s,]+/)
    .map(Number)
  if (
    viewBox?.length === 4 &&
    viewBox.every(Number.isFinite) &&
    (viewBox[2] ?? 0) > 0 &&
    (viewBox[3] ?? 0) > 0
  ) {
    clone.setAttribute("width", String(viewBox[2]))
    clone.setAttribute("height", String(viewBox[3]))
  }
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(new XMLSerializer().serializeToString(clone))}`
}

type DiagramState = Readonly<{
  svg?: string
  renderedCode?: string
  error?: string
  errorSource?: string
}>

export function MermaidDiagram({
  source,
  streaming,
  incompleteLastLine = false,
}: Readonly<{
  source: string
  streaming: boolean
  incompleteLastLine?: boolean
}>) {
  const { t } = useTranslation()
  const reactId = useId()
  const idPrefix = `yakitori-mermaid-${reactId.replace(/[^a-zA-Z0-9_-]/g, "")}`
  const [showSource, setShowSource] = useState(false)
  const [expandedImage, setExpandedImage] = useState<string>()
  const [attempt, setAttempt] = useState(0)
  const [state, setState] = useState<DiagramState>({})
  const svgContainerRef = useRef<HTMLDivElement>(null)
  const lastRenderedCodeRef = useRef("")
  const lastRenderStartedAtRef = useRef(-Infinity)

  const codeToRender = mermaidCodeToRender(
    source,
    streaming,
    incompleteLastLine,
  )

  useEffect(() => {
    if (
      lastRenderedCodeRef.current !== "" &&
      !source.startsWith(lastRenderedCodeRef.current)
    )
      lastRenderedCodeRef.current = ""

    if (codeToRender.trim().length === 0) {
      if (!streaming) {
        lastRenderedCodeRef.current = ""
        setState({})
      }
      return
    }

    if (codeToRender === lastRenderedCodeRef.current) return

    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined

    const runRender = async () => {
      lastRenderStartedAtRef.current = performance.now()
      try {
        const pele = await import("pele/lazy")
        if (cancelled) return
        const typography = diagramTypography()
        const { svg } = await pele.renderAsync(codeToRender, {
          ...typography,
          idPrefix: `${idPrefix}-${attempt}`,
          links: false,
          images: false,
          autoDirection: false,
          maxEdges: MAX_DIAGRAM_EDGES,
        })
        if (cancelled) return
        const sanitized = sanitizeDiagramSvg(svg)
        if (!hasVisibleDiagramContent(sanitized, streaming)) {
          if (!streaming) {
            lastRenderedCodeRef.current = ""
            setState({
              error: "The rendered diagram could not be displayed.",
              errorSource: source,
            })
          }
          return
        }
        lastRenderedCodeRef.current = codeToRender
        setState({ svg: sanitized, renderedCode: codeToRender })
      } catch (error: unknown) {
        if (cancelled) return
        if (streaming) {
          // Unfinished statements are expected while streaming. Keep any last
          // good diagram visible without recording the failed key so settlement
          // re-attempts the final source.
          return
        }
        lastRenderedCodeRef.current = ""
        setState({
          error: error instanceof Error ? error.message : String(error),
          errorSource: source,
        })
      }
    }

    if (streaming) {
      const elapsed = performance.now() - lastRenderStartedAtRef.current
      const delay = Math.max(
        STREAM_RENDER_DEBOUNCE_MS,
        STREAM_RENDER_INTERVAL_MS - elapsed,
      )
      timer = setTimeout(() => {
        void runRender()
      }, delay)
    } else {
      void runRender()
    }

    return () => {
      cancelled = true
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [attempt, codeToRender, idPrefix, source, streaming])

  const matchesCurrentSource =
    state.renderedCode !== undefined && source.startsWith(state.renderedCode)
  const visibleSvg = matchesCurrentSource ? state.svg : undefined
  const currentError =
    !streaming && state.errorSource === source ? state.error : undefined
  const showDiagram = visibleSvg !== undefined && !showSource
  const canRender = !streaming && source.trim().length > 0

  return (
    <div className="my-3 min-w-0 rounded-lg border border-border">
      <div
        data-find-ignore
        className="flex items-center gap-2 border-b border-border px-3 py-1 text-xs text-muted-foreground"
      >
        <span className="mr-auto">Mermaid</span>
        {visibleSvg !== undefined ? (
          <>
            <button
              type="button"
              className="rounded px-2 py-1 hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
              aria-label={
                showSource
                  ? t("Show Mermaid diagram")
                  : t("Show Mermaid source")
              }
              onClick={() => setShowSource((show) => !show)}
            >
              {showSource ? t("Diagram") : t("Source")}
            </button>
            {showDiagram ? (
              <button
                type="button"
                aria-haspopup="dialog"
                aria-label={t("Expand Mermaid diagram")}
                title={t("Expand Mermaid diagram")}
                className="grid size-7 place-items-center rounded hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => {
                  const svg = svgContainerRef.current?.querySelector("svg")
                  if (svg) setExpandedImage(diagramImageUrl(svg))
                }}
              >
                <Maximize2 aria-hidden="true" className="size-3.5" />
              </button>
            ) : null}
          </>
        ) : null}
        <CopyIconButton text={source} label="Mermaid source" />
      </div>
      {canRender && visibleSvg === undefined ? (
        <div
          data-find-ignore
          className="flex items-center gap-2 px-3 pt-2 text-xs text-muted-foreground"
        >
          <span
            role="status"
            className="min-w-0 whitespace-pre-wrap break-words"
          >
            {currentError === undefined
              ? t("Rendering Mermaid diagram…")
              : t("Could not render Mermaid diagram. {0}", currentError)}
          </span>
          {currentError === undefined ? null : (
            <button
              type="button"
              className="shrink-0 rounded px-2 py-1 hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => {
                setState((previous) =>
                  previous.error === undefined
                    ? previous
                    : {
                        ...(previous.svg === undefined
                          ? {}
                          : { svg: previous.svg }),
                        ...(previous.renderedCode === undefined
                          ? {}
                          : { renderedCode: previous.renderedCode }),
                      },
                )
                setAttempt((value) => value + 1)
              }}
            >
              {t("Retry diagram")}
            </button>
          )}
        </div>
      ) : null}
      {showDiagram ? (
        <div
          ref={svgContainerRef}
          data-find-ignore
          className="mermaid-diagram overflow-x-auto p-3"
          // biome-ignore lint/security/noDangerouslySetInnerHtml: pele SVG output is sanitized through DOMPurify with strict SVG-only tags and no links or images.
          dangerouslySetInnerHTML={{ __html: visibleSvg }}
        />
      ) : (
        <pre className="m-0 overflow-x-auto rounded-none border-0 p-3">
          <code>{source}</code>
        </pre>
      )}
      {visibleSvg !== undefined && expandedImage !== undefined
        ? createPortal(
            <div data-find-ignore>
              <ImageLightbox
                src={expandedImage}
                name={t("Mermaid diagram")}
                onClose={() => setExpandedImage(undefined)}
              />
            </div>,
            document.body,
          )
        : null}
    </div>
  )
}
