import type { IncomingMessage } from "node:http"

export function isLoopbackHost(host: string): boolean {
  if (host === "localhost" || host === "::1" || host === "[::1]") return true
  const ipv4 = host.startsWith("::ffff:") ? host.slice(7) : host
  const parts = ipv4.split(".")
  return (
    parts.length === 4 &&
    parts[0] === "127" &&
    parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)
  )
}

export function isAllowedCorsOrigin(origin: string): boolean {
  try {
    const url = new URL(origin)
    return url.protocol === "http:" && isLoopbackHost(url.hostname)
  } catch {
    return false
  }
}

export type LocalRequestCheck =
  | Readonly<{ ok: true; origin: string | undefined }>
  | Readonly<{ ok: false; reason: string }>

// Enforces exact Host + exact Origin (same-origin or explicit allowedOrigins)
// and rejects origin-less cross-site browser requests. Missing Origin without
// a cross-site Sec-Fetch-Site header remains valid for local non-browser CLI
// and script clients.
export function validateLocalRequest(
  request: IncomingMessage,
  allowedOrigins?: ReadonlySet<string>,
): LocalRequestCheck {
  const localAddress = request.socket.localAddress
  const remoteAddress = request.socket.remoteAddress
  if (
    localAddress !== undefined &&
    remoteAddress !== undefined &&
    (!isLoopbackHost(localAddress) || !isLoopbackHost(remoteAddress))
  ) {
    return { ok: false, reason: "Loopback connection is required." }
  }
  const host = request.headers.host
  const authority = host ? URL.parse(`http://${host}`) : null
  const localPort = request.socket.localPort
  if (
    host !== undefined &&
    (!authority ||
      authority.host !== host ||
      !isLoopbackHost(authority.hostname) ||
      (localPort !== undefined && Number(authority.port || 80) !== localPort))
  ) {
    return { ok: false, reason: "Host is not allowed." }
  }
  const origin =
    typeof request.headers.origin === "string"
      ? request.headers.origin
      : undefined
  if (origin !== undefined) {
    const sameOrigin = authority !== null && origin === authority.origin
    const explicitlyAllowed = allowedOrigins?.has(origin) === true
    if (!sameOrigin && !explicitlyAllowed) {
      return { ok: false, reason: "Origin is not allowed." }
    }
  } else {
    const secFetchSite = request.headers["sec-fetch-site"]
    if (
      typeof secFetchSite === "string" &&
      secFetchSite !== "same-origin" &&
      secFetchSite !== "none"
    ) {
      return { ok: false, reason: "Origin is required." }
    }
  }
  return { ok: true, origin }
}
