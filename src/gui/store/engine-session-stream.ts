import type {
  EngineQueueDelta,
  EngineQueuedInput,
  EngineSessionChange,
  EngineSessionQueue,
  EngineSessionSnapshot,
} from "../../protocol/engine.ts"
import { isInputContent } from "../../protocol/user-input.ts"
import { createEngineSessionProjection } from "../../shared/acp-execution-view.ts"
import type { AppRpcClient } from "../lib/rpc-client.ts"

type EngineStreamClient = Pick<
  AppRpcClient,
  "request" | "subscribeToEngineEvents"
>

const owners = new WeakMap<EngineStreamClient, Map<string, number>>()

function applyQueueDelta(
  queue: EngineSessionQueue | undefined,
  delta: EngineQueueDelta,
): EngineSessionQueue | undefined {
  if (typeof delta?.paused !== "boolean") return
  let items = queue?.items ?? []
  if (!items.length && delta.op !== "upsert") return
  switch (delta.op) {
    case "upsert": {
      const { item, index } = delta
      if (
        typeof item?.id !== "string" ||
        !item.id ||
        typeof item.requestId !== "string" ||
        !item.requestId ||
        typeof item.text !== "string" ||
        !Number.isSafeInteger(item.createdAt) ||
        (item.content !== undefined && !isInputContent(item.content)) ||
        !Number.isSafeInteger(index) ||
        index < 0
      )
        return
      const previous = items.find(
        (entry) => entry.id === item.id || entry.requestId === item.requestId,
      )
      if (
        previous &&
        (previous.id !== item.id || previous.requestId !== item.requestId)
      )
        return
      const updated = items.filter(({ id }) => id !== item.id)
      if (index > updated.length) return
      updated.splice(index, 0, item)
      items = updated
      break
    }
    case "remove": {
      const index = items.findIndex(({ id }) => id === delta.queueId)
      if (index < 0) return
      items = items.toSpliced(index, 1)
      break
    }
    case "reorder": {
      if (
        !Array.isArray(delta.queueIds) ||
        delta.queueIds.length !== items.length
      )
        return
      const remaining = new Map(items.map((item) => [item.id, item]))
      const ordered: EngineQueuedInput[] = []
      for (const id of delta.queueIds) {
        const item = remaining.get(id)
        if (!item) return
        remaining.delete(id)
        ordered.push(item)
      }
      items = ordered
      break
    }
    case "state":
      break
    default:
      return
  }
  const { paused, failure } = delta
  if (
    failure !== undefined &&
    (typeof failure?.reason !== "string" ||
      !items.some(({ id }) => id === failure.queueId))
  )
    return
  return { items, paused, ...(failure ? { failure } : {}) }
}

export type EngineSessionView = ReturnType<
  ReturnType<typeof createEngineSessionProjection>["view"]
>

export type EngineSessionStream = Readonly<{
  id: string
  refresh(resubscribe?: boolean): Promise<void>
  close(): void
  subscribed(): boolean
  current():
    | Readonly<{ snapshot: EngineSessionSnapshot; view: EngineSessionView }>
    | undefined
  setListeners(
    onRender: (snapshot: EngineSessionSnapshot, view: EngineSessionView) => void,
    onFail: (error: unknown) => void,
  ): void
}>

export function openEngineSessionStream(
  rpc: EngineStreamClient,
  id: string,
  render: (snapshot: EngineSessionSnapshot, view: EngineSessionView) => void,
  fail: (error: unknown) => void,
  initialSnapshot?: EngineSessionSnapshot,
): EngineSessionStream {
  const owned = owners.get(rpc) ?? new Map<string, number>()
  owners.set(rpc, owned)
  owned.set(id, (owned.get(id) ?? 0) + 1)
  let onRender = render
  let onFail = fail
  let snapshot: EngineSessionSnapshot | undefined
  let latestView: EngineSessionView | undefined
  let projection = createEngineSessionProjection()
  let log: EngineSessionSnapshot["events"][number][] = []
  let cursor = 0
  let closed = false
  let reconnect = true
  let isSubscribed = false
  let sync: Promise<void> | undefined
  const pending = new Map<number, EngineSessionChange>()

  function emit(nextSnapshot: EngineSessionSnapshot, nextView: EngineSessionView) {
    latestView = nextView
    onRender(nextSnapshot, nextView)
  }

  function apply(changes: readonly EngineSessionChange[]) {
    if (!snapshot || closed) return
    for (const change of changes)
      if (change.seq > cursor) pending.set(change.seq, change)
    let next = pending.get(cursor + 1)
    if (!next) return
    let { session, requests, queue } = snapshot
    while (next) {
      // An inapplicable delta is a gap. Leave its cursor and receipt pending
      // for catch-up and the same bounded snapshot recovery as a missing frame.
      if (next.queueDelta !== undefined) {
        const updated = applyQueueDelta(queue, next.queueDelta)
        if (!updated) break
        queue = updated.items.length ? updated : undefined
      } else if (next.queue)
        queue = next.queue.items.length ? next.queue : undefined
      pending.delete(next.seq)
      cursor = next.seq
      if (next.event) {
        log.push(next.event)
        projection.append([next.event])
        if (!next.session)
          session = { ...session, updatedAt: next.event.createdAt }
      }
      if (next.session)
        session = session.inheritedContext
          ? { ...next.session, inheritedContext: session.inheritedContext }
          : next.session
      if (next.receipts) {
        const updated = new Map(requests.map((r) => [r.requestId, r]))
        for (const receipt of next.receipts)
          updated.set(receipt.requestId, receipt)
        requests = [...updated.values()]
      }
      next = pending.get(cursor + 1)
    }
    if (cursor === (snapshot.cursor ?? 0)) return
    // The renderer consumes the projection. Materialize an immutable raw transcript
    // only when a caller explicitly requests one, at this snapshot's watermark.
    const captured = log
    const length = captured.length
    let events: EngineSessionSnapshot["events"] | undefined
    snapshot = {
      session,
      requests,
      cursor,
      history: "observed",
      ...(queue === undefined ? {} : { queue }),
      get events() {
        events ??= captured.slice(0, length)
        return events
      },
    }
    emit(snapshot, projection.view(snapshot))
  }

  function seed(initial: EngineSessionSnapshot) {
    if (closed) return
    snapshot = initial
    cursor = initial.cursor ?? 0
    projection = createEngineSessionProjection()
    log = [...initial.events]
    projection.append(log)
    for (const seq of pending.keys()) if (seq <= cursor) pending.delete(seq)
    emit(initial, projection.view(initial))
    apply([])
  }

  async function replaceSnapshot() {
    snapshot = undefined
    latestView = undefined
    cursor = 0
    seed(await rpc.request("engineSession/read", { sessionId: id }))
  }

  async function refresh(resubscribe = false): Promise<void> {
    if (closed) return
    if (resubscribe) reconnect = true
    if (sync) return sync
    sync = (async () => {
      let recovered = false
      try {
        do {
          const beforeSubscribe = cursor
          const subscribing = reconnect
          reconnect = false
          const watermark = subscribing
            ? (await rpc.request("engineSession/subscribe", { sessionId: id }))
                .cursor
            : undefined
          if (closed) return
          if (subscribing) isSubscribed = true
          if (
            watermark !== undefined &&
            snapshot &&
            beforeSubscribe > watermark
          ) {
            pending.clear()
            await replaceSnapshot()
          } else if (!snapshot) await replaceSnapshot()
          if (closed) return
          if (subscribing && !pending.size && (watermark ?? 0) <= cursor)
            continue
          let target: number
          do {
            const from = cursor
            const page = await rpc.request("engineSession/changes", {
              sessionId: id,
              afterSeq: from,
            })
            if (closed) return
            target = page.watermark
            apply(page.changes)
            if (
              target < from ||
              (cursor === from && (cursor < target || pending.size))
            ) {
              if (recovered)
                throw new Error(
                  "External session changes are not contiguous after recovery.",
                )
              recovered = true
              // Prior buffered frames may belong to an obsolete cursor. Keep all
              // new arrivals during the authoritative snapshot read.
              pending.clear()
              await replaceSnapshot()
              break
            }
          } while (cursor < target)
        } while (!closed && (reconnect || pending.size))
      } catch (error) {
        if (!closed) onFail(error)
      } finally {
        // Release ownership in the same continuation as the final gap check.
        sync = undefined
      }
    })()
    return sync
  }
  const remove = rpc.subscribeToEngineEvents((change) => {
    if (closed || change.sessionId !== id || change.seq <= cursor) return
    pending.set(change.seq, change)
    apply([])
    // A failed snapshot read leaves the stream unseeded. The next push is
    // also a recovery signal, without a tight retry loop while the server is busy.
    if (!sync && pending.size) void refresh()
  })
  if (initialSnapshot) seed(initialSnapshot)
  return {
    id,
    refresh,
    subscribed() {
      return isSubscribed && !closed
    },
    current() {
      return snapshot && latestView
        ? { snapshot, view: latestView }
        : undefined
    },
    setListeners(nextRender, nextFail) {
      onRender = nextRender
      onFail = nextFail
    },
    close() {
      if (closed) return
      closed = true
      remove()
      const remaining = (owned.get(id) ?? 1) - 1
      if (remaining) {
        // The WebSocket registers this once even when two panes use it.
        owned.set(id, remaining)
        return
      }
      owned.delete(id)
      void rpc
        .request("engineSession/unsubscribe", { sessionId: id })
        .catch(() => {})
    },
  }
}
