import type { RpcMethodDefinition } from "./method-types.ts"
import { applicationMethods } from "./application-methods.ts"
import { assetRpcMethods } from "./asset-methods.ts"
import { browserTakeoverMethod } from "./browser-methods.ts"
import { chatGPTMethods } from "./chatgpt-methods.ts"
import { computerMethods } from "./computer-methods.ts"
import { engineMethods } from "./engine-methods.ts"
import { interactionMethods } from "./interaction-methods.ts"
import { mcpMethods } from "./mcp-methods.ts"
import { providerMethods } from "./provider-methods.ts"
import { weixinMethods } from "./weixin-methods.ts"
import { workspaceRpcMethods } from "./workspace-methods.ts"

export const rpcMethods: readonly RpcMethodDefinition[] = [
  ...engineMethods,
  ...interactionMethods,
  ...mcpMethods,
  ...providerMethods,
  ...chatGPTMethods,
  ...weixinMethods,
  ...assetRpcMethods,
  ...workspaceRpcMethods,
  ...computerMethods,
  browserTakeoverMethod,
  ...applicationMethods,
]
