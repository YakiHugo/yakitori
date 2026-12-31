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
  GlobalWorkerOptions,
  getDocument,
  PasswordResponses,
} from "pdfjs-dist"
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url"
import viewerStyles from "pdfjs-dist/web/pdf_viewer.css?inline"
import {
  EventBus,
  FindState,
  PDFFindController,
  PDFLinkService,
  PDFViewer,
} from "pdfjs-dist/web/pdf_viewer.mjs"
import { type ReactNode, type Ref, useEffect, useRef, useState } from "react"
import { translate, useTranslation } from "../i18n/use-translation.ts"
import "./pdf-preview.css"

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

type PasswordRequest = Readonly<{
  submit: (password: string | Error) => void
  incorrect: boolean
}>

export function PdfPreview({
  url,
  path,
  children,
  fallbackActions,
}: Readonly<{
  url: string
  path: string
  children: ReactNode
  fallbackActions?: ReactNode
}>) {
  const { t } = useTranslation()
  const scroll = useRef<HTMLDivElement>(null)
  const findInput = useRef<HTMLInputElement>(null)
  const password = useRef<HTMLInputElement>(null)
  const [reader, setReader] = useState<Reader>()
  const [challenge, setChallenge] = useState<PasswordRequest>()
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    const container = scroll.current
    if (!container) return
    setReader(undefined)
    setChallenge(undefined)
    setFailed(false)
    const lifetime = new AbortController()
    const { signal } = lifetime
    const eventBus = new EventBus()
    // Find needs the document's page count and the ability to navigate to a hit.
    const linkService = new PDFLinkService({ eventBus })
    linkService.externalLinkEnabled = false
    const options = {
      container,
      eventBus,
      linkService,
      findController: new PDFFindController({ linkService, eventBus }),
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
    linkService.setViewer(viewer)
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
        url,
        disableAutoFetch: true,
        disableStream: true,
      })
      loading.onPassword = (
        submit: PasswordRequest["submit"],
        reason: number,
      ) => {
        if (!signal.aborted)
          setChallenge({
            submit,
            incorrect: reason === PasswordResponses.INCORRECT_PASSWORD,
          })
      }
      const document = await loading.promise
      if (signal.aborted) return
      linkService.setDocument(document)
      viewer.setDocument(document)
      await viewer.pagesPromise
    })().catch(() => {
      if (signal.aborted) return
      // PDF.js network errors can include the full workspace URL.
      setChallenge(undefined)
      setFailed(true)
    })
    return () => {
      resize.disconnect()
      lifetime.abort()
      // @ts-expect-error PDF.js 6.3 omits the null teardown overload.
      viewer.setDocument(null)
      void viewer.l10n?.destroy()
      void loading?.destroy()
    }
  }, [url])

  return (
    <section
      className="file-preview-pdf"
      aria-label={path}
      onKeyDown={(event) => {
        if (
          !findInput.current ||
          event.nativeEvent.isComposing ||
          !(event.ctrlKey || event.metaKey) ||
          event.altKey ||
          event.shiftKey ||
          event.key !== "f"
        )
          return
        event.preventDefault()
        findInput.current.focus()
        findInput.current.select()
      }}
    >
      <style href="pdf-viewer" precedence="pdf">
        {pdfStyles}
      </style>
      <div className="file-preview-pdf-controls" title={path}>
        {failed || challenge ? null : reader ? (
          <>
            <PdfControls {...reader} />
            <PdfFind eventBus={reader.viewer.eventBus} inputRef={findInput} />
          </>
        ) : (
          <span role="status">{t("Loading PDF…")}</span>
        )}
        <div>{children}</div>
      </div>
      {failed ? (
        <div className="file-preview-pdf-message">
          <p role="alert">{t("Could not open PDF.")}</p>
          {fallbackActions}
        </div>
      ) : challenge ? (
        <form
          className="file-preview-pdf-message"
          onSubmit={(event) => {
            event.preventDefault()
            const input = password.current
            if (!input) return
            challenge.submit(input.value)
            input.value = ""
            setChallenge(undefined)
          }}
        >
          <label>
            {t("PDF password")}
            <input ref={password} type="password" autoComplete="off" required />
          </label>
          {challenge.incorrect ? (
            <p role="alert">{t("Incorrect password. Try again.")}</p>
          ) : null}
          <div>
            <button
              type="button"
              onClick={() => challenge.submit(new Error("Cancelled"))}
            >
              {t("Cancel")}
            </button>
            <button type="submit">{t("Unlock PDF")}</button>
          </div>
        </form>
      ) : null}
      <section
        className="file-preview-pdf-stage"
        hidden={failed || !!challenge}
        aria-label={t("PDF page {0}", reader?.page ?? 1)}
      >
        <div ref={scroll} className="file-preview-pdf-scroll">
          <div className="pdfViewer" />
        </div>
      </section>
    </section>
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

type MatchCount = Readonly<{ current: number; total: number }>

function PdfFind({
  eventBus,
  inputRef,
}: Readonly<{ eventBus: EventBus; inputRef: Ref<HTMLInputElement> }>) {
  const { t } = useTranslation()
  const [query, setQuery] = useState("")
  const [matches, setMatches] = useState<MatchCount>()
  useEffect(() => {
    const lifetime = new AbortController()
    const sync = ({
      state,
      matchesCount,
    }: {
      state?: number
      matchesCount: MatchCount
    }) => {
      setMatches(state === FindState.PENDING ? undefined : matchesCount)
    }
    eventBus.on("updatefindcontrolstate", sync, { signal: lifetime.signal })
    eventBus.on("updatefindmatchescount", sync, { signal: lifetime.signal })
    return () => lifetime.abort()
  }, [eventBus])

  function find(value: string, previous?: boolean) {
    if (!value.trim()) {
      eventBus.dispatch("findbarclose", {})
      return
    }
    eventBus.dispatch("find", {
      query: value.trim(),
      type: previous === undefined ? "" : "again",
      findPrevious: previous ?? false,
      highlightAll: true,
    })
  }

  return (
    <div className="file-preview-pdf-find">
      <input
        ref={inputRef}
        type="search"
        value={query}
        aria-label={t("Find in PDF")}
        placeholder={t("Find in PDF")}
        onChange={(event) => {
          setQuery(event.target.value)
          find(event.target.value)
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return
          if (event.key === "Enter") {
            event.preventDefault()
            find(query, event.shiftKey)
          } else if (event.key === "Escape" && query) {
            event.preventDefault()
            event.stopPropagation()
            setQuery("")
            find("")
          }
        }}
      />
      {query.trim() ? (
        <>
          <span role="status">
            {!matches
              ? t("Searching…")
              : !matches.total
                ? t("No results")
                : matches.total === 1
                  ? t("{0} match", 1)
                  : t("{0} of {1} matches", matches.current, matches.total)}
          </span>
          <button
            type="button"
            aria-label={t("Previous match")}
            title={t("Previous match (Shift+Enter)")}
            disabled={!matches?.total}
            onClick={() => find(query, true)}
          >
            <ChevronUp />
          </button>
          <button
            type="button"
            aria-label={t("Next match")}
            title={t("Next match (Enter)")}
            disabled={!matches?.total}
            onClick={() => find(query, false)}
          >
            <ChevronDown />
          </button>
        </>
      ) : null}
    </div>
  )
}
