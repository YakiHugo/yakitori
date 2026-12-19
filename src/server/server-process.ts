import type { YakitoriApplicationOptions } from "./application-options.ts"
import {
  type DesktopActivity,
  isDesktopActivity,
} from "../protocol/desktop-activity.ts"
import type {
  ServerControlRequest,
  ServerControlResponse,
} from "../protocol/server-control.ts"
import {
  createYakitoriApplication,
  type YakitoriApplication,
} from "./application.ts"
import { createDesktopBrowserClient } from "./desktop-browser.ts"
import {
  consoleOperationalFailureReporter,
  type OperationalFailureReporter,
  reportOperationalFailure,
} from "./operational-errors.ts"
import { createRequestGate } from "./request-gate.ts"
import { createServerControlMessageHandler } from "./server-control-handler.ts"
import {
  beginHttpServerShutdown,
  createShutdownController,
  drainAdmittedRequestsAndTurns,
  type HttpServerShutdown,
  shutdownHttpApplication,
} from "./shutdown.ts"

export type YakitoriServerProcessInput = Readonly<{
  host: string
  port: number
  application: YakitoriApplicationOptions
  desktopBrowserIpc?: boolean
  onListening: (url: string, application: YakitoriApplication) => void
  reportOperationalFailure?: OperationalFailureReporter
}>

// Owns the process-wide server lifecycle. Both the standalone server and the
// packaged Electron sidecar use this path so control IPC and shutdown cannot
// drift between entry points.
export async function runYakitoriServerProcess(
  input: YakitoriServerProcessInput,
): Promise<void> {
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
  const browserClient =
    !input.application.desktopBrowser && process.send && input.desktopBrowserIpc
      ? createDesktopBrowserClient()
      : undefined
  let quitting: DesktopActivity | "drain" | undefined
  const application = await createYakitoriApplication({
    // Both desktop entry points have an IPC parent and use stdout for startup.
    ...(process.send
      ? {
          onProjectionProgress: (processed: number) =>
            console.log(`yakitori-projection-progress ${processed}`),
        }
      : {}),
    ...input.application,
    ...(process.send && input.desktopBrowserIpc
      ? {
          onDesktopActivity(activity: DesktopActivity) {
            if (quitting) interruptOnQuit(activity, quitting)
            if (process.connected) void sendControlMessage(activity, reporter)
          },
        }
      : {}),
    ...(browserClient ? { desktopBrowser: browserClient } : {}),
    reportOperationalFailure: reporter,
  }).catch((cause: unknown) => {
    browserClient?.close()
    throw cause
  })
  const requestGate = createRequestGate()
  const server = application.createHttpServer({ requestGate })
  let httpShutdown: HttpServerShutdown | undefined
  const handleMessage = createServerControlMessageHandler({
    requestGate,
    handleRequest: (request) =>
      handleServerControlRequest(application, request),
    sendResponse: (response) => sendControlMessage(response, reporter),
    reportOperationalFailure: reporter,
  })

  function sendControlMessage(
    response: ServerControlResponse | DesktopActivity,
    responseReporter: OperationalFailureReporter,
  ): Promise<void> {
    return new Promise((resolve) => {
      if (process.send === undefined) {
        reportOperationalFailure(responseReporter, {
          component: "server-control",
          operation: "send-response",
          cause: new Error("Control IPC disconnected before response."),
        })
        resolve()
        return
      }
      try {
        process.send(response, (error) => {
          if (error !== null) {
            reportOperationalFailure(responseReporter, {
              component: "server-control",
              operation: "send-response",
              cause: error,
            })
          }
          resolve()
        })
      } catch (error) {
        reportOperationalFailure(responseReporter, {
          component: "server-control",
          operation: "send-response",
          cause: error,
        })
        resolve()
      }
    })
  }
  // A file discard dialog can outlive the turn the user agreed to stop.
  // Drain newer work, except approvals with no remaining window to answer.
  function interruptOnQuit(
    activity: DesktopActivity,
    confirmed: DesktopActivity | "drain",
  ) {
    for (const task of activity.tasks) {
      if (task.external) continue
      if (
        !task.waiting &&
        (confirmed === "drain" ||
          !confirmed.tasks.some(
            (previous) =>
              !previous.external &&
              previous.sessionId === task.sessionId &&
              previous.turnId === task.turnId,
          ))
      )
        continue
      void application.threadManager
        .getThread(task.sessionId)
        ?.interruptTurn(task.turnId, "Desktop quit")
        .catch((cause: unknown) => {
          reportOperationalFailure(reporter, {
            component: "server-lifecycle",
            operation: "interrupt-on-quit",
            cause,
            sessionId: task.sessionId,
          })
        })
    }
  }
  const turnsToDrain = () => application.threadManager.runningTurnCount
  const shutdown = createShutdownController({
    runningTurnCount: turnsToDrain,
    subscribeRunningTurnCount: (listener) =>
      application.threadManager.subscribeRunningTurnCount(listener),
    beginShutdown: () => {
      requestGate.close()
      httpShutdown ??= beginHttpServerShutdown(server)
    },
    shutdown: async () => {
      const requestsClean = await drainAdmittedRequestsAndTurns({
        drainRequests: requestGate.shutdown(),
        runningTurnCount: turnsToDrain,
        subscribeRunningTurnCount: (listener) =>
          application.threadManager.subscribeRunningTurnCount(listener),
        onTimeout: (step) => {
          reportOperationalFailure(reporter, {
            component: "server-lifecycle",
            operation: `timeout-${step}`,
            cause: new Error(`Shutdown step ${step} timed out.`),
          })
        },
      })
      application.threadManager.beginShutdown()
      const resourcesClean = await shutdownHttpApplication({
        server,
        ...(httpShutdown === undefined ? {} : { httpShutdown }),
        closeApplication: () => application.close(),
        onTimeout: (step) => {
          reportOperationalFailure(reporter, {
            component: "server-lifecycle",
            operation: `timeout-${step}`,
            cause: new Error(`Shutdown step ${step} timed out.`),
          })
        },
      })
      return requestsClean && resourcesClean
    },
    forceShutdown: () => {
      requestGate.close()
      httpShutdown ??= beginHttpServerShutdown(server)
      httpShutdown.forceClose()
      process.exit(1)
    },
    reportOperationalFailure: reporter,
  })
  const onSignal = (): void => shutdown.requestShutdown()
  const onMessage = (message: unknown) => {
    if (
      input.desktopBrowserIpc &&
      message &&
      typeof message === "object" &&
      "type" in message &&
      message.type === "desktop_stop" &&
      "confirmed" in message &&
      (message.confirmed === "drain" || isDesktopActivity(message.confirmed))
    ) {
      if (shutdown.phase !== "running") return
      quitting = message.confirmed
      requestGate.close()
      void application.beginDesktopShutdown().catch((cause: unknown) => {
        reportOperationalFailure(reporter, {
          component: "server-lifecycle",
          operation: "desktop-shutdown",
          cause,
        })
      })
      interruptOnQuit(application.desktopActivity(), quitting)
      shutdown.requestShutdown()
    } else handleMessage(message)
  }

  process.on("message", onMessage)
  process.on("disconnect", onSignal)
  process.on("SIGINT", onSignal)
  process.on("SIGTERM", onSignal)

  try {
    const url = await listen(server, input.host, input.port)
    input.onListening(url, application)
    void application.probeUserShellEnv().catch((error: unknown) => {
      reportOperationalFailure(reporter, {
        component: "user-shell-env",
        operation: "probe",
        cause: error,
      })
    })
    const result = await shutdown.termination
    browserClient?.close()
    process.exit(result.clean ? 0 : 1)
  } catch (error) {
    browserClient?.close()
    try {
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
  } finally {
    process.off("message", onMessage)
    process.off("disconnect", onSignal)
    process.off("SIGINT", onSignal)
    process.off("SIGTERM", onSignal)
  }
}

export async function handleServerControlRequest(
  application: Pick<
    YakitoriApplication,
    "rolloutAssets" | "resolveSessionRolloutId"
  > &
    Partial<
      Pick<YakitoriApplication, "releaseDraftRolloutAssets" | "desktopActivity">
    >,
  request: ServerControlRequest,
): Promise<ServerControlResponse> {
  try {
    if (request.type === "read_desktop_activity") {
      if (!application.desktopActivity)
        throw new Error("Desktop activity unavailable.")
      return {
        requestId: request.requestId,
        ok: true,
        activity: application.desktopActivity(),
      }
    }
    if (
      request.type === "import_attachment_paths" ||
      request.type === "import_attachment_bytes"
    ) {
      const importToRollout = (rolloutId: string) =>
        request.type === "import_attachment_paths"
          ? application.rolloutAssets.importAttachmentPaths(
              rolloutId,
              request.ownerId,
              request.paths,
            )
          : application.rolloutAssets.importAttachmentBytes(
              rolloutId,
              request.ownerId,
              request.items,
            )
      if (request.rolloutId !== undefined) {
        const attachments = await importToRollout(request.rolloutId)
        return { requestId: request.requestId, ok: true, attachments }
      }
      if (request.sessionId === undefined)
        throw new Error("Attachment import requires a target.")
      const rolloutId = await application.resolveSessionRolloutId(
        request.sessionId,
      )
      if (rolloutId === undefined) {
        throw new Error(`Session ${request.sessionId} was not found.`)
      }
      const attachments = await importToRollout(rolloutId)
      return { requestId: request.requestId, ok: true, attachments }
    }
    await application.rolloutAssets.discardDraftAttachments(request.attachments)
    application.releaseDraftRolloutAssets?.(
      request.attachments.flatMap((attachment) =>
        "url" in attachment.file ? [] : [attachment.file.rolloutId],
      ),
    )
    return { requestId: request.requestId, ok: true }
  } catch (error) {
    return {
      requestId: request.requestId,
      ok: false,
      error:
        error instanceof Error ? error.message : "Attachment import failed.",
    }
  }
}

function isLoopbackHost(host: string): boolean {
  if (host === "localhost" || host === "::1" || host === "[::1]") return true
  // IPv4 loopback is the whole 127.0.0.0/8 block.
  const parts = host.split(".")
  return (
    parts.length === 4 &&
    parts[0] === "127" &&
    parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)
  )
}

function listen(
  server: ReturnType<YakitoriApplication["createHttpServer"]>,
  host: string,
  port: number,
): Promise<string> {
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
