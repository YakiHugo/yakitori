import { describe, expect, it } from "vitest"
import { createToolExecutionGate } from "../../src/runtime/tool-execution-gate.ts"

describe("tool execution gate", () => {
  it("runs readers together, gives an earlier writer its barrier, then resumes readers together", async () => {
    let executing = 0
    const gate = createToolExecutionGate((count) => {
      executing = count
    })
    const releaseReaders = deferred<void>()
    const releaseWriter = deferred<void>()
    const enteredReaders = deferred<void>()
    const enteredWriter = deferred<void>()
    const enteredLaterReaders = deferred<void>()
    const releaseLaterReaders = deferred<void>()
    const events: string[] = []
    let readerCount = 0
    let laterReaderCount = 0

    const reader = (name: string, later = false) =>
      gate.reserve(true, undefined).run(async () => {
        events.push(`start:${name}`)
        if (later) {
          laterReaderCount += 1
          if (laterReaderCount === 2) enteredLaterReaders.resolve()
          await releaseLaterReaders.promise
        } else {
          readerCount += 1
          if (readerCount === 2) enteredReaders.resolve()
          await releaseReaders.promise
        }
        events.push(`end:${name}`)
      })

    const first = reader("a")
    const second = reader("b")
    await enteredReaders.promise
    const writer = gate.reserve(false, undefined).run(async () => {
      events.push("start:write")
      enteredWriter.resolve()
      await releaseWriter.promise
      events.push("end:write")
    })
    const fourth = reader("d", true)
    const fifth = reader("e", true)

    await Promise.resolve()
    expect(events).toEqual(["start:a", "start:b"])
    expect(executing).toBe(2)
    releaseReaders.resolve()
    await enteredWriter.promise
    expect(executing).toBe(1)
    expect(events).toEqual([
      "start:a",
      "start:b",
      "end:a",
      "end:b",
      "start:write",
    ])
    releaseWriter.resolve()
    await enteredLaterReaders.promise
    expect(events.slice(5, 8)).toEqual(["end:write", "start:d", "start:e"])
    releaseLaterReaders.resolve()
    await Promise.all([first, second, writer, fourth, fifth])
    expect(executing).toBe(0)
  })

  it("removes an aborted waiter without blocking the queue", async () => {
    const gate = createToolExecutionGate()
    const releaseWriter = deferred<void>()
    const writerEntered = deferred<void>()
    const writer = gate.reserve(false, undefined).run(async () => {
      writerEntered.resolve()
      await releaseWriter.promise
    })
    await writerEntered.promise

    const abort = new AbortController()
    const waiting = gate
      .reserve(true, abort.signal)
      .run(async () => "unreachable")
    abort.abort()
    await expect(waiting).rejects.toMatchObject({ name: "AbortError" })

    releaseWriter.resolve()
    await writer
    await expect(
      gate.reserve(true, undefined).run(async () => "next"),
    ).resolves.toBe("next")
  })

  it("admits a ready parallel waiter behind an unready parallel waiter without crossing an exclusive barrier", async () => {
    const gate = createToolExecutionGate()
    const events: string[] = []
    const blockedParallelEntered = deferred<void>()
    const releaseBlockedParallel = deferred<void>()
    const writerEntered = deferred<void>()
    const releaseWriter = deferred<void>()
    const trailingReaderEntered = deferred<void>()

    const pendingParallel = gate.reserve(true, undefined)
    const readyParallel = gate.reserve(true, undefined)
    const exclusive = gate.reserve(false, undefined)
    const trailingParallel = gate.reserve(true, undefined)

    const readyRun = readyParallel.run(async () => {
      events.push("start:ready_parallel")
      events.push("end:ready_parallel")
    })
    const exclusiveRun = exclusive.run(async () => {
      events.push("start:exclusive")
      writerEntered.resolve()
      await releaseWriter.promise
      events.push("end:exclusive")
    })
    const trailingRun = trailingParallel.run(async () => {
      events.push("start:trailing_parallel")
      trailingReaderEntered.resolve()
    })

    // ready_parallel finishes immediately even though pendingParallel is not ready yet.
    await readyRun
    expect(events).toEqual(["start:ready_parallel", "end:ready_parallel"])

    // Now the earlier parallel waiter becomes ready; exclusive still waits for it.
    const pendingRun = pendingParallel.run(async () => {
      events.push("start:pending_parallel")
      blockedParallelEntered.resolve()
      await releaseBlockedParallel.promise
      events.push("end:pending_parallel")
    })
    await blockedParallelEntered.promise
    expect(events).toEqual([
      "start:ready_parallel",
      "end:ready_parallel",
      "start:pending_parallel",
    ])

    releaseBlockedParallel.resolve()
    await writerEntered.promise
    expect(events).toEqual([
      "start:ready_parallel",
      "end:ready_parallel",
      "start:pending_parallel",
      "end:pending_parallel",
      "start:exclusive",
    ])

    releaseWriter.resolve()
    await trailingReaderEntered.promise
    await Promise.all([pendingRun, exclusiveRun, trailingRun])
    expect(events).toEqual([
      "start:ready_parallel",
      "end:ready_parallel",
      "start:pending_parallel",
      "end:pending_parallel",
      "start:exclusive",
      "end:exclusive",
      "start:trailing_parallel",
    ])
  })
})

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((nextResolve) => {
    resolve = nextResolve
  })
  return { promise, resolve }
}
