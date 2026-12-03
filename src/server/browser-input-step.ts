import {
  BrowserControlError,
  type BrowserInputRequest,
  type BrowserTarget,
  parseBrowserInputRequest,
} from "../protocol/desktop-browser.ts"
import type { JsonObject } from "../protocol/events.ts"

export const browserInputActions = [
  "click",
  "hover",
  "type",
  "fill",
  "select",
  "press",
  "scroll",
]
export const browserInputFields = {
  ref: { type: "string" },
  x: { type: "number" },
  y: { type: "number" },
  deltaX: { type: "number" },
  deltaY: { type: "number" },
  button: { type: "string", enum: ["left", "middle", "right"] },
  clickCount: { type: "integer", enum: [1, 2] },
  text: { type: "string" },
  key: { type: "string" },
  modifiers: {
    type: "array",
    items: { type: "string", enum: ["Alt", "Control", "Meta", "Shift"] },
  },
  options: {
    type: "array",
    maxItems: 256,
    items: {
      type: "object",
      additionalProperties: false,
      minProperties: 1,
      maxProperties: 1,
      properties: {
        value: { type: "string" },
        label: { type: "string" },
        index: { type: "integer", minimum: 0 },
      },
    },
  },
} satisfies JsonObject

export function browserInputRequest(
  step: JsonObject,
  target: BrowserTarget,
): BrowserInputRequest {
  const { ref, ...input } = step
  if (
    !browserInputActions.includes(String(input.action)) ||
    ["target", "reference", "tabId", "returnSnapshot"].some((key) =>
      Object.hasOwn(input, key),
    )
  )
    throw new BrowserControlError(
      "invalid_arguments",
      "Provide one input action using a short ref or viewport coordinates.",
    )
  return parseBrowserInputRequest({
    ...input,
    target,
    ...(ref === undefined ? {} : { reference: ref }),
  })
}
