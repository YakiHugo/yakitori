import type { Session } from "../core/session.ts"
import type { ExecutionContext } from "../core/session-task.ts"
import { HookEvent } from "./extensions/hooks.ts"
import { envelope } from "./models/model-history.ts"
import type { TurnLoopOptions } from "./turn-loop-options.ts"
export function createTurnHooks(
  options: Pick<TurnLoopOptions, "hookRunner" | "sessionHookContext">,
) {
  let sessionHooksStarted = false
  let startHooksPromise: Promise<void> | undefined

  const ensureSessionHooks = (
    session: Session,
    execution: ExecutionContext,
    turnId: string,
    signal: AbortSignal,
  ): Promise<void> => {
    if (
      options.hookRunner === undefined ||
      options.sessionHookContext === undefined
    ) {
      return Promise.resolve()
    }
    if (sessionHooksStarted) return Promise.resolve()
    if (startHooksPromise !== undefined) return startHooksPromise
    const context = options.sessionHookContext
    const run = async () => {
      const events = [
        context.isSubagent ? HookEvent.SubagentStart : HookEvent.SessionStart,
      ]
      for (const event of events) {
        const outcome = await options.hookRunner?.run({
          event,
          payload: {
            session_id: context.sessionId,
            source: context.source,
          },
          cwd: context.workspaceRoot,
          signal,
        })
        if (outcome?.continue === false) {
          throw new Error(
            outcome.reason ?? `${event} hook blocked the Session.`,
          )
        }
        await recordHookContext(
          session,
          execution,
          turnId,
          outcome?.additionalContext ?? [],
        )
      }
      sessionHooksStarted = true
    }
    startHooksPromise = run().catch((error) => {
      startHooksPromise = undefined
      throw error
    })
    return startHooksPromise
  }

  const lifecycle = async () => {
    if (
      !sessionHooksStarted ||
      options.hookRunner === undefined ||
      options.sessionHookContext === undefined
    ) {
      return
    }
    const context = options.sessionHookContext
    const events = context.isSubagent ? [] : [HookEvent.SessionEnd]
    for (const event of events) {
      await options.hookRunner.run({
        event,
        payload: {
          session_id: context.sessionId,
          reason: "shutdown",
        },
        cwd: context.workspaceRoot,
      })
    }
  }
  return { ensureSessionHooks, lifecycle }
}
export async function recordHookContext(
  session: Session,
  execution: ExecutionContext,
  turnId: string,
  context: readonly string[],
): Promise<void> {
  const content = context.filter((entry) => entry.trim() !== "")
  if (content.length === 0) return
  await session.recordConversationItems(execution, [
    envelope(turnId, {
      role: "developer",
      content: [
        {
          type: "text",
          text: `<hook_context>\n${content.join("\n\n")}\n</hook_context>`,
        },
      ],
    }),
  ])
}
