import type { Server } from "node:http"
import packageJson from "../../package.json" with { type: "json" }
import { CURRENT_RPC_PROTOCOL_VERSION } from "../protocol/rpc-methods.ts"
import type { RpcTransport } from "../shared/rpc-client.ts"
import {
  type ApplicationMessageProcessor,
  createYakitoriApplication,
  type YakitoriApplication,
} from "./application.ts"
import type { YakitoriApplicationOptions } from "./application-options.ts"
import { isLoopbackHost } from "./cors.ts"
import {
  consoleOperationalFailureReporter,
  type OperationalFailureReporter,
  reportOperationalFailure,
} from "./operational-errors.ts"
import { createRequestGate, type RequestGate } from "./request-gate.ts"
import {
  clearPersistedServerState,
  type ServerOwnerKind,
  writePersistedServerState,
} from "./server-state.ts"
import {
  beginHttpServerShutdown,
  drainAdmittedRequestsAndTurns,
  type HttpServerShutdown,
  shutdownHttpApplication,
} from "./shutdown.ts"

const DEFAULT_HOST_DRAIN_TIMEOUT_MS = 10_000

export type HttpServerHostInput = Readonly<{
  host: string
  port: number
  application: YakitoriApplicationOptions
  publishState?: boolean
  owner?: ServerOwnerKind
  reportOperationalFailure?: OperationalFailureReporter
}>

export type HttpServerHost = Readonly<{
  readonly application: YakitoriApplication
  readonly server: Server
  readonly requestGate: RequestGate
  readonly url: string
  readonly instanceId: string
  readonly statePublished: boolean
  beginShutdown(): Promise<void>
  close(
    options?: Readonly<{
      readonly timeoutMs?: number
      readonly interruptActiveTurns?: boolean
      readonly interruptReason?: string
    }>,
  ): Promise<boolean>
  forceClose(): void
}>

export type InProcessServerHostInput = Readonly<{
  application: YakitoriApplicationOptions
  reportOperationalFailure?: OperationalFailureReporter
}>

export type InProcessServerHost = Readonly<{
  readonly application: YakitoriApplication
  readonly requestGate: RequestGate
  readonly instanceId: string
  readonly rpc: ApplicationMessageProcessor
  openTransport(): RpcTransport
  close(
    options?: Readonly<{
      readonly timeoutMs?: number
      readonly interruptActiveTurns?: boolean
      readonly interruptReason?: string
    }>,
  ): Promise<boolean>
}>

export async function createHttpServerHost(
  input: HttpServerHostInput,
): Promise<HttpServerHost> {
  // Codex refuses to start a non-loopback websocket listener without auth
  // (transport/auth.rs). Yakitori has no auth mechanism, so the invariant
  // becomes an outright startup refusal.
  if (!isLoopbackHost(input.host)) {
    throw new Error(
      `Refusing to bind the Yakitori server to non-loopback host "${input.host}": the server has no authentication mechanism and must bind a loopback address.`,
    )
  }
  const reporter =
    input.reportOperationalFailure ?? consoleOperationalFailureReporter
  const publishState = input.publishState ?? true
  const owner: ServerOwnerKind = input.owner ?? "serve"
  const application = await createYakitoriApplication({
    lockMode: publishState ? "starting" : "private",
    ...input.application,
    reportOperationalFailure: reporter,
  })
  const requestGate = createRequestGate()
  const server = application.createHttpServer({ requestGate })
  let httpShutdown: HttpServerShutdown | undefined
  let statePublished = false
  let revoked = false
  let closePromise: Promise<boolean> | undefined

  const revokeDiscovery = async (): Promise<void> => {
    if (revoked) return
    revoked = true
    await Promise.allSettled([
      statePublished
        ? clearPersistedServerState(
            application.sessionStoreRoot,
            application.instanceId,
          )
        : Promise.resolve(),
      application.setRuntimeLockMode("draining"),
    ])
  }

  try {
    const url = await listen(server, input.host, input.port)
    if (publishState) {
      await writePersistedServerState(application.sessionStoreRoot, {
        schemaVersion: 1,
        instanceId: application.instanceId,
        pid: process.pid,
        startedAt: new Date().toISOString(),
        endpoint: url,
        protocolVersion: CURRENT_RPC_PROTOCOL_VERSION,
        serverVersion: packageJson.version,
        owner,
      })
      statePublished = true
      await application.setRuntimeLockMode("listening")
    }
    return {
      application,
      server,
      requestGate,
      url,
      instanceId: application.instanceId,
      get statePublished() {
        return statePublished
      },
      async beginShutdown() {
        requestGate.close()
        httpShutdown ??= beginHttpServerShutdown(server)
        await revokeDiscovery()
      },
      close(options = {}) {
        closePromise ??= (async () => {
          const timeoutMs = options.timeoutMs ?? DEFAULT_HOST_DRAIN_TIMEOUT_MS
          requestGate.close()
          httpShutdown ??= beginHttpServerShutdown(server)
          await revokeDiscovery()
          if (options.interruptActiveTurns) {
            await interruptRunningTurns(
              application,
              options.interruptReason ?? "Server shutdown",
              reporter,
            )
          }
          const requestsClean = await drainWithTurnTimeout({
            requestGate,
            application,
            timeoutMs,
            reporter,
            interruptOnTimeout: true,
          })
          application.threadManager.beginShutdown()
          const resourcesClean = await shutdownHttpApplication({
            server,
            ...(httpShutdown === undefined ? {} : { httpShutdown }),
            closeApplication: () => application.close(),
            timeoutMs,
            onTimeout: (step) => {
              reportOperationalFailure(reporter, {
                component: "server-lifecycle",
                operation: `timeout-${step}`,
                cause: new Error(`Shutdown step ${step} timed out.`),
              })
            },
          })
          return requestsClean && resourcesClean
        })()
        return closePromise
      },
      forceClose() {
        requestGate.close()
        httpShutdown ??= beginHttpServerShutdown(server)
        httpShutdown.forceClose()
        void revokeDiscovery()
      },
    }
  } catch (error) {
    try {
      await revokeDiscovery()
      if (server.listening) {
        await shutdownHttpApplication({
          server,
          closeApplication: () => application.close(),
        })
      } else {
        await application.close()
      }
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        "Yakitori server startup and cleanup both failed.",
        { cause: error },
      )
    }
    throw error
  }
}

export async function createInProcessServerHost(
  input: InProcessServerHostInput,
): Promise<InProcessServerHost> {
  const reporter =
    input.reportOperationalFailure ?? consoleOperationalFailureReporter
  const application = await createYakitoriApplication({
    lockMode: "private",
    registerWorkspaceProject: false,
    ...input.application,
    reportOperationalFailure: reporter,
  })
  const requestGate = createRequestGate()
  const rpc = application.createMessageProcessor({ requestGate })
  const openConnectionIds = new Set<number>()
  let closePromise: Promise<boolean> | undefined

  return {
    application,
    requestGate,
    instanceId: application.instanceId,
    rpc,
    openTransport(): RpcTransport {
      const handle = rpc.processor.openConnection()
      openConnectionIds.add(handle.id)
      let open = true
      const messageListeners = new Set<(text: string) => void>()
      const closeListeners = new Set<() => void>()
      handle.onMessage((text) => {
        if (!open) return
        for (const listener of messageListeners) listener(text)
      })
      return {
        get isOpen() {
          return open
        },
        send(text) {
          if (!open) throw new Error("In-process RPC transport is closed.")
          handle.send(text)
        },
        close() {
          if (!open) return
          open = false
          openConnectionIds.delete(handle.id)
          void rpc.processor.closeConnection(handle.id).catch(() => {})
          for (const listener of closeListeners) listener()
        },
        onOpen(listener) {
          queueMicrotask(() => {
            if (open) listener()
          })
        },
        onMessage(listener) {
          messageListeners.add(listener)
        },
        onError() {},
        onClose(listener) {
          closeListeners.add(() => listener())
        },
      }
    },
    close(options = {}) {
      closePromise ??= (async () => {
        const timeoutMs = options.timeoutMs ?? DEFAULT_HOST_DRAIN_TIMEOUT_MS
        requestGate.close()
        await application.setRuntimeLockMode("draining").catch(() => {})
        if (options.interruptActiveTurns) {
          await interruptRunningTurns(
            application,
            options.interruptReason ?? "CLI shutdown",
            reporter,
          )
        }
        const requestsClean = await drainWithTurnTimeout({
          requestGate,
          application,
          timeoutMs,
          reporter,
          interruptOnTimeout: true,
        })
        await Promise.allSettled(
          [...openConnectionIds].map((id) => rpc.processor.closeConnection(id)),
        )
        openConnectionIds.clear()
        rpc.dispose()
        application.threadManager.beginShutdown()
        await application.close()
        return requestsClean
      })()
      return closePromise
    },
  }
}

async function interruptRunningTurns(
  application: YakitoriApplication,
  reason: string,
  reporter: OperationalFailureReporter,
): Promise<void> {
  const activity = application.desktopActivity()
  await Promise.allSettled(
    activity.tasks
      .filter((task) => !task.external)
      .map((task) =>
        application.threadManager
          .getThread(task.sessionId)
          ?.interruptTurn(task.turnId, reason)
          .catch((cause: unknown) => {
            reportOperationalFailure(reporter, {
              component: "server-lifecycle",
              operation: "interrupt-active-turn",
              cause,
              sessionId: task.sessionId,
            })
          }),
      ),
  )
}

async function drainWithTurnTimeout(input: {
  readonly requestGate: RequestGate
  readonly application: YakitoriApplication
  readonly timeoutMs: number
  readonly reporter: OperationalFailureReporter
  readonly interruptOnTimeout: boolean
}): Promise<boolean> {
  const drainPromise = drainAdmittedRequestsAndTurns({
    drainRequests: input.requestGate.shutdown(),
    runningTurnCount: () => input.application.threadManager.runningTurnCount,
    subscribeRunningTurnCount: (listener) =>
      input.application.threadManager.subscribeRunningTurnCount(listener),
    timeoutMs: input.timeoutMs,
    onTimeout: (step) => {
      reportOperationalFailure(input.reporter, {
        component: "server-lifecycle",
        operation: `timeout-${step}`,
        cause: new Error(`Shutdown step ${step} timed out.`),
      })
    },
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  const outcome = await Promise.race([
    drainPromise.then((clean) => ({ kind: "done" as const, clean })),
    new Promise<{ kind: "timeout" }>((resolve) => {
      timer = setTimeout(() => resolve({ kind: "timeout" }), input.timeoutMs)
      timer.unref()
    }),
  ])
  clearTimeout(timer)
  if (outcome.kind === "done") return outcome.clean
  reportOperationalFailure(input.reporter, {
    component: "server-lifecycle",
    operation: "timeout-turn-drain",
    cause: new Error("Shutdown step turn-drain timed out."),
  })
  if (input.interruptOnTimeout) {
    await interruptRunningTurns(
      input.application,
      "Shutdown timeout",
      input.reporter,
    )
  }
  return false
}

function listen(server: Server, host: string, port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error): void => reject(error)
    server.once("error", onError)
    server.listen(port, host === "[::1]" ? "::1" : host, () => {
      server.off("error", onError)
      const address = server.address()
      if (address === null || typeof address === "string") {
        reject(new Error("Yakitori server did not bind a TCP address."))
        return
      }
      const urlHost =
        address.family === "IPv6" ? `[${address.address}]` : address.address
      resolve(`http://${urlHost}:${address.port}`)
    })
  })
}
