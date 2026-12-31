import { readFile, realpath } from "node:fs/promises"
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http"
import { extname, join, resolve, sep } from "node:path"
import type { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import type { RolloutAssets } from "../core/rollout-assets.ts"
import type { ModelRoutePreviewer } from "../protocol/model-routing.ts"
import { type AssetAccessService, createAssetAccess } from "./asset-access.ts"
import type { AttachmentUploads } from "./attachment-uploads.ts"
import type { BrowserControl } from "./browser-control.ts"
import type { ChatGPTConnections } from "./chatgpt-connections.ts"
import type { ClientStateStore } from "./client-state-store.ts"
import type { ComputerControl } from "./computer-control.ts"
import type { ComputerPreviewService } from "./computer-preview.ts"
import { validateLocalRequest } from "./cors.ts"
import type { EngineRegistry } from "./engine-registry.ts"
import { createSessionEventHub, type SessionEventHub } from "./event-hub.ts"
import type { McpService } from "./mcp-service.ts"
import type { MemoryService } from "./memory-service.ts"
import {
  consoleOperationalFailureReporter,
  type OperationalFailureReporter,
  reportOperationalFailure,
} from "./operational-errors.ts"
import {
  ApiErrorCode,
  type ApiListProvidersResponse,
  type ApiReadSubscriptionResponse,
  type ApiSubscriptionProvider,
} from "./protocol.ts"
import type { ProviderService } from "./provider-service.ts"
import { createRequestGate, type RequestGate } from "./request-gate.ts"
import { MessageProcessor } from "./rpc/message-processor.ts"
import { attachWebsocketRpcTransport } from "./rpc/websocket-transport.ts"
import type { SessionGoalService } from "./session-goal-handlers.ts"
import type { SpeechService } from "./speech/service.ts"
import type { ServerHandlers } from "./session-handler-contract.ts"
import type { ProjectStore } from "./sqlite-project-store.ts"
import type { UserConfigStore } from "./user-config.ts"
import type { SessionInteractions } from "./user-interactions.ts"
import type { WeixinService } from "./weixin/weixin-service.ts"

export type YakitoriStaticAssets = {
  readonly directory: string
}

type YakitoriHttpServerCommonOptions = {
  readonly providerConfiguration?: ProviderService
  readonly chatgpt?: ChatGPTConnections
  readonly weixin?: WeixinService
  readonly mcp?: McpService
  readonly memory?: MemoryService
  readonly interactions?: SessionInteractions
  readonly engines?: EngineRegistry
  readonly goals?: SessionGoalService
  readonly eventHub?: SessionEventHub
  readonly staticAssets?: YakitoriStaticAssets
  readonly projectStore?: ProjectStore
  readonly providers?: () => Promise<ApiListProvidersResponse>
  readonly previewModel?: ModelRoutePreviewer
  readonly subscriptionUsage?: (
    provider: ApiSubscriptionProvider,
    refresh?: boolean,
  ) => Promise<ApiReadSubscriptionResponse>
  readonly userConfig?: UserConfigStore
  readonly clientState?: ClientStateStore
  readonly computerControl?: ComputerControl
  readonly browserControl?: BrowserControl
  readonly computerPreview?: ComputerPreviewService
  readonly speech?: SpeechService
  readonly availableProviders?: readonly string[]
  readonly rolloutAssets?: RolloutAssets
  readonly assetAccess?: AssetAccessService
  readonly attachmentUploads?: AttachmentUploads
  readonly reportOperationalFailure?: OperationalFailureReporter
  readonly requestGate?: RequestGate
  readonly messageProcessor?: MessageProcessor
  // Server-initiated notifications (session activity, server-side renames)
  // reach every connected client through the processor's broadcast.
  readonly subscribeNotifications?: (
    processor: Pick<MessageProcessor, "broadcastNotification">,
  ) => () => void
  readonly userAgent?: string
  readonly instanceId?: string
  readonly protocolVersion?: number
  readonly capabilities?: import("../protocol/rpc-methods.ts").ServerCapabilities
  readonly allowedOrigins?: readonly string[]
  readonly diagnostics?: () => Readonly<Record<string, number>>
}

export type YakitoriHttpServerOptions = YakitoriHttpServerCommonOptions & {
  readonly handlers: ServerHandlers
}

export function createYakitoriHttpServer(options: YakitoriHttpServerOptions) {
  if (options.handlers === undefined) {
    throw new Error(
      "Injected handlers are required. Use createYakitoriApplication() for an owned runtime.",
    )
  }
  const reporter =
    options.reportOperationalFailure ?? consoleOperationalFailureReporter
  const requestGate = options.requestGate ?? createRequestGate()
  const eventHub =
    options.eventHub ??
    createSessionEventHub({ reportOperationalFailure: reporter })
  const handlers = options.handlers
  const projectStore = options.projectStore
  const providers = options.providers
  const subscriptionUsage = options.subscriptionUsage
  const userConfig = options.userConfig
  const clientState = options.clientState
  const availableProviders = options.availableProviders
  const rolloutAssets = options.rolloutAssets
  const ownsAssetAccess = options.assetAccess === undefined
  const assetAccess = options.assetAccess ?? createAssetAccess()
  const allowedOriginList = options.allowedOrigins
  const allowedOrigins =
    allowedOriginList && allowedOriginList.length > 0
      ? new Set(allowedOriginList)
      : undefined
  const staticAssets =
    options.staticAssets === undefined
      ? undefined
      : createStaticAssetContext(options.staticAssets.directory)

  const server = createServer((request, response) => {
    void requestGate
      .run(async () => {
        try {
          if (!(await options.attachmentUploads?.handle(request, response)))
            await handleRequest(
              request,
              response,
              rolloutAssets,
              assetAccess,
              staticAssets,
              userConfig,
              allowedOrigins,
            )
        } catch (error) {
          if (!(error instanceof URIError)) {
            reportOperationalFailure(reporter, {
              component: "http-server",
              operation: "handle-request",
              cause: error,
            })
          }
          writeUnhandledError(response, error)
        }
        await waitForResponseCompletion(response)
      })
      .then((result) => {
        if (!result.accepted) {
          writeResult(
            response,
            errorResult(
              503,
              ApiErrorCode.InternalError,
              "Server is shutting down.",
            ),
          )
        }
      })
  })

  const messageProcessor =
    options.messageProcessor ??
    new MessageProcessor({
      ...(options.chatgpt === undefined ? {} : { chatgpt: options.chatgpt }),
      ...(options.weixin === undefined ? {} : { weixin: options.weixin }),
      ...(options.providerConfiguration === undefined
        ? {}
        : { providerConfiguration: options.providerConfiguration }),
      ...(options.mcp === undefined ? {} : { mcp: options.mcp }),
      ...(options.memory === undefined ? {} : { memory: options.memory }),
      ...(options.interactions === undefined
        ? {}
        : { interactions: options.interactions }),
      ...(options.engines === undefined ? {} : { engines: options.engines }),
      ...(options.goals && { goals: options.goals }),
      handlers,
      eventHub,
      requestGate,
      reportOperationalFailure: reporter,
      ...(projectStore === undefined ? {} : { projectStore }),
      ...(providers === undefined ? {} : { providers }),
      ...(options.previewModel === undefined
        ? {}
        : { previewModel: options.previewModel }),
      ...(subscriptionUsage === undefined ? {} : { subscriptionUsage }),
      ...(userConfig === undefined ? {} : { userConfig }),
      ...(clientState === undefined ? {} : { clientState }),
      ...(options.computerControl === undefined
        ? {}
        : { computerControl: options.computerControl }),
      ...(options.browserControl === undefined
        ? {}
        : { browserControl: options.browserControl }),
      ...(options.computerPreview === undefined
        ? {}
        : { computerPreview: options.computerPreview }),
      ...(options.speech === undefined ? {} : { speech: options.speech }),
      assetAccess,
      ...(availableProviders === undefined ? {} : { availableProviders }),
      ...(options.userAgent === undefined
        ? {}
        : { userAgent: options.userAgent }),
      ...(options.instanceId === undefined
        ? {}
        : { instanceId: options.instanceId }),
      ...(options.protocolVersion === undefined
        ? {}
        : { protocolVersion: options.protocolVersion }),
      ...(options.capabilities === undefined
        ? {}
        : { capabilities: options.capabilities }),
      diagnostics: () => ({
        ...options.diagnostics?.(),
        ws_peak_queued_frames: transport.peakQueuedFrames,
        ws_queue_overflows: transport.queueOverflows,
      }),
    })
  server.on("listening", () => {
    const unsubscribe = options.subscribeNotifications?.(messageProcessor)
    if (unsubscribe) server.once("close", unsubscribe)
  })
  if (ownsAssetAccess) {
    server.once("close", () => assetAccess.revokeAll())
  }
  const transport = attachWebsocketRpcTransport(server, {
    processor: messageProcessor,
    reportOperationalFailure: reporter,
    ...(allowedOriginList === undefined
      ? {}
      : { allowedOrigins: allowedOriginList }),
  })
  return server
}

function waitForResponseCompletion(response: ServerResponse): Promise<void> {
  if (response.writableFinished || response.destroyed) return Promise.resolve()
  return new Promise((resolve) => {
    const finish = (): void => {
      response.off("finish", finish)
      response.off("close", finish)
      resolve()
    }
    response.once("finish", finish)
    response.once("close", finish)
  })
}

// Structured API traffic uses JSON-RPC (/rpc). Binary attachment writes have
// their own strict local-origin boundary; this handler owns health, asset
// reads, static GUI assets, and their read-only CORS policy.
async function handleRequest(
  request: IncomingMessage,
  response: ServerResponse,
  rolloutAssets: RolloutAssets | undefined,
  assetAccess: AssetAccessService,
  staticAssets: StaticAssetContext | undefined,
  userConfig: UserConfigStore | undefined,
  allowedOrigins: ReadonlySet<string> | undefined,
): Promise<void> {
  const check = validateLocalRequest(request, allowedOrigins)
  if (!check.ok) {
    writeResult(
      response,
      errorResult(403, ApiErrorCode.Forbidden, check.reason),
    )
    return
  }

  applyCorsHeaders(response, check.origin)

  if (request.method === "OPTIONS") {
    response.writeHead(204)
    response.end()
    return
  }

  const url = new URL(request.url ?? "/", "http://127.0.0.1")
  const route = routeRequest(request.method ?? "GET", url)

  if (route.kind === "health") {
    writeJson(response, 200, { ok: true })
    return
  }

  if (route.kind === "readAsset") {
    const transfer = assetTransfer(request, response)
    const ifNoneMatch =
      typeof request.headers["if-none-match"] === "string"
        ? request.headers["if-none-match"]
        : undefined
    const resolved = await assetAccess.resolveHttp({
      token: route.token,
      filename: route.filename,
      ifNoneMatch,
      selectRange: transfer.selectRange,
    })
    if (resolved === undefined) {
      writeResult(
        response,
        errorResult(404, ApiErrorCode.NotFound, "Asset was not found."),
      )
      return
    }
    const headers = {
      "Cache-Control": resolved.cacheControl,
      "Content-Security-Policy": resolved.contentSecurityPolicy,
      "Content-Type": resolved.mimeType,
      ETag: resolved.etag,
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    }
    if (resolved.kind === "not_modified") {
      response.writeHead(304, headers)
      response.end()
      return
    }
    try {
      await transfer.send(resolved.stream, resolved.size, headers)
    } catch {
      resolved.stream.destroy()
      if (response.headersSent) {
        response.destroy()
        return
      }
      writeResult(
        response,
        errorResult(404, ApiErrorCode.NotFound, "Asset was not found."),
      )
    }
    return
  }

  if (route.kind === "readRolloutAsset") {
    if (rolloutAssets === undefined) {
      writeResult(
        response,
        errorResult(404, ApiErrorCode.NotFound, "Route not found."),
      )
      return
    }
    try {
      const contentType = rolloutAssetContentType(route.path)
      const video = contentType.startsWith("video/")
      const transfer = assetTransfer(request, response)
      const file = await rolloutAssets.openRead(
        {
          rolloutId: route.rolloutId,
          path: route.path,
        },
        video ? transfer.selectRange : undefined,
      )
      const downloadName = url.searchParams.get("download")
      const download =
        downloadName !== null &&
        downloadName.length > 0 &&
        downloadName.length <= 255 &&
        ![...downloadName].some(
          (character) =>
            character.charCodeAt(0) < 32 ||
            character.charCodeAt(0) === 127 ||
            character === "/" ||
            character === "\\",
        ) &&
        downloadName !== "." &&
        downloadName !== ".."
      await transfer.send(file.stream, file.totalBytes, {
        ...(download
          ? {
              "Content-Disposition": `attachment; filename="download.pdf"; filename*=UTF-8''${encodeURIComponent(downloadName).replace(/[!'()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`)}`,
            }
          : {}),
        "Cache-Control": "private, no-store",
        "Content-Type": contentType,
        "X-Content-Type-Options": "nosniff",
      })
    } catch {
      if (response.headersSent) {
        response.destroy()
        return
      }
      writeResult(
        response,
        errorResult(404, ApiErrorCode.NotFound, "Rollout asset was not found."),
      )
    }
    return
  }

  // Static serving is GET-only: HEAD and other methods keep the JSON 404.
  // Decoded first-segment API paths keep the JSON 404 so clients can tell a
  // missing API resource apart from the SPA fallback.
  if (
    request.method === "GET" &&
    staticAssets !== undefined &&
    !isApiPath(route.segments) &&
    (await serveStaticAsset(response, staticAssets, url.pathname, userConfig))
  ) {
    return
  }

  writeResult(
    response,
    errorResult(404, ApiErrorCode.NotFound, "Route not found."),
  )
}

// Select a single range against the opened handle's size, then describe exactly
// that slice on the wire. Neither asset route issues strong If-Range validators.
function assetTransfer(request: IncomingMessage, response: ServerResponse) {
  let seekable = false
  let slice: { start: number; end: number } | undefined
  return {
    selectRange(size: number) {
      seekable = true
      if (request.headers["if-range"] !== undefined) return
      const range = request.headers.range?.match(/^bytes=(\d*)-(\d*)$/i)
      if (!range || (!range[1] && !range[2])) return
      const start = range[1]
        ? Number(range[1])
        : Math.max(0, size - Number(range[2]))
      const end =
        range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1
      slice = { start, end }
      if (start <= end) return slice
    },
    async send(
      stream: Readable,
      size: number,
      headers: Record<string, string>,
    ) {
      if (slice && slice.start > slice.end) {
        stream.destroy()
        response.writeHead(416, {
          ...headers,
          "Accept-Ranges": "bytes",
          "Content-Range": `bytes */${size}`,
        })
        response.end()
        return
      }
      response.writeHead(slice ? 206 : 200, {
        ...headers,
        ...(seekable ? { "Accept-Ranges": "bytes" } : {}),
        ...(slice
          ? { "Content-Range": `bytes ${slice.start}-${slice.end}/${size}` }
          : {}),
        "Content-Length": slice ? slice.end - slice.start + 1 : size,
      })
      await pipeline(stream, response)
    },
  }
}

function routeRequest(method: string, url: URL): Route {
  const segments = url.pathname
    .split("/")
    .filter((segment) => segment.length > 0)
    .map(decodeURIComponent)

  if (method === "GET" && segments.length === 1 && segments[0] === "health") {
    return { kind: "health" }
  }

  if (
    method === "GET" &&
    segments.length === 4 &&
    segments[0] === "api" &&
    segments[1] === "assets" &&
    typeof segments[2] === "string" &&
    typeof segments[3] === "string"
  ) {
    return {
      kind: "readAsset",
      token: segments[2],
      filename: segments[3],
    }
  }

  if (
    method === "GET" &&
    segments.length > 4 &&
    segments[0] === "rollouts" &&
    typeof segments[1] === "string" &&
    segments[2] === "assets" &&
    (segments[3] === "attachments" || segments[3] === "tools")
  ) {
    return {
      kind: "readRolloutAsset",
      rolloutId: segments[1],
      path: segments.slice(3).join("/"),
    }
  }

  return { kind: "notFound", segments }
}

function writeResult<T>(response: ServerResponse, result: HttpResult<T>): void {
  writeJson(response, result.status, result.body)
}

function writeJson(
  response: ServerResponse,
  status: number,
  body: unknown,
): void {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
  })
  response.end(JSON.stringify(body))
}

function errorResult(
  status: number,
  code: ApiErrorCode,
  message: string,
): HttpResult<import("../protocol/application.ts").ApiErrorResponse> {
  return {
    status,
    body: {
      error: {
        code,
        message,
      },
    },
  }
}

function writeUnhandledError(response: ServerResponse, error: unknown): void {
  if (response.headersSent || response.writableEnded) {
    response.destroy(error instanceof Error ? error : undefined)
    return
  }

  writeResult(
    response,
    error instanceof URIError
      ? errorResult(400, ApiErrorCode.InvalidInput, "Request path is invalid.")
      : errorResult(
          500,
          ApiErrorCode.InternalError,
          "Unexpected server error.",
        ),
  )
}

function isApiPath(segments: readonly string[]): boolean {
  return (
    segments[0] === "api" ||
    segments[0] === "attachments" ||
    segments[0] === "sessions" ||
    segments[0] === "health" ||
    segments[0] === "projects" ||
    segments[0] === "providers" ||
    segments[0] === "user-preference"
  )
}

type StaticAssetContext = {
  readonly root: string
  realpathRoot(): Promise<string | undefined>
}

function createStaticAssetContext(directory: string): StaticAssetContext {
  const root = resolve(directory)
  let cached: string | undefined
  return {
    root,
    async realpathRoot() {
      // A missing root is not cached: the GUI directory may appear later.
      if (cached === undefined) cached = await realpathOrMissing(root)
      return cached
    },
  }
}

async function serveStaticAsset(
  response: ServerResponse,
  staticAssets: StaticAssetContext,
  pathname: string,
  userConfig?: UserConfigStore,
): Promise<boolean> {
  const root = staticAssets.root
  const resolved = resolve(root, `.${decodeURIComponent(pathname)}`)
  if (resolved !== root && !resolved.startsWith(`${root}${sep}`)) {
    return serveSpaFallback(response, root, userConfig)
  }

  const candidate = pathname === "/" ? join(root, "index.html") : resolved
  // Lexical containment is not enough: readFile follows symlinks, so the
  // candidate's real path must stay inside the real root. A missing
  // candidate falls through to readStaticFile and keeps the SPA fallback.
  const realCandidate = await realpathOrMissing(candidate)
  if (realCandidate !== undefined) {
    const realRoot = await staticAssets.realpathRoot()
    if (
      realRoot === undefined ||
      (realCandidate !== realRoot &&
        !realCandidate.startsWith(`${realRoot}${sep}`))
    ) {
      return serveSpaFallback(response, root, userConfig)
    }
  }

  const body = await readStaticFile(candidate)
  if (body !== undefined) {
    const output =
      candidate === join(root, "index.html")
        ? await injectInitialPreferences(body, userConfig)
        : body
    writeStaticFile(response, root, candidate, output)
    return true
  }
  return serveSpaFallback(response, root, userConfig)
}

async function serveSpaFallback(
  response: ServerResponse,
  root: string,
  userConfig?: UserConfigStore,
): Promise<boolean> {
  const indexPath = join(root, "index.html")
  const body = await readStaticFile(indexPath)
  if (body === undefined) return false
  const output = await injectInitialPreferences(body, userConfig)
  writeStaticFile(response, root, indexPath, output)
  return true
}

// Inject saved user preferences into the served HTML document so dark theme
// and locale initialize synchronously before first paint with no flash.
async function injectInitialPreferences(
  body: Buffer,
  userConfig?: UserConfigStore,
): Promise<Buffer> {
  if (userConfig === undefined) return body
  let preferences: unknown
  try {
    preferences = (await userConfig.readConfiguration()).preferences
  } catch {
    return body
  }
  if (preferences === undefined) return body
  const html = body.toString("utf8")
  const headClose = html.indexOf("</head>")
  if (headClose === -1) return body
  const serialized = JSON.stringify(preferences).replaceAll("<", "\\u003c")
  const snippet = `<script>window.__YAKITORI_INITIAL_PREFERENCES__=${serialized};(()=>{var a=window.__YAKITORI_INITIAL_PREFERENCES__.appearance;document.documentElement.classList.toggle("dark",a==="dark"||(a==="system"&&window.matchMedia("(prefers-color-scheme: dark)").matches));})();</script>`
  return Buffer.from(
    `${html.slice(0, headClose)}${snippet}${html.slice(headClose)}`,
    "utf8",
  )
}

async function readStaticFile(path: string): Promise<Buffer | undefined> {
  try {
    return await readFile(path)
  } catch (error) {
    // Missing paths and directories fall through to the SPA fallback or 404;
    // other I/O errors surface as an unhandled 500.
    if (isMissingPathError(error)) return undefined
    throw error
  }
}

async function realpathOrMissing(path: string): Promise<string | undefined> {
  try {
    return await realpath(path)
  } catch (error) {
    if (isMissingPathError(error)) return undefined
    throw error
  }
}

function isMissingPathError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error.code === "ENOENT" ||
      error.code === "ENOTDIR" ||
      error.code === "EISDIR")
  )
}

function writeStaticFile(
  response: ServerResponse,
  root: string,
  path: string,
  body: Buffer,
): void {
  response.writeHead(200, {
    "Cache-Control": staticCacheControl(root, path),
    "Content-Type": staticContentType(path),
  })
  response.end(body)
}

function staticCacheControl(root: string, path: string): string {
  // Vite content-hashes everything under assets/; index.html must revalidate.
  return path.startsWith(`${join(root, "assets")}${sep}`)
    ? "public, max-age=31536000, immutable"
    : "no-cache"
}

function staticContentType(path: string): string {
  return (
    staticContentTypes[extname(path).toLowerCase()] ??
    "application/octet-stream"
  )
}

const staticContentTypes: Record<string, string> = {
  ".avif": "image/avif",
  ".css": "text/css; charset=utf-8",
  ".gif": "image/gif",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".mp4": "video/mp4",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
  ".webmanifest": "application/manifest+json",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
}

function applyCorsHeaders(
  response: ServerResponse,
  origin: string | undefined,
): void {
  if (origin !== undefined) {
    response.setHeader("Access-Control-Allow-Origin", origin)
    response.setHeader(
      "Access-Control-Expose-Headers",
      "Accept-Ranges, Content-Range",
    )
    response.setHeader("Vary", "Origin")
  }
  // Only GET routes remain on the HTTP surface; API traffic moved to /rpc.
  response.setHeader("Access-Control-Allow-Methods", "GET,OPTIONS")
  response.setHeader("Access-Control-Allow-Headers", "content-type, range")
}

type Route =
  | { readonly kind: "health" }
  | { readonly kind: "notFound"; readonly segments: readonly string[] }
  | {
      readonly kind: "readAsset"
      readonly token: string
      readonly filename: string
    }
  | {
      readonly kind: "readRolloutAsset"
      readonly rolloutId: string
      readonly path: string
    }

function rolloutAssetContentType(path: string): string {
  const extension = extname(path).toLowerCase()
  if (extension === ".mp4") return "video/mp4"
  if (extension === ".mov") return "video/quicktime"
  if (extension === ".webm") return "video/webm"
  if (extension === ".pdf") return "application/pdf"
  if (extension === ".gif") return "image/gif"
  if (extension === ".jpg" || extension === ".jpeg") return "image/jpeg"
  if (extension === ".png") return "image/png"
  if (extension === ".webp") return "image/webp"
  if (extension === ".json") return "application/json; charset=utf-8"
  return "text/plain; charset=utf-8"
}

type HttpResult<T> = Readonly<{ status: number; body: T }>
