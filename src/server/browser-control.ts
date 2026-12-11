import {
  BrowserControlError,
  type BrowserOwner,
  type BrowserRequest,
  browserRequestMutates,
  type DesktopBrowser,
} from "../protocol/desktop-browser.ts"
import type { JsonObject } from "../protocol/events.ts"
import { isJsonObject } from "../protocol/json.ts"
import type { BrowserOwnerChangedNotification } from "../protocol/rpc-methods.ts"

type BrowserTurn = {
  owner: BrowserOwner
  interrupt(): Promise<void>
  released: PromiseWithResolvers<void>
  stopping?: Promise<void>
  closing: boolean
  usedTabs?: boolean
}

type TabLease = {
  turn: BrowserTurn
  exclusive: boolean
  active: number
  cleanupPending: boolean
  instanceId?: string
}

export class BrowserControl implements DesktopBrowser {
  readonly #browser: DesktopBrowser
  readonly #ownerChanged:
    | ((change: BrowserOwnerChangedNotification) => void)
    | undefined
  readonly #turns = new Map<string, BrowserTurn>()
  readonly #tabs = new Map<string, TabLease>()

  constructor(
    browser: DesktopBrowser,
    ownerChanged?: (change: BrowserOwnerChangedNotification) => void,
  ) {
    this.#browser = browser
    this.#ownerChanged = ownerChanged
  }

  *owners() {
    for (const [tabId, lease] of this.#tabs)
      yield { tabId, owner: lease.turn.owner }
  }

  #setLease(tabId: string, lease: TabLease | undefined): void {
    if (lease) this.#tabs.set(tabId, lease)
    else this.#tabs.delete(tabId)
    this.#ownerChanged?.({ tabId, owner: lease?.turn.owner ?? null })
  }

  track(owner: BrowserOwner, interrupt: () => Promise<void>): void {
    const key = JSON.stringify([owner.sessionId, owner.turnId])
    if (this.#turns.has(key))
      throw new Error("Browser turn is already tracked.")
    const released = Promise.withResolvers<void>()
    void released.promise.catch(() => {})
    this.#turns.set(key, { owner, interrupt, released, closing: false })
  }

  async request(
    input: BrowserRequest,
    owner: BrowserOwner,
    signal?: AbortSignal,
  ): Promise<JsonObject> {
    signal?.throwIfAborted()
    const turn = this.#turns.get(
      JSON.stringify([owner.sessionId, owner.turnId]),
    )
    if (!turn || turn.closing || turn.stopping)
      throw new BrowserControlError(
        "browser_cancelled",
        "This turn no longer owns browser operations.",
      )
    if (
      input.action === "list" ||
      input.action === "target" ||
      input.action === "download_target"
    )
      return this.#browser.request(input, owner, signal)
    const createsTab = input.action === "new_tab" || input.action === "read_url"
    const tabId = createsTab ? input.tabId : input.target.tabId
    const previous = this.#tabs.get(tabId)
    let lease = previous
    if (lease?.cleanupPending)
      throw new BrowserControlError(
        "browser_cleanup_pending",
        "This tab cannot be operated until its previous input cleanup is confirmed.",
      )
    if (
      lease &&
      lease.turn !== turn &&
      (lease.exclusive ||
        lease.active > 0 ||
        lease.turn.closing ||
        lease.turn.stopping)
    )
      throw new BrowserControlError(
        "browser_busy",
        "Another turn owns this tab. Choose another tab or wait for that turn to finish.",
      )
    if (!lease || lease.turn !== turn) {
      lease = { turn, active: 0, exclusive: false, cleanupPending: false }
      this.#setLease(tabId, lease)
    }
    if (!createsTab) {
      if (lease.instanceId && lease.instanceId !== input.target.instanceId)
        throw new BrowserControlError(
          "browser_target_changed",
          "The tab was replaced during this turn.",
        )
      lease.instanceId = input.target.instanceId
    }
    turn.usedTabs = true
    if (browserRequestMutates(input)) lease.exclusive = true
    lease.active++
    try {
      const result = await this.#browser.request(input, owner, signal)
      if (input.action === "read_url" && input.keep) {
        const target = result.target
        if (
          !isJsonObject(target) ||
          target.tabId !== tabId ||
          typeof target.instanceId !== "string"
        )
          throw new Error("The desktop did not identify the retained read tab.")
        lease.instanceId = target.instanceId
      }
      return result
    } catch (cause) {
      if (
        cause instanceof BrowserControlError &&
        cause.code === "browser_cleanup_pending" &&
        previous &&
        previous !== lease
      ) {
        // The desktop rejected the handoff before opening the new connection.
        previous.cleanupPending = true
        this.#setLease(tabId, previous)
      }
      if (
        cause instanceof BrowserControlError &&
        (cause.code === "browser_cleanup_failed" ||
          (cause.code === "browser_timeout" && browserRequestMutates(input)))
      ) {
        lease.cleanupPending = true
      }
      throw cause
    } finally {
      lease.active--
    }
  }

  async finishTurn(owner: BrowserOwner): Promise<void> {
    const key = JSON.stringify([owner.sessionId, owner.turnId])
    const turn = this.#turns.get(key)
    if (!turn) return
    turn.closing = true
    try {
      if (turn.usedTabs) await this.#browser.finishTurn(owner)
      // A failed debugger handoff can restore the previous owner's lease
      // while the desktop drains this turn's pending requests.
      for (const [tabId, lease] of this.#tabs)
        if (lease.turn === turn) this.#setLease(tabId, undefined)
      this.#turns.delete(key)
      turn.released.resolve()
    } catch (cause) {
      for (const lease of this.#tabs.values())
        if (lease.turn === turn) lease.cleanupPending = true
      turn.released.reject(cause)
      throw cause
    }
  }

  async closeSession(sessionId: string): Promise<void> {
    await this.#browser.closeSession(sessionId)
    for (const [tabId, lease] of this.#tabs)
      if (lease.turn.owner.sessionId === sessionId)
        this.#setLease(tabId, undefined)
    for (const [key, turn] of this.#turns)
      if (turn.owner.sessionId === sessionId) {
        this.#turns.delete(key)
        turn.released.resolve()
      }
  }

  async takeOver(tabId: string, expectedOwner: BrowserOwner): Promise<void> {
    const turn = this.#tabs.get(tabId)?.turn
    if (
      !turn ||
      turn.owner.sessionId !== expectedOwner.sessionId ||
      turn.owner.turnId !== expectedOwner.turnId
    )
      throw new BrowserControlError(
        "browser_target_changed",
        "The requested turn no longer controls this tab.",
      )
    turn.stopping ??= Promise.resolve().then(async () => {
      if (!turn.closing) await turn.interrupt()
      await turn.released.promise
    })
    await turn.stopping
  }
}
