import {
  type DesktopActivity,
  isDesktopActivity,
} from "../protocol/desktop-activity.ts"
import type {
  ServerControlRequest,
  ServerControlResponse,
} from "../protocol/server-control.ts"
import type { YakitoriApplication } from "./application.ts"
import type { YakitoriApplicationOptions } from "./application-options.ts"
import { createDesktopBrowserClient } from "./desktop-browser.ts"
import {
  consoleOperationalFailureReporter,
  type OperationalFailureReporter,
  reportOperationalFailure,
} from "./operational-errors.ts"
import { createServerControlMessageHandler } from "./server-control-handler.ts"
import { createHttpServerHost } from "./server-host.ts"
import type { ServerOwnerKind } from "./server-state.ts"
import { createShutdownController } from "./shutdown.ts"

export type YakitoriServerProcessInput = Readonly<{
  host: string
  port: number
  application: YakitoriApplicationOptions
  desktopBrowserIpc?: boolean
  desktopControlIpc?: boolean
  publishState?: boolean
  owner?: ServerOwnerKind
  onListening: (url: string, application: YakitoriApplication) => void
  reportOperationalFailure?: OperationalFailureReporter
}>

// Owns the process-wide server lifecycle. Both the standalone server and the
// packaged Electron sidecar use this path so control IPC, state discovery, and
// shutdown cannot drift between entry points.
export async function runYakitoriServerProcess(
  input: YakitoriServerProcessInput,
): Promise<void> {
  const reporter =
    input.reportOperationalFailure ?? consoleOperationalFailureReporter
  const desktopControlIpc =
    Boolean(process.send) &&
    (input.desktopControlIpc ?? Boolean(input.desktopBrowserIpc))
  const browserClient =
    !input.application.desktopBrowser && process.send && input.desktopBrowserIpc
      ? createDesktopBrowserClient()
      : undefined
  let quitting: DesktopActivity | "drain" | undefined
  let host: Awaited<ReturnType<typeof createHttpServerHost>>
  try {
    host = await createHttpServerHost({
      host: input.host,
      port: input.port,
      ...(input.publishState === undefined
        ? {}
        : { publishState: input.publishState }),
      owner: input.owner ?? (desktopControlIpc ? "desktop" : "serve"),
      reportOperationalFailure: reporter,
      application: {
        // Only desktop parent spawns parse stdout projection progress lines.
        ...(desktopControlIpc
          ? {
              onProjectionProgress: (processed: number) =>
                console.log(`yakitori-projection-progress ${processed}`),
            }
          : {}),
        ...input.application,
        ...(desktopControlIpc
          ? {
              onDesktopActivity(activity: DesktopActivity) {
                if (quitting) interruptOnQuit(host.application, activity, quitting)
                if (process.connected)
                  void sendControlMessage(activity, reporter)
              },
            }
          : {}),
        ...(browserClient ? { desktopBrowser: browserClient } : {}),
      },
    })
  } catch (error) {
    browserClient?.close()
    throw error
  }

  const { application, requestGate } = host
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

  function interruptOnQuit(
    app: YakitoriApplication,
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
      void app.threadManager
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
    runningTurnCount: desktopControlIpc ? turnsToDrain : () => 0,
    subscribeRunningTurnCount: (listener) =>
      application.threadManager.subscribeRunningTurnCount(listener),
    beginShutdown: () => {
      void host.beginShutdown()
    },
    shutdown: () =>
      host.close({
        interruptActiveTurns: !desktopControlIpc,
        interruptReason: "Server shutdown",
      }),
    forceShutdown: () => {
      host.forceClose()
      process.exit(1)
    },
    reportOperationalFailure: reporter,
  })
  const onSignal = (): void => shutdown.requestShutdown()
  const onMessage = (message: unknown) => {
    if (
      desktopControlIpc &&
      message &&
      typeof message === "object" &&
      "type" in message &&
      message.type === "desktop_stop" &&
      "confirmed" in message &&
      (message.confirmed === "drain" || isDesktopActivity(message.confirmed))
    ) {
      if (shutdown.phase !== "running") return
      quitting = message.confirmed
      void host.beginShutdown()
      void application.beginDesktopShutdown().catch((cause: unknown) => {
        reportOperationalFailure(reporter, {
          component: "server-lifecycle",
          operation: "desktop-shutdown",
          cause,
        })
      })
      interruptOnQuit(application, application.desktopActivity(), quitting)
      shutdown.requestShutdown()
    } else handleMessage(message)
  }

  process.on("message", onMessage)
  process.on("disconnect", onSignal)
  process.on("SIGINT", onSignal)
  process.on("SIGTERM", onSignal)

  try {
    input.onListening(host.url, application)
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
