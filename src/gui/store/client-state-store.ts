import type {
  ActiveSessionRecord,
  ClientStateChangedNotification,
  ClientStateWriteParams,
} from "../../protocol/client-state.ts"
import { getAppRpcClient } from "../lib/rpc-client.ts"

let activeApiBase: string | undefined
let entries: Record<string, string> = Object.create(null)
let hydrated = false
let pendingEntries: Record<string, string | null> = Object.create(null)
let pendingMonotonic: Record<string, number> = Object.create(null)
let flushScheduled = false
let hydratingCount = 0
let writeChain = Promise.resolve()
let hydrateGeneration = 0

type ClientStateSync = {
  readonly apiBase: string
  readonly stopSubscription: () => void
  initialRead: Promise<Readonly<Record<string, string>>> | undefined
  refs: number
}
let activeSync: ClientStateSync | undefined

const listeners = new Set<(changedKeys?: ReadonlySet<string>) => void>()

function emitChange(changedKeys?: ReadonlySet<string>): void {
  for (const listener of listeners) listener(changedKeys)
}

function hasPendingWrites(): boolean {
  return (
    Object.keys(pendingEntries).length > 0 ||
    Object.keys(pendingMonotonic).length > 0
  )
}

function scheduleFlush(): void {
  if (flushScheduled || hydratingCount > 0) return
  if (!hydrated || activeApiBase === undefined) return
  flushScheduled = true
  queueMicrotask(() => {
    flushScheduled = false
    if (hydratingCount > 0 || !hydrated || activeApiBase === undefined) return
    const targetApiBase = activeApiBase
    const nextEntries = pendingEntries
    const nextMonotonic = pendingMonotonic
    pendingEntries = Object.create(null)
    pendingMonotonic = Object.create(null)
    const hasEntries = Object.keys(nextEntries).length > 0
    const hasMonotonic = Object.keys(nextMonotonic).length > 0
    if (!hasEntries && !hasMonotonic) return
    const payload: ClientStateWriteParams = {
      ...(hasEntries ? { entries: nextEntries } : {}),
      ...(hasMonotonic ? { monotonicMax: nextMonotonic } : {}),
    }
    writeChain = writeChain
      .then(async () => {
        await getAppRpcClient(targetApiBase).request(
          "clientState/write",
          payload,
        )
      })
      .catch(() => {
        // Offline or unit-test environments without a server keep local state.
      })
  })
}

export function getClientState(key: string): string | undefined {
  return Object.hasOwn(entries, key) ? entries[key] : undefined
}

export function listClientStateByPrefix(
  prefix: string,
): Readonly<Record<string, string>> {
  const result: Record<string, string> = Object.create(null)
  for (const [key, value] of Object.entries(entries)) {
    if (key.startsWith(prefix)) result[key.slice(prefix.length)] = value
  }
  return result
}

export function setClientState(key: string, value: string): void {
  if (Object.hasOwn(entries, key) && entries[key] === value) return
  entries[key] = value
  delete pendingMonotonic[key]
  pendingEntries[key] = value
  scheduleFlush()
  emitChange(new Set([key]))
}

export function removeClientState(key: string): void {
  const existed = Object.hasOwn(entries, key)
  if (existed) delete entries[key]
  delete pendingMonotonic[key]
  pendingEntries[key] = null
  scheduleFlush()
  if (existed) emitChange(new Set([key]))
}

export function updateClientStateMax(
  updates: Readonly<Record<string, number>>,
): void {
  const changed = new Set<string>()
  for (const [key, incoming] of Object.entries(updates)) {
    if (!Number.isSafeInteger(incoming) || incoming <= 0) continue
    const existing = Number(entries[key])
    const current =
      Number.isSafeInteger(existing) && existing > 0 ? existing : 0
    if (incoming > current) {
      entries[key] = String(incoming)
      changed.add(key)
    }
    const queued = pendingMonotonic[key] ?? 0
    if (incoming > queued) pendingMonotonic[key] = incoming
  }
  if (Object.keys(pendingMonotonic).length > 0) {
    scheduleFlush()
  }
  if (changed.size > 0) emitChange(changed)
}

export async function hydrateClientState(
  apiBase: string,
): Promise<Readonly<Record<string, string>>> {
  activeApiBase = apiBase
  const generation = ++hydrateGeneration
  hydratingCount += 1
  try {
    const response = await getAppRpcClient(apiBase).request(
      "clientState/read",
      {},
    )
    const loaded = response.entries
    if (generation !== hydrateGeneration) return entries
    const next: Record<string, string> = Object.create(null)
    for (const [key, value] of Object.entries(loaded)) {
      next[key] = value
    }
    // Preserve any local mutations queued while hydration was in flight.
    for (const [key, value] of Object.entries(pendingEntries)) {
      if (value === null) delete next[key]
      else next[key] = value
    }
    for (const [key, value] of Object.entries(pendingMonotonic)) {
      const existing = Number(next[key])
      const current =
        Number.isSafeInteger(existing) && existing > 0 ? existing : 0
      next[key] = String(Math.max(current, value))
    }
    entries = next
    hydrated = true
    emitChange()
    return entries
  } finally {
    hydratingCount = Math.max(0, hydratingCount - 1)
    if (hydratingCount === 0 && hasPendingWrites()) {
      scheduleFlush()
    }
  }
}

export function applyClientStateNotification(
  notification: ClientStateChangedNotification | undefined,
  apiBase: string,
): void {
  if (notification === undefined) {
    void hydrateClientState(apiBase).catch(() => {})
    return
  }
  const changed = new Set<string>()
  for (const [key, value] of Object.entries(notification.changed)) {
    if (
      Object.hasOwn(pendingEntries, key) ||
      Object.hasOwn(pendingMonotonic, key)
    ) {
      continue
    }
    if (value === null) {
      if (Object.hasOwn(entries, key)) {
        delete entries[key]
        changed.add(key)
      }
    } else if (entries[key] !== value) {
      entries[key] = value
      changed.add(key)
    }
  }
  if (changed.size > 0) emitChange(changed)
}

export function ensureClientStateSync(apiBase: string): Readonly<{
  ready: Promise<Readonly<Record<string, string>>>
  stop(): void
}> {
  let sync: ClientStateSync
  let ready: Promise<Readonly<Record<string, string>>>
  if (activeSync?.apiBase === apiBase) {
    sync = activeSync
    sync.refs += 1
    if (sync.initialRead !== undefined) {
      ready = sync.initialRead
    } else if (!hydrated) {
      const read = hydrateClientState(apiBase)
      sync.initialRead = read
      void read.then(
        () => {
          if (sync.initialRead === read) sync.initialRead = undefined
        },
        () => {
          if (sync.initialRead === read) sync.initialRead = undefined
        },
      )
      ready = read
    } else {
      ready = Promise.resolve(entries)
    }
  } else {
    activeSync?.stopSubscription()
    activeApiBase = apiBase
    const client = getAppRpcClient(apiBase)
    const stopSubscription =
      client.subscribeToClientStateChanges?.((notification) => {
        applyClientStateNotification(notification, apiBase)
      }) ?? (() => {})
    const read = hydrateClientState(apiBase)
    sync = {
      apiBase,
      stopSubscription,
      initialRead: read,
      refs: 1,
    }
    activeSync = sync
    void read.then(
      () => {
        if (sync.initialRead === read) sync.initialRead = undefined
      },
      () => {
        if (sync.initialRead === read) sync.initialRead = undefined
      },
    )
    ready = read
  }
  let stopped = false
  return {
    ready,
    stop() {
      if (stopped) return
      stopped = true
      sync.refs = Math.max(0, sync.refs - 1)
      if (sync.refs === 0 && activeSync === sync) {
        activeSync = undefined
        sync.stopSubscription()
      }
    },
  }
}

export function startClientStateSync(apiBase: string): () => void {
  return ensureClientStateSync(apiBase).stop
}

export function subscribeClientState(
  listener: (changedKeys?: ReadonlySet<string>) => void,
): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export const ACTIVE_SESSION_STATE_KEY = "activeSession"

export function readActiveSessionRecord(): ActiveSessionRecord | undefined {
  const raw = getClientState(ACTIVE_SESSION_STATE_KEY)
  if (!raw) return undefined
  try {
    const parsed: unknown = JSON.parse(raw)
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "kind" in parsed &&
      "sessionId" in parsed &&
      typeof parsed.sessionId === "string" &&
      parsed.sessionId.length > 0 &&
      (parsed.kind === "native" || parsed.kind === "engine")
    ) {
      return { kind: parsed.kind, sessionId: parsed.sessionId }
    }
  } catch {
    return undefined
  }
  return undefined
}

export function writeActiveSessionRecord(
  record: ActiveSessionRecord | undefined,
): void {
  if (record === undefined) {
    removeClientState(ACTIVE_SESSION_STATE_KEY)
    return
  }
  setClientState(ACTIVE_SESSION_STATE_KEY, JSON.stringify(record))
}

export function resetClientStateForTests(
  initial: Readonly<Record<string, string>> = {},
): void {
  activeSync?.stopSubscription()
  activeSync = undefined
  activeApiBase = undefined
  entries = Object.create(null)
  for (const [key, value] of Object.entries(initial)) {
    entries[key] = value
  }
  hydrated = false
  pendingEntries = Object.create(null)
  pendingMonotonic = Object.create(null)
  flushScheduled = false
  hydratingCount = 0
  writeChain = Promise.resolve()
  hydrateGeneration += 1
  emitChange()
}
