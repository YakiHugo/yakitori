import {
  BrowserControlError,
  parseBrowserOwner,
} from "../../protocol/desktop-browser.ts"
import { isJsonObject } from "../../protocol/json.ts"
import { INTERNAL_ERROR, INVALID_PARAMS } from "./messages.ts"
import { type RpcMethodDefinition, RpcMethodError } from "./method-types.ts"

export const browserTakeoverMethod: RpcMethodDefinition = {
  method: "browser/takeover",
  shutdownContinuation: true,
  scope: () => undefined,
  async invoke(params, context) {
    if (
      !isJsonObject(params) ||
      Object.keys(params).length !== 2 ||
      typeof params.tabId !== "string" ||
      !/^[A-Za-z0-9_-]{1,256}$/.test(params.tabId)
    )
      throw new RpcMethodError(
        INVALID_PARAMS,
        "Select a workspace browser tab to take over.",
      )
    if (!context.browserControl)
      throw new RpcMethodError(
        INTERNAL_ERROR,
        "Browser control requires the desktop app.",
      )
    try {
      await context.browserControl.takeOver(
        params.tabId,
        parseBrowserOwner(params.expectedOwner),
      )
      return { result: {} }
    } catch (cause) {
      if (!(cause instanceof BrowserControlError)) throw cause
      if (cause.code === "invalid_arguments")
        throw new RpcMethodError(INVALID_PARAMS, cause.message)
      throw new RpcMethodError(INTERNAL_ERROR, cause.message, {
        code: cause.code,
      })
    }
  },
}
