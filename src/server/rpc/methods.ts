import type { RpcMethodDefinition } from "./method-types.ts"
import { ConfigurationError } from "../config-errors.ts"
import { applicationMethods } from "./application-methods.ts"
import { assetRpcMethods } from "./asset-methods.ts"
import { browserTakeoverMethod } from "./browser-methods.ts"
import { chatGPTMethods } from "./chatgpt-methods.ts"
import { computerMethods } from "./computer-methods.ts"
import { engineMethods } from "./engine-methods.ts"
import { extensionsMethods } from "./extensions-methods.ts"
import { interactionMethods } from "./interaction-methods.ts"
import { mcpMethods } from "./mcp-methods.ts"
import { memoryMethods } from "./memory-methods.ts"
import { providerMethods } from "./provider-methods.ts"
import { speechRpcMethods } from "./speech-methods.ts"
import { weixinMethods } from "./weixin-methods.ts"
import { workspaceRpcMethods } from "./workspace-methods.ts"

export const rpcMethods: readonly RpcMethodDefinition[] = [
  {
    method: "automation/list",
    scope: () => ({ kind: "globalSharedRead", name: "config" }),
    async invoke(_params, { handlers }) {
      if (!handlers.automations)
        throw new ConfigurationError("Automations unavailable.")
      return { result: handlers.automations.read() }
    },
  },
  {
    method: "automation/change",
    scope: () => ({ kind: "global", name: "config" }),
    async invoke(params, { handlers }) {
      if (!handlers.automations)
        throw new ConfigurationError("Automations unavailable.")
      return { result: await handlers.automations.change(params) }
    },
  },
  ...engineMethods,
  ...interactionMethods,
  ...mcpMethods,
  ...memoryMethods,
  ...extensionsMethods,
  ...providerMethods,
  ...speechRpcMethods,
  ...chatGPTMethods,
  ...weixinMethods,
  ...assetRpcMethods,
  ...workspaceRpcMethods,
  ...computerMethods,
  browserTakeoverMethod,
  ...applicationMethods,
]
