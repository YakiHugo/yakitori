import type {
  AssetCreateUrlResponse,
  AssetResource,
} from "../../protocol/asset-access.ts"
import { getAppRpcClient } from "./rpc-client.ts"

export type ResolvedAssetUrl = Readonly<{
  url: string
  expiresAt: number
  mimeType: string
  revision: string
  width?: number | undefined
  height?: number | undefined
}>

// Refresh slightly before server expiry so mounted images do not race TTL edges.
const REFRESH_BUFFER_MS = 60_000
const MAX_CACHED_ASSETS = 512

const cache = new Map<string, ResolvedAssetUrl>()
const inflight = new Map<string, Promise<ResolvedAssetUrl>>()

export function resolveAssetHttpUrl(
  apiBase: string,
  relativePath: string,
): string {
  if (/^https?:\/\//i.test(relativePath)) return relativePath
  const fallbackOrigin =
    typeof window !== "undefined" &&
    window.location?.origin &&
    window.location.origin !== "null"
      ? window.location.origin
      : "http://127.0.0.1"
  const base = apiBase.trim() || fallbackOrigin
  const normalizedBase = base.endsWith("/") ? base : `${base}/`
  return new URL(relativePath.replace(/^\/+/, ""), normalizedBase).toString()
}

function cacheKey(apiBase: string, resource: AssetResource): string {
  return JSON.stringify([apiBase, resource])
}

function pruneCache(): void {
  const now = Date.now()
  for (const [key, entry] of cache) {
    if (entry.expiresAt <= now) cache.delete(key)
  }
  while (cache.size >= MAX_CACHED_ASSETS) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
}

export function resolveAssetAccess(
  apiBase: string,
  resource: AssetResource,
  options?: Readonly<{ forceRefresh?: boolean }>,
): Promise<ResolvedAssetUrl> {
  const key = cacheKey(apiBase, resource)
  if (options?.forceRefresh) {
    cache.delete(key)
  } else {
    const cached = cache.get(key)
    if (cached && cached.expiresAt - REFRESH_BUFFER_MS > Date.now()) {
      return Promise.resolve(cached)
    }
    const existing = inflight.get(key)
    if (existing) return existing
  }

  const request = getAppRpcClient(apiBase)
    .request("assets/createUrl", { resource })
    .then((response: AssetCreateUrlResponse) => {
      const resolved: ResolvedAssetUrl = {
        url: resolveAssetHttpUrl(apiBase, response.url),
        expiresAt: response.expiresAt,
        mimeType: response.mimeType,
        revision: response.revision,
        ...(response.width === undefined ? {} : { width: response.width }),
        ...(response.height === undefined ? {} : { height: response.height }),
      }
      pruneCache()
      cache.set(key, resolved)
      return resolved
    })
    .finally(() => {
      if (inflight.get(key) === request) inflight.delete(key)
    })

  inflight.set(key, request)
  return request
}

export function clearAssetAccessCache(): void {
  cache.clear()
  inflight.clear()
}
