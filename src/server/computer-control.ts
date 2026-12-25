import { windowInputReason } from "../protocol/turn-recovery.ts"

export type ComputerUseOwner = Readonly<{
  sessionId: string
  turnId: string
  interrupt(reason?: string): Promise<void>
  released: Promise<void>
}>

export class ComputerControlError extends Error {}

// The lease lasts through native and browser cleanup, including between model steps.
// Taking over seals admission synchronously before requesting cancellation.
export class ComputerControl {
  readonly #readers = new Map<ComputerUseOwner, number>()
  // A completed observation leaves an input ticket on that turn's native
  // helper. It does not exclude other turns, but takeover must retire it.
  readonly #observingTurns = new Set<ComputerUseOwner>()
  readonly #yielded = new WeakSet<ComputerUseOwner>()
  #owner: ComputerUseOwner | undefined
  #takenOver = false
  #disconnected = false
  #cleanupPending = false
  #stopping: Promise<void> | undefined
  #epoch = new AbortController()

  get takenOver(): boolean {
    return this.#takenOver
  }

  get admissionPaused(): boolean {
    return this.#takenOver || this.#disconnected
  }

  // An approval started before disconnect must not survive a later reconnect.
  get epoch(): AbortSignal {
    return this.#epoch.signal
  }

  #revoke(): void {
    const previous = this.#epoch
    this.#epoch = new AbortController()
    previous.abort()
  }

  disconnect(): void {
    this.#disconnected = true
    this.#revoke()
  }

  get owner(): ComputerUseOwner | undefined {
    return this.#owner
  }

  acquire(
    owner: ComputerUseOwner,
    operation: "observe" | "input" = "input",
  ):
    | "computer_busy"
    | "computer_taken_over"
    | "computer_disconnected"
    | "computer_user_input"
    | "computer_cleanup_pending"
    | undefined {
    if (this.#takenOver) return "computer_taken_over"
    if (this.#disconnected) return "computer_disconnected"
    if (this.#yielded.has(owner)) return "computer_user_input"
    if (this.#cleanupPending) return "computer_cleanup_pending"
    if (this.#owner && this.#owner !== owner) return "computer_busy"
    if (operation === "observe") {
      this.#observingTurns.add(owner)
      this.#readers.set(owner, (this.#readers.get(owner) ?? 0) + 1)
    } else {
      if (this.#readers.size > 0) return "computer_busy"
      this.#owner = owner
    }
    return undefined
  }

  finishObservation(owner: ComputerUseOwner): void {
    const count = this.#readers.get(owner)
    if (count === undefined)
      throw new Error("Computer observation has no active reader.")
    if (count === 1) this.#readers.delete(owner)
    else this.#readers.set(owner, count - 1)
  }

  async yieldWindow(owner: ComputerUseOwner): Promise<void> {
    if (
      this.#takenOver ||
      this.#yielded.has(owner) ||
      (this.#owner !== owner && !this.#observingTurns.has(owner))
    )
      return
    // Seal this turn before cancellation. Other sessions and the connection
    // stay live, and the existing lease still covers native cleanup.
    this.#yielded.add(owner)
    await owner.interrupt(windowInputReason)
  }

  markCleanupPending(owner: ComputerUseOwner): void {
    if (this.#owner === owner) this.#cleanupPending = true
  }

  release(owner: ComputerUseOwner): void {
    this.#observingTurns.delete(owner)
    if (this.#owner === owner) {
      this.#owner = undefined
      this.#cleanupPending = false
    }
  }

  releaseSession(sessionId: string): void {
    for (const owner of this.#observingTurns) {
      if (owner.sessionId === sessionId) this.#observingTurns.delete(owner)
    }
    if (this.#owner?.sessionId === sessionId) this.release(this.#owner)
  }

  takeOver(disconnect: () => Promise<void> = async () => {}): Promise<void> {
    this.#takenOver = true
    this.#revoke()
    if (this.#stopping) return this.#stopping
    const active = new Set(this.#observingTurns)
    if (this.#owner) active.add(this.#owner)
    const stopping = Promise.allSettled([
      Promise.resolve().then(disconnect),
      ...[...active].map(async (owner) => {
        await owner.interrupt()
        await owner.released
      }),
    ]).then((results) => {
      const errors = results.flatMap((result) =>
        result.status === "rejected" ? [result.reason] : [],
      )
      if (errors.length === 1) throw errors[0]
      if (errors.length > 1)
        throw new AggregateError(errors, "Computer takeover failed.")
    })
    this.#stopping = stopping.finally(() => {
      this.#stopping = undefined
    })
    return this.#stopping
  }

  #assertCanResume(): void {
    if (
      this.#stopping ||
      this.#owner ||
      this.#readers.size > 0 ||
      (this.#takenOver && this.#observingTurns.size > 0)
    )
      throw new ComputerControlError(
        "Wait for computer input and resource cleanup to stop before reconnecting.",
      )
  }

  prepareResume(): AbortSignal {
    this.#assertCanResume()
    return this.epoch
  }

  resume(epoch: AbortSignal): void {
    this.#assertCanResume()
    if (epoch !== this.epoch)
      throw new ComputerControlError(
        "The user took over while computer use was connecting. Reconnect again to allow input.",
      )
    this.#takenOver = false
    this.#disconnected = false
  }
}
