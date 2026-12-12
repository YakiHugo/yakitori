import { createHistogram } from "node:perf_hooks"
import type { ApiRpcDiagnostics } from "../../protocol/application.ts"
import { SERVER_OVERLOADED } from "./messages.ts"

type MessageCounts = { messages: number; bytes: number }

// Five minutes at the dashboard refresh cadence. Limit storage to 60
// aggregate samples per server, independent of traffic or method count.
const bucketMs = 5_000
const bucketCount = 60
type Bucket = {
  startedAt: number
  receivedBytes: number
  sentBytes: number
  requests: number
  errors: number
}

function count(messages: MessageCounts, bytes: number): void {
  messages.messages++
  messages.bytes += bytes
}

class MethodTraffic {
  requests = 0
  requestBytes = 0
  responseBytes = 0
  errors = 0
  overloaded = 0
  discarded = 0
  private started = 0
  private waitMs = 0
  private maxWaitMs = 0
  // Microseconds, two significant digits. Storage is fixed per method and
  // independent of the number of requests or the length of a session.
  private readonly latency = createHistogram({ figures: 2 })

  start(waitMs: number): void {
    this.started++
    this.waitMs += waitMs
    this.maxWaitMs = Math.max(this.maxWaitMs, waitMs)
  }

  respond(bytes: number, elapsedUs: number, errorCode?: number): void {
    this.responseBytes += bytes
    this.latency.record(elapsedUs)
    if (errorCode !== undefined) this.errors++
    if (errorCode === SERVER_OVERLOADED) this.overloaded++
  }

  snapshot(): ApiRpcDiagnostics["methods"][string] {
    const responses = this.latency.count
    return {
      requests: this.requests,
      requestBytes: this.requestBytes,
      responses,
      responseBytes: this.responseBytes,
      errors: this.errors,
      overloaded: this.overloaded,
      discarded: this.discarded,
      meanMs: responses ? this.latency.mean / 1000 : 0,
      p95Ms: responses ? this.latency.percentile(95) / 1000 : 0,
      maxMs: responses ? this.latency.max / 1000 : 0,
      meanWaitMs: this.started ? this.waitMs / this.started : 0,
      maxWaitMs: this.maxWaitMs,
    }
  }
}

export class RpcTraffic {
  private readonly startedAt = Date.now()
  private readonly buckets: Bucket[] = []
  private readonly latency = createHistogram({ figures: 2 })
  private readonly received = { messages: 0, bytes: 0 }
  private readonly sent = { messages: 0, bytes: 0 }
  private readonly methods = new Map<string, MethodTraffic>()
  private readonly pushes = new Map<string, MessageCounts>()

  // Fill idle periods on read without a timer or iterating over long gaps.
  private bucket(slot = Math.floor(Date.now() / bucketMs)): Bucket {
    const index = slot % bucketCount
    const startedAt = slot * bucketMs
    let bucket = this.buckets[index]
    if (bucket?.startedAt !== startedAt) {
      bucket = {
        startedAt,
        receivedBytes: 0,
        sentBytes: 0,
        requests: 0,
        errors: 0,
      }
      this.buckets[index] = bucket
    }
    return bucket
  }

  receive(text: string, registeredMethod?: string): MethodTraffic | undefined {
    const bucket = this.bucket()
    const bytes = Buffer.byteLength(text)
    count(this.received, bytes)
    bucket.receivedBytes += bytes
    if (registeredMethod === undefined) return
    bucket.requests++
    let method = this.methods.get(registeredMethod)
    if (!method) {
      method = new MethodTraffic()
      this.methods.set(registeredMethod, method)
    }
    method.requests++
    method.requestBytes += bytes
    return method
  }

  private recordSent(text: string, bucket: Bucket): number {
    const bytes = Buffer.byteLength(text)
    count(this.sent, bytes)
    bucket.sentBytes += bytes
    return bytes
  }

  respond(
    method: MethodTraffic,
    text: string,
    elapsedMs: number,
    errorCode?: number,
  ): void {
    const bucket = this.bucket()
    const elapsedUs = Math.max(1, Math.round(elapsedMs * 1000))
    this.latency.record(elapsedUs)
    if (errorCode !== undefined) bucket.errors++
    method.respond(this.recordSent(text, bucket), elapsedUs, errorCode)
  }

  send(text: string, serverMethod?: string): void {
    const bytes = this.recordSent(text, this.bucket())
    if (serverMethod !== undefined) {
      let push = this.pushes.get(serverMethod)
      if (!push) {
        push = { messages: 0, bytes: 0 }
        this.pushes.set(serverMethod, push)
      }
      count(push, bytes)
    }
  }

  snapshot(): ApiRpcDiagnostics {
    const sampledAt = Date.now()
    const latest = Math.floor(sampledAt / bucketMs)
    const first = Math.floor(this.startedAt / bucketMs)
    const length = Math.min(bucketCount, Math.max(1, latest - first + 1))
    return {
      startedAt: this.startedAt,
      sampledAt,
      p95Ms: this.latency.count ? this.latency.percentile(95) / 1000 : 0,
      bucketMs,
      history: Array.from({ length }, (_, i) => ({
        ...this.bucket(latest - length + 1 + i),
      })),
      received: { ...this.received },
      sent: { ...this.sent },
      methods: Object.fromEntries(
        [...this.methods].map(([name, method]) => [name, method.snapshot()]),
      ),
      pushes: Object.fromEntries(
        [...this.pushes].map(([name, push]) => [name, { ...push }]),
      ),
    }
  }
}
