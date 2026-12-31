import packageJson from "../../../package.json" with { type: "json" }
import {
  type AppRpcClient,
  type AppRpcClientOptions,
  createAppRpcClient as createSharedAppRpcClient,
} from "../../shared/rpc-client.ts"

export {
  ApiRequestError,
  type AppRpcClient,
  type AppRpcClientOptions,
  createWebSocketTransport,
  type RpcTransport,
  type RpcTransportCloseInfo,
  rpcUrl,
  type SessionStream,
  type SessionStreamHandlers,
  type SessionStreamSnapshot,
} from "../../shared/rpc-client.ts"

// One client per API origin: the store asks for the client on every action so
// tests can substitute a fake between runs without resetting module state.
const clients = new Map<string, AppRpcClient>()

export function getAppRpcClient(apiBase: string): AppRpcClient {
  const existing = clients.get(apiBase)
  if (existing !== undefined) return existing
  // The settings dashboard reads server/diagnostics on this same connection.
  const client = createAppRpcClient({ apiBase, experimentalApi: true })
  clients.set(apiBase, client)
  return client
}

export function createAppRpcClient(options: AppRpcClientOptions): AppRpcClient {
  return createSharedAppRpcClient({
    version: packageJson.version,
    clientName: "yakitori-gui",
    ...options,
  })
}
