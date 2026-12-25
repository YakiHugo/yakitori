import { ImageOff, LoaderCircle } from "lucide-react"
import { createContext, useContext, useEffect, useRef, useState } from "react"
import type { AssetResource } from "../../protocol/asset-access.ts"
import {
  type ResolvedAssetUrl,
  resolveAssetAccess,
} from "../lib/asset-access.ts"
import { spinActivityIcon } from "./activity-motion.ts"
import { TranscriptImage } from "./transcript-image.tsx"

export const MarkdownImageInLink = createContext(false)

export type MarkdownImageContext =
  | Readonly<{
      kind: "workspace-document"
      workspaceRoot: string
      documentPath: string
    }>
  | Readonly<{
      kind: "workspace-only"
      workspaceRoot: string
    }>
  | Readonly<{
      kind: "conversation"
      workspaceRoot?: string | undefined
      sessionId?: string | undefined
    }>
  | Readonly<{
      kind: "restricted"
    }>

// Match the image formats handled by AssetAccess. An image URL stays inside
// <img>, never an HTML or document viewer.
const imageMime = /^image\/(?:png|jpeg|webp|gif|svg\+xml)$/i
const imageData = /^data:(image\/(?:png|jpeg|webp|gif|svg\+xml))(?:;[^,]*)?,/i
const imageExtension = /\.(?:png|jpe?g|webp|gif|svg)$/i
const windowsDrivePath = /^[a-z]:[\\/]/i
const localFileUrlPattern = /^file:\/\/(?:\/|localhost\/)/i

type ImageSource =
  | Readonly<{ kind: "direct"; url: string }>
  | Readonly<{
      kind: "asset"
      resource: AssetResource
      fragment: string
    }>
  | Readonly<{ kind: "unavailable" }>

function isAbsolutePath(path: string): boolean {
  return path.startsWith("/") || windowsDrivePath.test(path)
}

function isNetworkOrDevicePath(path: string): boolean {
  return (
    path.startsWith("\\") || path.startsWith("//") || path.startsWith("/\\\\")
  )
}

function hasDisallowedExternalSegment(path: string): boolean {
  const windows = windowsDrivePath.test(path)
  const body = windows ? path.slice(2).replaceAll("\\", "/") : path
  const segments: string[] = []
  for (const segment of body.split("/")) {
    if (segment === "..") segments.pop()
    else if (segment !== "" && segment !== ".") segments.push(segment)
  }
  const name = segments.at(-1)
  if (!name || !imageExtension.test(name)) return true
  if (
    segments.some((segment) =>
      windows ? segment.toLowerCase() === ".git" : segment === ".git",
    )
  )
    return true
  if (!windows && segments[0] === "dev") return true
  return false
}

function relativeWorkspacePath(path: string, cwd: string): string | undefined {
  if (!isAbsolutePath(path)) return path
  const windows = windowsDrivePath.test(cwd)
  const segments = (value: string) => {
    const result: string[] = []
    for (const segment of (windows ? value.replaceAll("\\", "/") : value).split(
      "/",
    )) {
      if (segment === "..") result.pop()
      else if (segment !== "" && segment !== ".") result.push(segment)
    }
    return result
  }
  const root = segments(cwd)
  const target = segments(path)
  if (
    !root.every((segment, index) =>
      windows
        ? segment.toLowerCase() === target[index]?.toLowerCase()
        : segment === target[index],
    )
  )
    return undefined
  return target.slice(root.length).join("/") || undefined
}

function resolveSource(
  src: string | undefined,
  context: MarkdownImageContext,
): ImageSource {
  if (!src || src.startsWith("#") || src.startsWith("?"))
    return { kind: "unavailable" }
  if (/^(?:https?:\/\/|\/\/)/i.test(src) || imageData.test(src))
    return { kind: "direct", url: src }
  if (context.kind === "restricted") return { kind: "unavailable" }

  let path: string
  let fragment = ""
  const isFileUrl = /^file:/i.test(src)
  if (isFileUrl) {
    // Reject relative or remote file: URLs such as file:chart.png or
    // file://server/share/chart.png before URL normalization can rewrite them.
    if (!localFileUrlPattern.test(src)) return { kind: "unavailable" }
    const url = URL.parse(src)
    if (!url || (url.hostname && url.hostname.toLowerCase() !== "localhost"))
      return { kind: "unavailable" }
    path = url.pathname
    fragment = url.hash
  } else {
    const hash = src.indexOf("#")
    if (hash !== -1) fragment = src.slice(hash)
    path = src.split(/[?#]/, 1)[0] ?? ""
  }
  try {
    path = decodeURIComponent(path)
  } catch {
    // As with Markdown file links, malformed escapes remain a literal path.
  }
  if (isFileUrl) path = path.replace(/^\/([a-z]:[\\/])/i, "$1")
  else if (/^[a-z][a-z0-9+.-]*:/i.test(path) && !windowsDrivePath.test(path))
    return { kind: "unavailable" }
  if (
    !path ||
    /^~[\\/]/.test(path) ||
    path.includes("\0") ||
    isNetworkOrDevicePath(path)
  )
    return { kind: "unavailable" }

  if (context.kind === "workspace-document") {
    if (!isAbsolutePath(path)) {
      const separator = Math.max(
        context.documentPath.lastIndexOf("/"),
        context.documentPath.lastIndexOf("\\"),
      )
      path = `${context.documentPath.slice(0, separator + 1)}${path}`
    }
    const relativePath = relativeWorkspacePath(path, context.workspaceRoot)
    if (relativePath === undefined) return { kind: "unavailable" }
    return {
      kind: "asset",
      resource: {
        kind: "workspace-image",
        cwd: context.workspaceRoot,
        path: relativePath,
      },
      fragment,
    }
  }

  if (context.kind === "workspace-only") {
    const relativePath = relativeWorkspacePath(path, context.workspaceRoot)
    if (relativePath === undefined) return { kind: "unavailable" }
    return {
      kind: "asset",
      resource: {
        kind: "workspace-image",
        cwd: context.workspaceRoot,
        path: relativePath,
      },
      fragment,
    }
  }

  // Conversation messages delegate external path authorization to the server
  // instead of fabricating a synthetic cwd in the renderer.
  if (!isAbsolutePath(path)) {
    if (!context.workspaceRoot) return { kind: "unavailable" }
    return {
      kind: "asset",
      resource: {
        kind: "conversation-image",
        cwd: context.workspaceRoot,
        path,
        ...(context.sessionId === undefined
          ? {}
          : { sessionId: context.sessionId }),
      },
      fragment,
    }
  }
  const relativePath = context.workspaceRoot
    ? relativeWorkspacePath(path, context.workspaceRoot)
    : undefined
  if (context.workspaceRoot && relativePath !== undefined) {
    return {
      kind: "asset",
      resource: {
        kind: "conversation-image",
        cwd: context.workspaceRoot,
        path: relativePath,
        ...(context.sessionId === undefined
          ? {}
          : { sessionId: context.sessionId }),
      },
      fragment,
    }
  }
  if (hasDisallowedExternalSegment(path)) return { kind: "unavailable" }
  return {
    kind: "asset",
    resource: {
      kind: "conversation-image",
      path,
      ...(context.workspaceRoot === undefined
        ? {}
        : { cwd: context.workspaceRoot }),
      ...(context.sessionId === undefined
        ? {}
        : { sessionId: context.sessionId }),
    },
    fragment,
  }
}

function shouldObserveVisibility(): boolean {
  return (
    typeof IntersectionObserver === "function" &&
    !(
      typeof navigator !== "undefined" &&
      /HappyDOM/i.test(navigator.userAgent ?? "")
    )
  )
}

export function MarkdownImage({
  src,
  alt = "",
  title,
  context,
  apiBase,
  compact,
}: Readonly<{
  src?: string | undefined
  alt?: string | undefined
  title?: string | undefined
  context: MarkdownImageContext
  apiBase: string
  compact: boolean
}>) {
  const source = resolveSource(src, context)
  // A different file or environment remounts the read, so a pending result can
  // never paint bytes over a newer image. Text-only stream deltas keep it mounted.
  return (
    <ResolvedMarkdownImage
      key={JSON.stringify([apiBase, source])}
      source={source}
      alt={alt}
      title={title}
      apiBase={apiBase}
      compact={compact}
    />
  )
}

function ResolvedMarkdownImage({
  source,
  alt,
  title,
  apiBase,
  compact,
}: Readonly<{
  source: ImageSource
  alt: string
  title: string | undefined
  apiBase: string
  compact: boolean
}>) {
  const inLink = useContext(MarkdownImageInLink)
  const resource = source.kind === "asset" ? source.resource : undefined
  const fragment = source.kind === "asset" ? source.fragment : ""
  const slotRef = useRef<HTMLSpanElement>(null)
  const [visible, setVisible] = useState(() => !shouldObserveVisibility())
  const [refreshAttempt, setRefreshAttempt] = useState(0)
  const [resolved, setResolved] = useState<ResolvedAssetUrl>()
  const [error, setError] = useState<string>()

  useEffect(() => {
    if (visible || resource === undefined) return
    const element = slotRef.current
    if (!element || !shouldObserveVisibility()) {
      setVisible(true)
      return
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible(true)
          observer.disconnect()
        }
      },
      { rootMargin: "200px" },
    )
    observer.observe(element)
    return () => observer.disconnect()
  }, [visible, resource])

  useEffect(() => {
    if (!visible || resource === undefined) return
    let current = true
    void resolveAssetAccess(apiBase, resource, {
      forceRefresh: refreshAttempt > 0,
    }).then(
      (asset) => {
        if (!current) return
        if (imageMime.test(asset.mimeType)) {
          setResolved(asset)
          setError(undefined)
        } else {
          setError("This file is not a supported image.")
        }
      },
      (reason: unknown) => {
        if (current)
          setError(
            reason instanceof Error ? reason.message : "Could not read image.",
          )
      },
    )
    return () => {
      current = false
    }
  }, [apiBase, resource, visible, refreshAttempt])

  if (source.kind === "unavailable" || error !== undefined)
    return (
      <span
        data-find-ignore
        title={error}
        className="inline-flex items-center gap-1.5 rounded border px-2 py-1 text-xs text-muted-foreground"
      >
        <ImageOff className="size-3.5 shrink-0" aria-hidden="true" />
        <span>{alt ? `Image unavailable · ${alt}` : "Image unavailable"}</span>
      </span>
    )

  const url =
    source.kind === "direct"
      ? source.url
      : resolved
        ? `${resolved.url}${fragment}`
        : undefined
  if (url === undefined)
    return (
      <span
        ref={slotRef}
        data-find-ignore
        role="status"
        className="inline-flex items-center gap-1.5 text-xs text-muted-foreground"
      >
        <LoaderCircle
          ref={spinActivityIcon}
          className="size-3.5 shrink-0"
          aria-hidden="true"
        />
        <span>Loading image{alt ? ` · ${alt}` : ""}…</span>
      </span>
    )

  const handleLoadError = (): boolean => {
    // Native <img> cannot inspect HTTP status codes, so perform at most one
    // controlled refresh for an issued asset URL (e.g. after server restart or
    // token expiry) before falling back to the unavailable badge.
    if (source.kind === "asset" && refreshAttempt === 0) {
      setResolved(undefined)
      setRefreshAttempt(1)
      return true
    }
    setError("Could not load image.")
    return false
  }

  if (compact)
    return (
      <TranscriptImage
        src={url}
        alt={alt}
        title={title}
        width={resolved?.width}
        height={resolved?.height}
        preview={!inLink}
        onError={handleLoadError}
      />
    )
  return (
    <img
      src={url}
      alt={alt}
      title={title}
      width={resolved?.width}
      height={resolved?.height}
      loading="lazy"
      decoding="async"
      className="max-h-[32rem] max-w-full rounded object-contain"
      onError={() => {
        handleLoadError()
      }}
    />
  )
}
