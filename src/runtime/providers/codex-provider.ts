import { createHash } from "node:crypto"
import { promisify } from "node:util"
import { constants, zstdCompress } from "node:zlib"
import {
  CODEX_API_BASE_URL,
  CodexAccountChangedError,
  type CodexAuthProvider,
  createCodexAuthProvider,
} from "./codex-credentials.ts"
import type {
  ModelRequest,
  ModelStreamEvent,
  StreamFn,
} from "../models/model.ts"
import { createOpenAIProvider } from "./openai-provider.ts"
import { codexResponsesProfile } from "./openai-responses-profiles.ts"

const compress = promisify(zstdCompress)
// Small bodies cost ~0.05 ms to compress locally. Below 2 KiB even halving
// the payload saves less than 0.082 ms at 100 Mbps.
const MIN_COMPRESSION_BYTES = 2 * 1024

// Reuses the local codex CLI's ChatGPT OAuth login against the Responses-API
// codex backend. Tokens resolve lazily per model call (same pattern as the
// Grok CLI stream): a refreshed or rotated login is picked up without a
// restart, and no token is frozen at application startup.
export function createCodexProvider(
  input?: Readonly<{
    credentialsPath?: string
    ownerIdentity?: string
    auth?: CodexAuthProvider
    createStream?: typeof createOpenAIProvider
    fetch?: typeof fetch
  }>,
): StreamFn {
  const auth =
    input?.auth ??
    createCodexAuthProvider({
      ...(input?.credentialsPath === undefined
        ? {}
        : { path: input.credentialsPath }),
      ...(input?.ownerIdentity === undefined
        ? {}
        : { ownerIdentity: input.ownerIdentity }),
    })
  const createStream = input?.createStream ?? createOpenAIProvider
  const fetchForRequest = createCodexFetch(input?.fetch ?? fetch)
  // Codex's sticky routing token belongs to one Turn, including its retries.
  // The caller must create a fresh stream for each Turn.
  let turnState: string | undefined
  let expectedAccountId: string | undefined
  let accountBound = false
  const stream: StreamFn = async function* (request) {
    for (let authAttempt = 0; authAttempt < 2; authAttempt += 1) {
      let token: Awaited<ReturnType<CodexAuthProvider["resolve"]>>
      try {
        token = await auth.resolve(
          authAttempt === 0 ? {} : { forceRefresh: true },
        )
      } catch (cause) {
        if (cause instanceof CodexAccountChangedError) {
          yield accountChangedResponse(request.target.provider)
          return
        }
        yield codexLoginFailure(cause, request.target.provider)
        return
      }
      if (!accountBound) {
        expectedAccountId = token.accountId
        accountBound = true
      } else if (token.accountId !== expectedAccountId) {
        yield accountChangedResponse(request.target.provider)
        return
      }
      const scopedRequest =
        token.accountId === undefined
          ? request
          : {
              ...request,
              continuationScope: codexAccountScope(token.accountId),
            }
      let outputObserved = false
      let recoverUnauthorized = false
      for await (const event of createStream({
        profile: codexResponsesProfile,
        apiKey: token.accessToken,
        model: request.target.model,
        baseURL: CODEX_API_BASE_URL,
        fetch: fetchForRequest(request.onRequestTiming),
        defaultHeaders: {
          ...(token.accountId === undefined
            ? {}
            : { "chatgpt-account-id": token.accountId }),
          ...(request.cacheKey === undefined
            ? {}
            : { "session-id": request.cacheKey }),
          ...(turnState === undefined
            ? {}
            : { "x-codex-turn-state": turnState }),
        },
        onResponseHeaders(headers) {
          // Like Codex's OnceLock, retain the first token unchanged.
          turnState ??= headers.get("x-codex-turn-state") ?? undefined
        },
      })(scopedRequest)) {
        if (authAttempt === 0 && !outputObserved && isUnauthorized(event)) {
          if (expectedAccountId === undefined) {
            yield event
            return
          }
          recoverUnauthorized = true
          auth.invalidate()
          break
        }
        if (event.type !== "response") outputObserved = true
        yield event
      }
      if (!recoverUnauthorized) return
    }
  }
  return stream
}

function createCodexFetch(send: typeof fetch) {
  let compressionEnabled = true
  return (observe: ModelRequest["onRequestTiming"]): typeof fetch =>
    async (url, init) => {
      if (
        String(url) !== `${CODEX_API_BASE_URL}/responses` ||
        init?.method !== "POST" ||
        typeof init.body !== "string"
      )
        return send(url, init)
      const headers = new Headers(init.headers)
      if (
        headers.has("content-encoding") ||
        !/^application\/json\s*(?:;|$)/i.test(headers.get("content-type") ?? "")
      )
        return send(url, init)

      init.signal?.throwIfAborted()
      const requestBytes = Buffer.byteLength(init.body)
      if (compressionEnabled && requestBytes >= MIN_COMPRESSION_BYTES) {
        const start = performance.now()
        const body = await compress(init.body, {
          params: { [constants.ZSTD_c_compressionLevel]: 3 },
        })
        const compressionMs = Math.round(performance.now() - start)
        if (body.byteLength < requestBytes) {
          headers.set("content-encoding", "zstd")
          headers.set("content-length", String(body.byteLength))
          init.signal?.throwIfAborted()
          observe?.({ requestBytes, sentBytes: body.byteLength, compressionMs })
          const response = await send(url, {
            ...init,
            headers,
            body,
            redirect: "error",
          })
          // Only an explicit rejection of the representation permits a plain
          // resend. Remember it for this Turn, including later tool steps.
          if (response.status !== 415) return response
          compressionEnabled = false
          await response.body?.cancel()
        }
      }
      init.signal?.throwIfAborted()
      observe?.({ requestBytes, sentBytes: requestBytes })
      return send(url, { ...init, redirect: "error" })
    }
}

function codexLoginFailure(cause: unknown, provider: string): ModelStreamEvent {
  return {
    type: "failure",
    failure: {
      kind: "authentication",
      stage: "request_build",
      provider,
      wireApi: "openai_responses",
      providerCode: "codex_login_unavailable",
      message:
        "Codex login is unavailable. Run `codex` and log in again, then retry.",
    },
    cause,
  }
}

export function codexAccountScope(accountId: string): string {
  return `codex:${createHash("sha256").update(accountId).digest("hex")}`
}

function accountChangedResponse(provider: string): ModelStreamEvent {
  return {
    type: "failure",
    failure: {
      kind: "authentication",
      stage: "request_build",
      provider,
      wireApi: "openai_responses",
      providerCode: "codex_account_changed",
      message:
        "Codex login changed accounts during the turn; no request was sent to the new account.",
    },
  }
}

function isUnauthorized(event: ModelStreamEvent): boolean {
  return event.type === "failure" && event.failure.status === 401
}
