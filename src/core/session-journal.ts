import type { ResponseItemEnvelope, RolloutItem } from "./rollout.ts"
import {
  PersistContext,
  type RolloutAppend,
  type SessionRolloutStore,
} from "./thread-store.ts"

// Session owns admission and the context mutation queue. The journal owns
// storage fences and publishes the sequence only once its projection is current.
export class SessionJournal {
  readonly #threadId: string
  readonly #store: SessionRolloutStore
  readonly #publish: (append: RolloutAppend) => void
  readonly #report: (error: unknown) => void

  constructor(
    threadId: string,
    store: SessionRolloutStore,
    publish: (append: RolloutAppend) => void,
    report: (error: unknown) => void,
  ) {
    this.#threadId = threadId
    this.#store = store
    this.#publish = publish
    this.#report = report
  }

  async commit(
    items: readonly RolloutItem[],
    apply?: () => void,
    fence?: "flush",
  ): Promise<void> {
    let append: RolloutAppend
    try {
      append = await this.#store.appendItems(this.#threadId, items)
      if (fence === "flush") await this.#store.flushThread(this.#threadId)
    } catch (error) {
      this.#report(error)
      if (
        items.some(
          (item) => item.type === "item_completed" && "toolCallId" in item.item,
        )
      )
        throw new Error(
          "Could not save the tool result. The action may already have taken effect. Check its state before retrying.",
          { cause: error },
        )
      throw error
    }
    apply?.()
    this.#publish(append)
  }

  // Even when the terminal cannot be saved, the live turn must be released.
  async terminal(
    items: readonly RolloutItem[],
    apply?: () => void,
  ): Promise<void> {
    let append: RolloutAppend | undefined
    try {
      append = await this.#store.appendItems(this.#threadId, items)
    } catch (error) {
      this.#report(error)
    }
    if (append) {
      apply?.()
      this.#publish(append)
    }
    await this.flushBestEffort()
  }

  async flushBestEffort(): Promise<void> {
    try {
      await this.#store.flushThread(this.#threadId)
    } catch (error) {
      this.#report(error)
    }
  }

  async startTurn(
    turnId: string,
    inputItemId: string | undefined,
    items: readonly RolloutItem[],
    apply: () => void,
  ): Promise<void> {
    let append: RolloutAppend
    try {
      append = await this.#store.appendItems(this.#threadId, items)
    } catch {
      // An uncertain append may already be queued. Inspect the whole start
      // pair before retrying so neither a duplicate nor a partial start wins.
      try {
        await this.#store.flushThread(this.#threadId)
        const stored = await this.#store.readThread(this.#threadId)
        const own =
          stored?.rollout.filter(
            (entry) => entry.threadId === this.#threadId,
          ) ?? []
        const start = own.find(
          ({ item }) =>
            item.type === "turn_started" &&
            item.turnId === turnId &&
            item.inputItemId === inputItemId,
        )
        const context = own.find(
          ({ item }) =>
            item.type === "turn_context" && item.context.turnId === turnId,
        )
        const hasInput = own.some(
          ({ item }) =>
            item.type === "response_item" && item.item.id === inputItemId,
        )
        if (
          hasInput ||
          (start && context?.seq !== start.seq + 1) ||
          (!start && context)
        )
          throw new Error("The pending Turn has incomplete stored start.")
        append =
          start && context
            ? { throughSeq: context.seq + 1, records: [start, context] }
            : await this.#store.appendItems(this.#threadId, items)
      } catch (error) {
        this.#report(error)
        throw error
      }
    }
    apply()
    this.#publish(append)
  }

  async initialInput(
    input: ResponseItemEnvelope,
    apply: () => void,
  ): Promise<void> {
    const items: readonly RolloutItem[] = [
      { type: "response_item", item: input },
    ]
    let append: RolloutAppend
    try {
      try {
        append = await this.#store.appendItems(this.#threadId, items)
      } catch (error) {
        this.#report(error)
        await this.#store.flushThread(this.#threadId)
        const stored = await this.#store.readThread(this.#threadId)
        const existing = stored?.rollout.find(
          ({ threadId, item }) =>
            threadId === this.#threadId &&
            item.type === "response_item" &&
            item.item.id === input.id,
        )
        append = existing
          ? { throughSeq: existing.seq + 1, records: [existing] }
          : await this.#store.appendItems(this.#threadId, items)
      }
      try {
        await this.#store.persistThread(
          this.#threadId,
          PersistContext.TurnStart,
        )
      } catch (error) {
        this.#report(error)
        // Publishing the staged thread is idempotent. Retry the fence alone.
        await this.#store.persistThread(
          this.#threadId,
          PersistContext.TurnStart,
        )
      }
    } catch (error) {
      this.#report(error)
      throw error
    }
    apply()
    this.#publish(append)
  }
}
