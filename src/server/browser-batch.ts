import {
  BrowserControlError,
  type BrowserRequest,
  type BrowserTarget,
  browserRequestMutates,
  parseBrowserRequest,
} from "../protocol/desktop-browser.ts"
import type { JsonObject } from "../protocol/events.ts"
import { isJsonObject } from "../protocol/json.ts"
import type { ToolFailure } from "../runtime/tools/types.ts"
import {
  browserInputActions,
  browserInputFields,
  browserInputRequest,
} from "./browser-input-step.ts"
import {
  browserDataText,
  browserModelResult,
  type browserTargetClient,
  browserToolFailure,
} from "./browser-tool-target.ts"

export const browserBatchSchema = {
  type: "array",
  minItems: 1,
  maxItems: 32,
  items: {
    type: "object",
    required: ["action"],
    additionalProperties: false,
    properties: {
      action: {
        type: "string",
        enum: [...browserInputActions, "navigate", "wait", "text", "snapshot"],
      },
      ...browserInputFields,
      url: { type: "string" },
      expectedUrl: { type: "string" },
      until: {
        type: "string",
        enum: ["text", "text_gone", "ref_or_role", "url", "load"],
      },
      value: { type: "string", maxLength: 1024 },
      regex: { type: "boolean" },
      timeoutMs: { type: "integer", minimum: 100, maximum: 30000 },
      frameRef: { type: "string" },
      scopeRef: { type: "string" },
      interactiveOnly: { type: "boolean" },
      offset: { type: "integer", minimum: 0 },
      limit: { type: "integer", minimum: 1, maximum: 200 },
    },
  },
} satisfies JsonObject

export async function runBrowserBatch(
  fields: JsonObject,
  { target, url }: { target: BrowserTarget; url: string },
  returnSnapshot: boolean,
  client: ReturnType<typeof browserTargetClient>,
  signal?: AbortSignal,
): Promise<{ ok: true; output: JsonObject } | ToolFailure> {
  const { steps } = fields
  if (
    Object.keys(fields).length !== 1 ||
    !Array.isArray(steps) ||
    steps.length < 1 ||
    steps.length > browserBatchSchema.maxItems
  )
    throw new BrowserControlError(
      "invalid_arguments",
      "Batch requires 1–32 steps on one tab.",
    )

  const requests = steps.map(
    (
      step: unknown,
      index,
    ): { request: BrowserRequest; refreshSource?: true } => {
      if (
        !isJsonObject(step) ||
        [
          "target",
          "tabId",
          "reference",
          "frameReference",
          "fromUrl",
          "waitForContent",
          "returnSnapshot",
        ].some((key) => Object.hasOwn(step, key))
      )
        throw new BrowserControlError(
          "invalid_arguments",
          "Batch steps use the original tab and public action fields.",
        )
      if (step.action === "navigate") {
        const { expectedUrl, ...input } = step
        const request = parseBrowserRequest({
          ...input,
          target,
          fromUrl: expectedUrl === undefined ? url : expectedUrl,
        })
        return {
          request,
          ...(index > 0 && expectedUrl === undefined
            ? { refreshSource: true }
            : {}),
        }
      }
      if (step.action === "wait")
        return { request: parseBrowserRequest({ ...step, target }) }
      if (step.action === "text" || step.action === "snapshot") {
        if (
          index !== steps.length - 1 ||
          (step.action === "text" && returnSnapshot)
        )
          throw new BrowserControlError(
            "invalid_arguments",
            "Choose one final read: text or snapshot. returnSnapshot requests a final snapshot.",
          )
        const { action, frameRef, ...input } = step
        return {
          request: parseBrowserRequest({
            ...input,
            target,
            action: action === "snapshot" ? "observe" : "text",
            waitForContent: true,
            ...(frameRef === undefined ? {} : { frameReference: frameRef }),
          }),
        }
      }
      return { request: browserInputRequest(step, target) }
    },
  )

  const completed: JsonObject[] = []
  let snapshot: JsonObject | undefined
  const { documentRevision, ...instance } = target
  let boundDocument = documentRevision
  let acted = false
  for (const step of requests) {
    let request = step.request
    const action = request.action === "observe" ? "snapshot" : request.action
    let waitOutcome: JsonObject | undefined
    try {
      // A delayed navigation can begin after a click's sampling window.
      // Follow it for verification, without relaxing the next input's guard.
      const mutates = browserRequestMutates(request)
      if (documentRevision !== undefined && "target" in request) {
        if (mutates && boundDocument === undefined)
          throw new BrowserControlError(
            "browser_target_changed",
            "The new document could not be identified. Inspect it before further input.",
          )
        request = {
          ...request,
          target:
            (!mutates && acted) || boundDocument === undefined
              ? instance
              : { ...instance, documentRevision: boundDocument },
        }
      }
      if (request.action === "navigate" && step.refreshSource) {
        // Earlier input may have navigated or redirected. Keep the original
        // tab instance even when resolving the new source URL.
        const current = await client.resolve(target.tabId)
        if (
          current.target.tabId !== target.tabId ||
          current.target.webContentsId !== target.webContentsId ||
          current.target.instanceId !== target.instanceId
        )
          throw new BrowserControlError(
            "browser_target_changed",
            "The batch's original tab was replaced.",
          )
        request = { ...request, fromUrl: current.url }
      }
      const receipt = await client.request(request)
      const data = browserModelResult(receipt)
      if (mutates && data.dispatched !== false) acted = true
      // Only the mutation's own receipt can identify its successor. Never
      // adopt the page that happens to be present after an intervening wait.
      if (
        mutates &&
        (request.action === "navigate" || data.effect === "navigated")
      ) {
        const next = receipt.target
        boundDocument =
          isJsonObject(next) &&
          next.tabId === target.tabId &&
          next.instanceId === target.instanceId &&
          next.webContentsId === target.webContentsId &&
          typeof next.documentRevision === "number" &&
          Number.isSafeInteger(next.documentRevision) &&
          next.documentRevision >= 0
            ? next.documentRevision
            : undefined
      }
      if (request.action === "wait" && data.matched !== true) {
        if (data.matched !== false || data.timedOut !== true)
          throw new Error("Missing browser wait result.")
        waitOutcome = data
        throw new BrowserControlError(
          "browser_wait_timeout",
          "The batch wait timed out before its condition matched.",
        )
      }
      if (action === "snapshot") {
        const { nodes: _nodes, ...observed } = data
        snapshot = observed
        completed.push({ action })
      } else {
        completed.push({
          ...data,
          action,
          ...(data.dispatched === false
            ? { noEffect: true, effect: data.effect ?? "none" }
            : {}),
        })
      }
    } catch (cause) {
      const failure = browserToolFailure(
        signal?.aborted &&
          cause === signal.reason &&
          !(cause instanceof BrowserControlError)
          ? new BrowserControlError(
              "browser_cancelled",
              "The turn stopped before the next batch step.",
            )
          : cause,
      )
      const output = {
        tabId: target.tabId,
        completedSteps: completed.length,
        steps: completed,
        failedStep: {
          ...waitOutcome,
          action,
          code: failure.code,
          message: failure.message,
        },
      }
      return {
        ...failure,
        output,
        content: browserDataText(
          "browser-action-result",
          JSON.stringify(output),
        ),
      }
    }
  }
  return {
    ok: true,
    output: {
      target,
      completedSteps: completed.length,
      steps: completed,
      ...(snapshot ? { snapshot } : {}),
    },
  }
}
