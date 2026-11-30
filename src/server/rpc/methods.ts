import type { RpcMethodDefinition } from "./method-types.ts"
import { applicationMethods } from "./application-methods.ts"
import { browserTakeoverMethod } from "./browser-methods.ts"
import { chatGPTMethods } from "./chatgpt-methods.ts"
import { computerMethods } from "./computer-methods.ts"
import { engineMethods } from "./engine-methods.ts"
import { interactionMethods } from "./interaction-methods.ts"
import { mcpMethods } from "./mcp-methods.ts"
import { providerMethods } from "./provider-methods.ts"
import { sideChatMethods } from "./side-chat-methods.ts"
import { workspaceRpcMethods } from "./workspace-methods.ts"

export const rpcMethods: readonly RpcMethodDefinition[] = [
  ...engineMethods,
  ...sideChatMethods,
  ...interactionMethods,
  ...mcpMethods,
  ...providerMethods,
  ...chatGPTMethods,
  ...workspaceRpcMethods,
  ...computerMethods,
  browserTakeoverMethod,
  ...applicationMethods,
]
