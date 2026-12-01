import type { ModelToolResultMessage } from "../kernel/index.ts"
import { fingerprintOperation } from "../kernel/operation.ts"
import { isJsonObject, type JsonValue } from "../protocol/json.ts"
import type { ToolEffect, ToolExecutionResult } from "./tools/types.ts"

// Local execution safety boundaries. Give the model three opportunities to
// change course before spending another request on the same observed failure.
const reminderCounts = [3, 5, 8]
const stopCount = 12

export class RepeatedToolCalls {
  #signature: string | undefined
  #name = ""
  #count = 0
  #notifiedAt = 0

  reset(): void {
    this.#signature = undefined
    this.#count = 0
    this.#notifiedAt = 0
  }

  observe(
    name: string,
    input: JsonValue,
    effect: ToolEffect | undefined,
    result: ToolExecutionResult,
    visible: Pick<ModelToolResultMessage, "content" | "fileObservations">,
  ): void {
    // A successful opaque/mutating call can advance external state with an
    // identical receipt (in particular write_stdin on a quiet live process or
    // a mailbox timeout). An unmatched browser wait is also legitimate work.
    if (
      (result.ok &&
        (effect !== "observe" ||
          (name === "browser_wait" &&
            isJsonObject(result.output) &&
            result.output.matched === false))) ||
      (!result.ok &&
        name === "browser_wait" &&
        result.code === "browser_timeout")
    ) {
      this.reset()
      return
    }
    const signature = fingerprintOperation([
      name,
      input,
      result.ok
        ? // Recovery paths contain the fresh call ID. Compare the original
          // text and keep media/version evidence for observations that changed.
          [
            result.content,
            visible.content.filter((part) => part.type !== "text"),
            visible.fileObservations ?? [],
          ]
        : [result.code, result.message],
    ])
    if (signature !== this.#signature) {
      this.reset()
      this.#signature = signature
    }
    this.#name = name
    this.#count++
  }

  beforeSampling(): string | undefined {
    if (this.#count >= stopCount)
      throw new Error(
        `Stopped after ${this.#count} consecutive calls to ${this.#name} returned the same outcome for the same input. Inspect the last result and change the approach before continuing.`,
      )
    const milestone = reminderCounts.findLast((count) => count <= this.#count)
    if (milestone === undefined || milestone <= this.#notifiedAt)
      return undefined
    this.#notifiedAt = milestone
    const action =
      milestone === 3
        ? "Inspect the result and try a different input or tool."
        : milestone === 5
          ? "Choose another way to verify the task or explain what is blocking it."
          : "Stop repeating this call. Use a different approach or report the blocker."
    return `${this.#name} returned the same outcome for the same input ${this.#count} consecutive times. ${action}`
  }
}
