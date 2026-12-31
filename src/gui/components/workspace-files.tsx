import {
  Eye,
  File,
  FileAudio,
  FileCode2,
  FileSpreadsheet,
  FileText,
  FileVideo,
  Image,
  Pencil,
  Presentation,
  SquareArrowOutUpRight,
  WrapText,
} from "lucide-react"
import { lazy, Suspense, useEffect, useRef, useState } from "react"
import type {
  WorkspaceReadHtmlResponse,
  WorkspaceReadOfficeResponse,
  WorkspaceReadResponse,
} from "../../protocol/workspace.ts"
import {
  workspaceImageMime,
  workspaceMediaMime,
} from "../../shared/workspace-media.ts"
import { contextSourceAttributes } from "../conversation-context.ts"
import { translate, useTranslation } from "../i18n/use-translation.ts"
import {
  type ResolvedAssetUrl,
  resolveAssetAccess,
} from "../lib/asset-access.ts"
import { openFileExternally } from "../lib/open-resource.ts"
import { getAppRpcClient } from "../lib/rpc-client.ts"
import { languageForPath } from "../lib/syntax-highlighter.ts"
import { useSessionStore } from "../store/renderer-stores.ts"
import type { FileLineTarget } from "../store/workspace-store.ts"
import { DiffView } from "./cells/diff-view.tsx"
import { DataPreview } from "./data-preview.tsx"
import { HtmlPreview } from "./html-preview.tsx"
import { ImageLightbox } from "./image-lightbox.tsx"
import { MarkdownView } from "./markdown.tsx"
import { MermaidDiagram } from "./mermaid-diagram.tsx"
import { CopyIconButton } from "./response-actions.tsx"
import { SourceCode } from "./source-code.tsx"
import { WorkspaceMediaPlayer } from "./workspace-media-player.tsx"
import { developerPlugins, useDeveloperPlugins } from "./workspace-views.ts"
import "./workspace-files.css"

const PdfPreview = lazy(() =>
  import("./pdf-preview.tsx").then((module) => ({
    default: module.PdfPreview,
  })),
)
const OfficePreview = lazy(() =>
  import("./office-preview.tsx").then((module) => ({
    default: module.OfficePreview,
  })),
)
const NotebookPreview = lazy(() =>
  import("./notebook-preview.tsx").then((module) => ({
    default: module.NotebookPreview,
  })),
)
const officeExtensions = new Set(["docx", "xlsx", "pptx"])

const iconButton =
  "inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-foreground/5 hover:text-foreground disabled:opacity-40"

const DEFAULT_PREVIEW_LINES = 500
const MAX_PREVIEW_LINES = 1_000
const LINE_TARGET_CONTEXT = 50

function readWindowForLineTarget(
  target: FileLineTarget | undefined,
): { offset?: number; limit?: number } {
  if (target === undefined) return {}
  const endLine = target.endLine ?? target.startLine
  if (
    target.startLine <= DEFAULT_PREVIEW_LINES &&
    endLine <= DEFAULT_PREVIEW_LINES
  )
    return {}
  const offset =
    target.startLine > DEFAULT_PREVIEW_LINES
      ? Math.max(1, target.startLine - LINE_TARGET_CONTEXT)
      : 1
  const needed = endLine - offset + 1 + LINE_TARGET_CONTEXT
  const limit = Math.min(
    MAX_PREVIEW_LINES,
    Math.max(DEFAULT_PREVIEW_LINES, needed),
  )
  return {
    ...(offset > 1 ? { offset } : {}),
    ...(limit !== DEFAULT_PREVIEW_LINES ? { limit } : {}),
  }
}

function previewCoversTarget(
  preview: WorkspaceReadResponse,
  target: FileLineTarget,
): boolean {
  if (preview.binary) return true
  const lineCount =
    preview.content === "" ? 0 : preview.content.split("\n").length
  const loadedStart = preview.offset
  const loadedEnd = preview.offset + lineCount - 1
  if (target.startLine < loadedStart) return false
  if (target.startLine > loadedEnd) return preview.nextOffset === undefined
  const targetEnd = Math.min(
    target.endLine ?? target.startLine,
    target.startLine + MAX_PREVIEW_LINES - 1,
  )
  return targetEnd <= loadedEnd || preview.nextOffset === undefined
}

export function WorkspaceFilePreview(
  props: Readonly<{
    cwd: string
    apiBase: string
    path: string
    active?: boolean
    lineTarget?: FileLineTarget
    skill?: boolean
    skillSessionId?: string
    skillProjectId?: string
    onDirtyChange?: (dirty: boolean) => void
  }>,
) {
  const [editing, setEditing] = useState(false)
  const plugins = useDeveloperPlugins()
  const activeTurnId = useSessionStore((state) => state.execution.activeTurnId)
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    const refresh = () => setRevision((value) => value + 1)
    window.addEventListener("focus", refresh)
    window.addEventListener("yakitori:workspace-file-saved", refresh)
    return () => {
      window.removeEventListener("focus", refresh)
      window.removeEventListener("yakitori:workspace-file-saved", refresh)
    }
  }, [])
  if (editing && !props.skill)
    return (
      <Suspense fallback={null}>
        <developerPlugins.files.Editor
          {...props}
          enabled={Boolean(plugins)}
          onClose={() => {
            setEditing(false)
            setRevision((value) => value + 1)
          }}
        />
      </Suspense>
    )
  // Keep stateful viewers mounted across focus and turn changes.
  const fullDocument =
    !props.skill &&
    (languageForPath(props.path) === "html" || /\.ipynb$/i.test(props.path))
  const pdf = !props.skill && /\.pdf$/i.test(props.path)
  const playback = !props.skill && workspaceMediaMime(props.path)
  const refreshKey = `${activeTurnId ?? ""}:${revision}`
  return (
    <FilePreview
      key={`${props.apiBase}:${props.cwd}:${props.path}:${fullDocument || pdf || playback ? "" : refreshKey}`}
      {...props}
      playback={
        playback
          ? { video: playback.startsWith("video/"), revision: refreshKey }
          : undefined
      }
      documentRevision={fullDocument ? refreshKey : undefined}
      pdfRevision={pdf ? refreshKey : undefined}
      onEdit={plugins ? () => setEditing(true) : undefined}
    />
  )
}

function FilePreview({
  cwd,
  apiBase,
  path,
  active = true,
  documentRevision,
  pdfRevision,
  playback,
  lineTarget,
  onEdit,
  skill,
  skillSessionId,
  skillProjectId,
}: Readonly<{
  cwd: string
  apiBase: string
  path: string
  active?: boolean
  documentRevision: string | undefined
  pdfRevision: string | undefined
  playback: Readonly<{ video: boolean; revision: string }> | undefined
  lineTarget?: FileLineTarget
  skill?: boolean
  skillSessionId?: string
  skillProjectId?: string
  onEdit: (() => void) | undefined
}>) {
  const { t } = useTranslation()
  const [page, setPage] = useState<WorkspaceReadResponse>()
  const [fullDocument, setFullDocument] = useState<
    WorkspaceReadHtmlResponse | { error: string }
  >()
  const [asset, setAsset] = useState<ResolvedAssetUrl>()
  const [office, setOffice] = useState<WorkspaceReadOfficeResponse>()
  const [fileLoading, setLoading] = useState(playback === undefined)
  const [error, setError] = useState<string>()
  const [actionError, setActionError] = useState<string>()
  const [wrap, setWrap] = useState(skill === true)
  const [mode, setMode] = useState<"source" | "preview">(
    skill || lineTarget !== undefined ? "source" : "preview",
  )
  const [lightbox, setLightbox] = useState(false)
  const [measuredSize, setMeasuredSize] = useState<
    Readonly<{ width: number; height: number }>
  >()
  const request = useRef(0)
  const viewportRef = useRef<HTMLDivElement>(null)
  const initialLineTarget = useRef(lineTarget)
  const handledTargetId = useRef(lineTarget?.requestId)
  const scrolledRequestId = useRef<string>(undefined)
  const sessionId = useSessionStore((state) => state.selection.sessionId)
  const extension = path.split(/[\\/]/).at(-1)?.split(".").at(-1)?.toLowerCase()
  const isSvg = extension === "svg"
  const isImage = workspaceImageMime(path) !== undefined
  const isPdf = pdfRevision !== undefined
  const isPlayable = playback !== undefined
  const isOffice = extension !== undefined && officeExtensions.has(extension)
  const language = languageForPath(path)
  const markdown = language === "markdown"
  const hasFullDocument = documentRevision !== undefined
  const notebook = hasFullDocument && extension === "ipynb"
  const html = hasFullDocument && !notebook
  const data =
    extension === "ndjson"
      ? "jsonl"
      : extension === "csv" ||
          extension === "tsv" ||
          extension === "jsonl" ||
          extension === "json"
        ? extension
        : undefined
  const mermaid = extension === "mmd" || extension === "mermaid"
  const diff = extension === "diff" || extension === "patch"
  const hasRenderedView =
    markdown ||
    hasFullDocument ||
    data !== undefined ||
    diff ||
    isSvg ||
    mermaid
  const documentOnly =
    hasRenderedView &&
    !data &&
    !mermaid &&
    !notebook &&
    !onEdit &&
    !skill &&
    !lineTarget
  const rendered = documentOnly || (hasRenderedView && mode === "preview")
  const documentView = hasFullDocument && rendered
  const liveRevision = documentView && active ? documentRevision : undefined
  const preview = documentView ? undefined : page
  const loading = documentView ? fullDocument === undefined : fileLoading
  const document =
    fullDocument && "content" in fullDocument ? fullDocument : undefined
  const content = documentView ? document?.content : preview?.content
  const previewError =
    documentView && fullDocument && "error" in fullDocument
      ? fullDocument.error
      : undefined

  useEffect(() => {
    const id = ++request.current
    const initialTarget = initialLineTarget.current
    if (isPlayable) return
    if (hasFullDocument && !initialTarget) {
      setLoading(false)
      return
    }
    if (skill && !skillSessionId && !skillProjectId) {
      setError(
        translate("Select a project or conversation to view this skill."),
      )
      setLoading(false)
      return
    }
    if (
      !skill &&
      (isPdf || (isImage && !(isSvg && initialTarget !== undefined)))
    ) {
      void resolveAssetAccess(
        apiBase,
        {
          kind: pdfRevision === undefined ? "workspace-image" : "workspace-pdf",
          cwd,
          path,
        },
        { forceRefresh: true },
      ).then(
        (asset) => {
          if (request.current === id) {
            // Revalidation issues a fresh URL even when the file is unchanged.
            // Keep PDF.js's page, zoom and search state for the same revision.
            setAsset((previous) =>
              previous?.revision === asset.revision &&
              previous.expiresAt > Date.now()
                ? previous
                : asset,
            )
            setError(undefined)
            setLoading(false)
          }
        },
        () => {
          if (request.current === id) {
            setAsset(undefined)
            setError(
              isPdf
                ? translate("Could not open PDF.")
                : translate("Could not display this image."),
            )
            setLoading(false)
          }
        },
      )
      return () => {
        request.current += 1
      }
    }
    const readWindow =
      !skill && !isOffice ? readWindowForLineTarget(initialTarget) : {}
    const load = async () => {
      try {
        const result = await getAppRpcClient(apiBase).request(
          skill
            ? "session/skill/read"
            : isOffice
              ? "workspace/readOffice"
              : "workspace/read",
          skill
            ? {
                path,
                ...(skillSessionId
                  ? { sessionId: skillSessionId }
                  : skillProjectId
                    ? { projectId: skillProjectId }
                    : {}),
              }
            : { cwd, path, ...readWindow },
        )
        if (request.current !== id) return
        if (isOffice) {
          setOffice(result as WorkspaceReadOfficeResponse)
        } else {
          let textResult = result as WorkspaceReadResponse
          // If a target line points past EOF, fall back to the start of the
          // file instead of displaying an empty preview.
          if (
            !skill &&
            readWindow.offset !== undefined &&
            readWindow.offset > 1 &&
            !textResult.binary &&
            textResult.content === ""
          ) {
            textResult = await getAppRpcClient(apiBase).request(
              "workspace/read",
              { cwd, path },
            )
            if (request.current !== id) return
          }
          setPage(textResult)
        }
        setLoading(false)
      } catch (cause) {
        if (request.current === id) {
          setError(
            cause instanceof Error
              ? cause.message
              : translate("Could not read file."),
          )
          setLoading(false)
        }
      }
    }
    void load()
    return () => {
      request.current += 1
    }
  }, [
    apiBase,
    cwd,
    path,
    isImage,
    isSvg,
    isPdf,
    isPlayable,
    pdfRevision,
    isOffice,
    hasFullDocument,
    skill,
    skillSessionId,
    skillProjectId,
  ])

  // A source window can end inside a style block or truncate an inline notebook image.
  useEffect(() => {
    if (liveRevision === undefined) {
      setFullDocument(undefined)
      return
    }
    let current = true
    void getAppRpcClient(apiBase)
      .request(notebook ? "workspace/readNotebook" : "workspace/readHtml", {
        cwd,
        path,
      })
      .then(
        (result) => {
          if (current) setFullDocument(result)
        },
        (cause: unknown) => {
          if (current)
            setFullDocument({
              error:
                cause instanceof Error
                  ? cause.message
                  : translate("Could not read file."),
            })
        },
      )
    return () => {
      current = false
    }
  }, [apiBase, cwd, path, liveRevision, notebook])

  useEffect(() => {
    if (handledTargetId.current === lineTarget?.requestId) return
    handledTargetId.current = lineTarget?.requestId
    if (lineTarget === undefined) {
      if (hasFullDocument) setMode("preview")
      return
    }
    if (!skill && (isPlayable || isPdf || isOffice || (isImage && !isSvg)))
      return
    setMode("source")
    if (skill) return
    if (page !== undefined && previewCoversTarget(page, lineTarget)) return
    const id = ++request.current
    setLoading(true)
    setError(undefined)
    const readWindow = readWindowForLineTarget(lineTarget)
    void (async () => {
      try {
        let result = await getAppRpcClient(apiBase).request("workspace/read", {
          cwd,
          path,
          ...readWindow,
        })
        if (request.current !== id) return
        if (
          readWindow.offset !== undefined &&
          readWindow.offset > 1 &&
          !result.binary &&
          result.content === ""
        ) {
          result = await getAppRpcClient(apiBase).request("workspace/read", {
            cwd,
            path,
          })
          if (request.current !== id) return
        }
        setPage(result)
      } catch (cause) {
        if (request.current === id)
          setError(
            cause instanceof Error
              ? cause.message
              : translate("Could not read file."),
          )
      } finally {
        if (request.current === id) setLoading(false)
      }
    })()
  }, [
    apiBase,
    cwd,
    path,
    lineTarget,
    page,
    hasFullDocument,
    skill,
    isImage,
    isSvg,
    isPdf,
    isPlayable,
    isOffice,
  ])

  const loadEarlier = async () => {
    if (!preview || preview.offset <= 1 || loading || skill) return
    const id = ++request.current
    setLoading(true)
    setError(undefined)
    const nextOffset = Math.max(1, preview.offset - DEFAULT_PREVIEW_LINES)
    const limit = preview.offset - nextOffset
    try {
      const result = await getAppRpcClient(apiBase).request("workspace/read", {
        cwd,
        path,
        offset: nextOffset,
        limit,
      })
      if (request.current !== id) return
      setPage({
        ...preview,
        offset: result.offset,
        content:
          result.content === ""
            ? preview.content
            : `${result.content}\n${preview.content}`,
        truncated: preview.truncated || result.offset > 1,
      })
    } catch (cause) {
      if (request.current === id)
        setError(
          cause instanceof Error
            ? cause.message
            : t("Could not load more lines."),
        )
    } finally {
      if (request.current === id) setLoading(false)
    }
  }

  const loadMore = async () => {
    if (preview?.nextOffset === undefined || loading) return
    const id = ++request.current
    setLoading(true)
    setError(undefined)
    try {
      const result = skill
        ? await getAppRpcClient(apiBase).request("session/skill/read", {
            path,
            ...(skillSessionId
              ? { sessionId: skillSessionId }
              : skillProjectId
                ? { projectId: skillProjectId }
                : {}),
            offset: preview.nextOffset,
          })
        : await getAppRpcClient(apiBase).request("workspace/read", {
            cwd,
            path,
            offset: preview.nextOffset,
          })
      if (request.current !== id) return
      setPage({
        ...result,
        offset: preview.offset,
        content: `${preview.content}\n${result.content}`,
        truncated:
          result.truncated || preview.content.includes("…[line truncated]…"),
      })
    } catch (cause) {
      if (request.current === id)
        setError(
          cause instanceof Error
            ? cause.message
            : t("Could not load more lines."),
        )
    } finally {
      if (request.current === id) setLoading(false)
    }
  }

  const showSource = async () => {
    setMode("source")
    if ((!isSvg && !hasFullDocument) || page || fileLoading) return
    const id = ++request.current
    setLoading(true)
    setError(undefined)
    try {
      const result = await getAppRpcClient(apiBase).request("workspace/read", {
        cwd,
        path,
      })
      if (request.current === id) setPage(result)
    } catch (cause) {
      if (request.current === id)
        setError(
          cause instanceof Error ? cause.message : t("Could not read file."),
        )
    } finally {
      if (request.current === id) setLoading(false)
    }
  }

  const showPreview = async () => {
    setMode("preview")
    if (hasFullDocument) setError(undefined)
    // A line link may have loaded a window in the middle of a quoted record.
    // Table headers and record numbers must always start at the start of the file.
    const fromStart = (data || mermaid) && page && page.offset > 1
    if (loading || (!fromStart && (!isSvg || asset))) return
    const id = ++request.current
    setLoading(true)
    setError(undefined)
    try {
      if (fromStart) {
        const firstPage = await getAppRpcClient(apiBase).request(
          "workspace/read",
          { cwd, path },
        )
        if (request.current === id) setPage(firstPage)
        return
      }
      const asset = await resolveAssetAccess(
        apiBase,
        { kind: "workspace-image", cwd, path },
        { forceRefresh: true },
      )
      if (request.current === id) setAsset(asset)
    } catch (cause) {
      if (request.current === id)
        setError(
          cause instanceof Error ? cause.message : t("Could not read file."),
        )
    } finally {
      if (request.current === id) setLoading(false)
    }
  }

  const open = async () => {
    setActionError(undefined)
    try {
      await openFileExternally(
        {
          path,
          ...(html || isPlayable || lineTarget === undefined
            ? {}
            : { line: lineTarget.startLine }),
        },
        cwd,
      )
    } catch (cause) {
      setActionError(
        cause instanceof Error ? cause.message : t("Could not open file."),
      )
    }
  }
  const previewFile = !skill && window.yakitoriDesktop?.previewFile
  const quickLook = async () => {
    if (!previewFile) return
    setActionError(undefined)
    try {
      await previewFile({ workspaceRoot: cwd, path })
    } catch {
      setActionError(t("Could not open Quick Look."))
    }
  }
  const lines =
    preview?.content === "" ? [] : (preview?.content.split("\n") ?? [])
  const absolutePath = path.startsWith("/")
    ? path
    : `${cwd.replace(/\/$/, "")}/${path.replace(/^\.\//, "")}`
  const openLabel = t("Open externally")
  const imageStage = !skill && isImage && (!isSvg || rendered) && !error
  const pdfStage = isPdf && asset !== undefined
  const binary = preview?.binary && (!isSvg || !rendered)
  const failure = previewError || error
  const unavailable = binary || (failure && !office && !content && !pdfStage)
  const quickLookButton = previewFile ? (
    <button
      type="button"
      className={iconButton}
      title={t("Quick Look")}
      aria-label={t("Quick Look")}
      onClick={() => void quickLook()}
    >
      <Eye size={15} />
    </button>
  ) : null
  const fallbackActions =
    window.yakitoriDesktop && !skill ? (
      <>
        {previewFile ? (
          <button
            type="button"
            className="workspace-empty-action file-preview-quick-look"
            onClick={() => void quickLook()}
          >
            <Eye size={14} aria-hidden="true" />
            {t("Quick Look")}
          </button>
        ) : null}
        <button
          type="button"
          className="workspace-empty-action"
          onClick={() => void open()}
        >
          <SquareArrowOutUpRight size={13} aria-hidden="true" />
          {t("Open externally")}
        </button>
      </>
    ) : null
  const mediaActions = (
    <>
      <CopyIconButton text={absolutePath} label="path" />
      {quickLookButton}
      {window.yakitoriDesktop !== undefined ? (
        <button
          type="button"
          title={openLabel}
          aria-label={openLabel}
          onClick={() => void open()}
        >
          <SquareArrowOutUpRight size={14} />
        </button>
      ) : null}
    </>
  )
  const imageDimensions =
    measuredSize ??
    (asset?.width && asset?.height
      ? { width: asset.width, height: asset.height }
      : undefined)
  const source = contextSourceAttributes({
    kind: "file",
    label: path,
    path: absolutePath,
    ...(sessionId ? { sessionId } : {}),
  })

  useEffect(() => {
    if (
      lineTarget === undefined ||
      rendered ||
      preview === undefined ||
      preview.binary ||
      scrolledRequestId.current === lineTarget.requestId
    )
      return
    const viewport = viewportRef.current
    if (viewport === null) return
    const row = viewport.querySelector<HTMLElement>(
      `tr.source-code-line[data-line="${lineTarget.startLine}"]`,
    )
    if (row === null) return
    scrolledRequestId.current = lineTarget.requestId
    if (viewport.clientHeight > 0) {
      const containerRect = viewport.getBoundingClientRect()
      const rowRect = row.getBoundingClientRect()
      const topMargin = Math.min(96, viewport.clientHeight * 0.2)
      viewport.scrollTop = Math.max(
        0,
        viewport.scrollTop + (rowRect.top - containerRect.top) - topMargin,
      )
    } else {
      row.scrollIntoView?.({ block: "center" })
    }
  }, [lineTarget, preview, rendered])

  return (
    <div
      className="workspace-file-preview flex min-h-0 flex-1 flex-col"
      data-image-stage={imageStage || undefined}
    >
      {imageStage || pdfStage || (isPdf && loading) ? null : (
        <div className="file-preview-heading">
          <div className="file-preview-emblem" aria-hidden="true">
            {playback?.video ? (
              <FileVideo size={18} />
            ) : playback ? (
              <FileAudio size={18} />
            ) : isImage ? (
              <Image size={18} />
            ) : office?.kind === "xlsx" || data ? (
              <FileSpreadsheet size={18} />
            ) : office?.kind === "pptx" ? (
              <Presentation size={18} />
            ) : markdown || isOffice || isPdf ? (
              <FileText size={18} />
            ) : binary ? (
              <File size={18} />
            ) : (
              <FileCode2 size={18} />
            )}
          </div>
          <div className="file-preview-identity">
            <strong title={absolutePath}>{path.split("/").at(-1)}</strong>
            {!documentOnly && <span title={absolutePath}>{absolutePath}</span>}
          </div>
          {documentOnly ? (
            content !== undefined &&
            !preview?.binary && (
              <CopyIconButton text={content} label="file content" />
            )
          ) : (
            <CopyIconButton text={absolutePath} label="path" />
          )}
          {content !== undefined && !preview?.binary && !skill && onEdit ? (
            <button
              type="button"
              className={iconButton}
              title={t("Edit file")}
              aria-label={t("Edit file")}
              onClick={onEdit}
            >
              <Pencil size={14} />
            </button>
          ) : null}
          {!unavailable && quickLookButton}
          {!unavailable && window.yakitoriDesktop !== undefined ? (
            <button
              type="button"
              className={html ? "file-preview-open-external" : iconButton}
              title={openLabel}
              aria-label={openLabel}
              onClick={() => void open()}
            >
              <SquareArrowOutUpRight size={13} />
              {html ? openLabel : null}
            </button>
          ) : null}
        </div>
      )}
      {!documentOnly &&
      (hasFullDocument ||
        (preview && !preview.binary && lines.length > 0) ||
        (isSvg && (asset || failure))) ? (
        <div className="file-preview-toolbar">
          {hasRenderedView ? (
            <fieldset
              className="file-preview-modes"
              aria-label={t("File view")}
            >
              <button
                type="button"
                aria-pressed={rendered}
                disabled={loading}
                onClick={() => void showPreview()}
              >
                {t("Preview")}
              </button>
              <button
                type="button"
                aria-pressed={!rendered}
                onClick={() => void showSource()}
              >
                {t("Source")}
              </button>
            </fieldset>
          ) : (
            <span className="file-preview-language">
              {language ?? t("Plain text")}
            </span>
          )}
          <div className="file-preview-actions">
            {!rendered ? (
              <button
                type="button"
                className={iconButton}
                aria-label={t("Wrap lines")}
                aria-pressed={wrap}
                title={t("Wrap lines")}
                onClick={() => setWrap((value) => !value)}
              >
                <WrapText size={15} />
              </button>
            ) : null}
            {content !== undefined ? (
              <CopyIconButton text={content} label="file content" />
            ) : null}
          </div>
        </div>
      ) : null}
      {actionError ? (
        <p role="alert" className="px-4 py-2 text-xs text-destructive">
          {actionError}
        </p>
      ) : null}
      <div
        ref={viewportRef}
        className="file-preview-viewport min-h-0 flex-1 overflow-auto"
        {...(pdfStage ? source : {})}
      >
        {failure && !unavailable ? (
          <p role="alert" className="px-4 py-3 text-destructive">
            {failure}
          </p>
        ) : null}
        {unavailable ? (
          <div className="file-preview-empty">
            <File size={28} aria-hidden="true" />
            <strong role={failure ? "alert" : undefined}>
              {binary ? t("No inline preview for this file type.") : failure}
            </strong>
            {fallbackActions ? (
              <div className="workspace-empty-actions">{fallbackActions}</div>
            ) : null}
          </div>
        ) : null}
        {playback ? (
          <WorkspaceMediaPlayer
            apiBase={apiBase}
            cwd={cwd}
            path={path}
            active={active}
            revision={playback.revision}
            video={playback.video}
            fallbackActions={fallbackActions}
          />
        ) : office ? (
          <Suspense
            fallback={
              <p role="status" className="px-4 py-3 text-muted-foreground">
                {t("Loading document viewer…")}
              </p>
            }
          >
            <OfficePreview document={office} />
          </Suspense>
        ) : asset && imageStage ? (
          <div className="file-preview-image" data-vector={isSvg || undefined}>
            <button
              type="button"
              aria-label={t("Zoom {0}", path)}
              onClick={() => setLightbox(true)}
            >
              <img
                src={asset.url}
                alt={path.split("/").at(-1) ?? path}
                onError={() => {
                  setAsset(undefined)
                  setError(t("Could not display this image."))
                }}
                onLoad={(event) => {
                  const { naturalWidth, naturalHeight } = event.currentTarget
                  if (naturalWidth > 0 && naturalHeight > 0) {
                    setMeasuredSize({
                      width: naturalWidth,
                      height: naturalHeight,
                    })
                  }
                }}
              />
            </button>
          </div>
        ) : pdfStage ? (
          <Suspense
            fallback={
              <p role="status" className="px-4 py-3 text-muted-foreground">
                {t("Loading PDF viewer…")}
              </p>
            }
          >
            <PdfPreview
              url={asset.url}
              path={absolutePath}
              fallbackActions={fallbackActions}
            >
              {mediaActions}
            </PdfPreview>
          </Suspense>
        ) : null}
        {active && documentView && document ? (
          document.content === "" ? (
            <p className="file-preview-empty">{t("This file is empty.")}</p>
          ) : notebook ? (
            <Suspense
              fallback={<p role="status">{t("Loading document viewer…")}</p>}
            >
              <div {...source}>
                <NotebookPreview
                  content={document.content}
                  fallbackActions={fallbackActions}
                />
              </div>
            </Suspense>
          ) : (
            <div className="h-full" {...source}>
              <HtmlPreview
                content={document.withLocalAssets ?? document.content}
              />
            </div>
          )
        ) : null}
        {preview && !preview.binary && (!isSvg || !rendered) ? (
          lines.length === 0 ? (
            <p className="file-preview-empty">{t("This file is empty.")}</p>
          ) : (
            <div {...source}>
              {rendered && markdown ? (
                <MarkdownView
                  apiBase={apiBase}
                  text={preview.content}
                  workspaceRoot={cwd}
                  documentPath={absolutePath}
                  imageScope="workspace-document"
                  className="file-preview-markdown"
                  allowRawHtml
                />
              ) : rendered && data && preview.offset === 1 ? (
                <DataPreview
                  kind={data}
                  content={
                    data !== "json" && preview.nextOffset !== undefined
                      ? `${preview.content}\n`
                      : preview.content
                  }
                  truncated={
                    data === "json"
                      ? preview.truncated
                      : preview.nextOffset !== undefined
                  }
                />
              ) : rendered &&
                mermaid &&
                !preview.truncated &&
                preview.offset === 1 ? (
                <div className="file-preview-markdown">
                  <MermaidDiagram source={preview.content} streaming={false} />
                </div>
              ) : rendered && diff ? (
                <DiffView
                  diff={{ text: preview.content, truncated: preview.truncated }}
                  path={path}
                />
              ) : (
                <>
                  {preview.offset > 1 && !skill ? (
                    <button
                      type="button"
                      disabled={loading}
                      className="file-preview-load-more"
                      onClick={() => void loadEarlier()}
                    >
                      {t("Load earlier lines")}
                    </button>
                  ) : null}
                  <SourceCode
                    code={preview.content}
                    path={path}
                    offset={preview.offset}
                    wrap={wrap}
                    {...(lineTarget === undefined
                      ? {}
                      : { highlightRange: lineTarget })}
                  />
                </>
              )}
            </div>
          )
        ) : null}
        {loading ? (
          <p role="status" className="px-4 py-3 text-muted-foreground">
            {t("Loading file…")}
          </p>
        ) : null}
        {preview?.nextOffset !== undefined && (!isSvg || !rendered) ? (
          <button
            type="button"
            disabled={loading}
            className="file-preview-load-more"
            onClick={() => void loadMore()}
          >
            {t("Load more lines")}
          </button>
        ) : preview?.truncated && !preview.binary && (!isSvg || !rendered) ? (
          <div className="flex flex-wrap items-center gap-3 px-4 py-3 text-xs text-muted-foreground">
            <span>{t("Preview truncated.")}</span>
            {fallbackActions}
          </div>
        ) : null}
      </div>
      {preview && !preview.binary && (!isSvg || !rendered) &&
      (!documentOnly || preview.truncated || preview.offset > 1) ? (
        <div className="file-preview-status">
          <span>
            {preview.truncated || preview.offset > 1
              ? lines.length === 1
                ? t("1 line loaded · Partial file")
                : t(
                    "{0} lines loaded · Partial file",
                    lines.length.toLocaleString(),
                  )
              : lines.length === 1
                ? t("1 line")
                : t("{0} lines", lines.length.toLocaleString())}
          </span>
          <span>{t("Read only")}</span>
        </div>
      ) : null}
      {imageStage ? (
        <div className="file-preview-image-dock">
          <div className="file-preview-image-pill">
            {imageDimensions ? (
              <>
                <span
                  className="file-preview-image-meta"
                  title={absolutePath}
                >
                  {imageDimensions.width} × {imageDimensions.height}
                </span>
                <span
                  className="file-preview-image-divider"
                  aria-hidden="true"
                />
              </>
            ) : null}
            {mediaActions}
          </div>
        </div>
      ) : null}
      {lightbox && asset ? (
        <ImageLightbox
          src={asset.url}
          name={path.split("/").at(-1) ?? path}
          onClose={() => setLightbox(false)}
        />
      ) : null}
    </div>
  )
}
