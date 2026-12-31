import {
  ChevronDown,
  ChevronUp,
  Minus,
  Plus,
  UnfoldHorizontal,
} from "lucide-react"
// The lazy preview must load the core before the viewer reads globalThis.pdfjsLib.
import {
  AnnotationEditorType,
  AnnotationMode,
  getDocument,
  GlobalWorkerOptions,
} from "pdfjs-dist"
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url"
import viewerStyles from "pdfjs-dist/web/pdf_viewer.css?inline"
import {
  EventBus,
  PDFViewer,
  SimpleLinkService,
} from "pdfjs-dist/web/pdf_viewer.mjs"
import { type ReactNode, useEffect, useRef, useState } from "react"
import { translate, useTranslation } from "../i18n/use-translation.ts"

GlobalWorkerOptions.workerSrc = workerUrl

// The upstream stylesheet also targets :root and generic app dialogs.
const pdfStyles = `@scope (.file-preview-pdf-scroll) { ${viewerStyles} }`

type Reader = Readonly<{
  viewer: PDFViewer
  page: number
  pages: number
  zoom: number
  fitWidth: boolean
}>

export function PdfPreview({
  base64,
  path,
  children,
}: Readonly<{ base64: string; path: string; children: ReactNode }>) {
  const { t } = useTranslation()
  const scroll = useRef<HTMLDivElement>(null)
  const [reader, setReader] = useState<Reader>()
  const [error, setError] = useState<string>()

  useEffect(() => {
    const container = scroll.current
    if (!container) return
    setReader(undefined)
    setError(undefined)
    const lifetime = new AbortController()
    const { signal } = lifetime
    const eventBus = new EventBus()
    const linkService = new SimpleLinkService({ eventBus })
    linkService.externalLinkEnabled = false
    const options = {
      container,
      eventBus,
      linkService,
      abortSignal: signal,
      removePageBorders: true,
      // Keep printed annotations and form values on the canvas. The viewer
      // hides the interactive overlay and has no scripting or editing manager.
      annotationEditorMode: AnnotationEditorType.DISABLE,
      annotationMode: AnnotationMode.ENABLE,
      enableAutoLinking: false,
      enableSelectionRendering: false,
      // Keep the existing per-canvas budget (32 MB of RGBA pixels).
      maxCanvasPixels: 8_000_000,
      maxCanvasDim: 8_192,
    }
    const viewer = new PDFViewer(options)
    const sync = () =>
      setReader({
        viewer,
        page: viewer.currentPageNumber,
        pages: viewer.pagesCount,
        zoom: Math.round(viewer.currentScale * 100),
        fitWidth: viewer.currentScaleValue === "page-width",
      })
    const updateSize = () => {
      // Hidden workspace tabs have zero width. Refit on reveal, but preserve
      // explicit zoom when the user drags the side pane divider.
      if (signal.aborted || !container.clientWidth) return
      if (
        !viewer.currentScaleValue ||
        viewer.currentScaleValue === "page-width"
      )
        viewer.currentScaleValue = "page-width"
      // A height-only change reveals new pages without changing the scale.
      viewer.update()
    }
    const resize = new ResizeObserver(updateSize)
    eventBus.on(
      "pagesinit",
      () => {
        updateSize()
        resize.observe(container)
      },
      { signal },
    )
    eventBus.on("pagechanging", sync, { signal })
    eventBus.on("scalechanging", sync, { signal })
    eventBus.on(
      "pagerendered",
      ({
        source,
        error,
      }: {
        source: { div: HTMLElement }
        error?: unknown
      }) => {
        if (error)
          source.div.dataset.renderError = translate(
            "Could not render PDF page.",
          )
        else delete source.div.dataset.renderError
      },
      { signal },
    )

    let wheelDelta = 0
    container.addEventListener(
      "wheel",
      (event) => {
        if (!event.ctrlKey && !event.metaKey) return
        event.preventDefault()
        if (!viewer.pagesCount || !event.deltaY) return
        const unit =
          event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 100 : 1
        // Match the image lightbox. Accumulate small trackpad deltas until
        // PDF.js's whole-percentage scale can move by at least one step.
        wheelDelta = Math.max(
          -25,
          Math.min(25, wheelDelta + event.deltaY * unit),
        )
        const scaleFactor = Math.exp(-wheelDelta / 100)
        if (Math.abs(viewer.currentScale * (scaleFactor - 1)) < 0.005) return
        wheelDelta = 0
        const bounds = container.getBoundingClientRect()
        // PDF.js measures the zoom origin relative to the offset parent.
        viewer.updateScale({
          scaleFactor,
          drawingDelay: 400, // PDF.js defaultZoomDelay for continuous gestures.
          origin: [
            event.clientX - bounds.left + container.offsetLeft,
            event.clientY - bounds.top + container.offsetTop,
          ],
        })
      },
      { passive: false, signal },
    )

    let loading: ReturnType<typeof getDocument> | undefined
    void (async () => {
      loading = getDocument({
        data: Uint8Array.fromBase64(base64),
        disableAutoFetch: true,
      })
      const document = await loading.promise
      if (signal.aborted) return
      viewer.setDocument(document)
      await viewer.pagesPromise
    })().catch((cause: unknown) => {
      if (!signal.aborted)
        setError(
          cause instanceof Error
            ? cause.message
            : translate("Could not open PDF."),
        )
    })
    return () => {
      resize.disconnect()
      lifetime.abort()
      // @ts-expect-error PDF.js 6.3 omits the null teardown overload.
      viewer.setDocument(null)
      void viewer.l10n?.destroy()
      void loading?.destroy()
    }
  }, [base64])

  return (
    <div className="file-preview-pdf">
      <style href="pdf-viewer" precedence="pdf">
        {pdfStyles}
      </style>
      <div className="file-preview-pdf-controls" title={path}>
        {reader ? (
          <PdfControls {...reader} />
        ) : (
          <span role="status">{error ? null : t("Loading PDF…")}</span>
        )}
        <div>{children}</div>
      </div>
      {error ? (
        <p role="alert" className="px-4 py-3 text-destructive">
          {error}
        </p>
      ) : null}
      <section
        className="file-preview-pdf-stage"
        aria-label={t("PDF page {0}", reader?.page ?? 1)}
      >
        <div ref={scroll} className="file-preview-pdf-scroll">
          <div className="pdfViewer" />
        </div>
      </section>
    </div>
  )
}

function PdfControls({ viewer, page, pages, zoom, fitWidth }: Reader) {
  const { t } = useTranslation()
  const [draft, setDraft] = useState<string>()
  return (
    <>
      <div>
        <button
          type="button"
          title={t("Previous page")}
          aria-label={t("Previous page")}
          disabled={page === 1}
          onClick={() => viewer.previousPage()}
        >
          <ChevronUp />
        </button>
        <input
          aria-label={t("Page")}
          title={t("Go to page")}
          inputMode="numeric"
          value={draft ?? page}
          style={{ width: `${Math.max(2, String(pages).length) + 2}ch` }}
          onChange={(event) => setDraft(event.target.value)}
          onFocus={(event) => event.target.select()}
          onBlur={() => setDraft(undefined)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              const target = Number(event.currentTarget.value)
              if (Number.isInteger(target) && target >= 1 && target <= pages)
                viewer.currentPageNumber = target
              event.currentTarget.blur()
            } else if (event.key === "Escape") event.currentTarget.blur()
          }}
        />
        <span>/ {pages}</span>
        <button
          type="button"
          title={t("Next page")}
          aria-label={t("Next page")}
          disabled={page === pages}
          onClick={() => viewer.nextPage()}
        >
          <ChevronDown />
        </button>
      </div>
      <div>
        <button
          type="button"
          title={t("Zoom out")}
          aria-label={t("Zoom out")}
          onClick={() => viewer.decreaseScale()}
        >
          <Minus />
        </button>
        <button
          type="button"
          title={t("Actual size")}
          className="file-preview-pdf-zoom"
          onClick={() => {
            viewer.currentScale = 1
          }}
        >
          {zoom}%
        </button>
        <button
          type="button"
          title={t("Zoom in")}
          aria-label={t("Zoom in")}
          onClick={() => viewer.increaseScale()}
        >
          <Plus />
        </button>
        <button
          type="button"
          title={t("Fit to width")}
          aria-label={t("Fit to width")}
          aria-pressed={fitWidth}
          onClick={() => {
            viewer.currentScaleValue = "page-width"
          }}
        >
          <UnfoldHorizontal />
        </button>
      </div>
    </>
  )
}
