import type { ThreadMetadata } from "../core/rollout.ts"
import { coversDeletion, isDeleteScope } from "../protocol/session-delete.ts"
import { sideChatsByParent } from "./session-dto.ts"
import type { SessionEventCoordinator } from "./session-event-coordinator.ts"
import type {
  ServerHandlers,
  ThreadServerHandlerOptions,
} from "./session-handler-contract.ts"
import {
  applySessionCreateDefaults,
  fail,
  notFound,
  ok,
  requireReadSessionRequest,
  requireRecord,
  requireSessionId,
  requireString,
} from "./session-request-validation.ts"
import { isUserSession } from "./session-navigation.ts"
import { conflict, invalidInput } from "./thread-handler-errors.ts"

function requireSideSource(source: ThreadMetadata) {
  if (!isUserSession(source))
    throw invalidInput(
      "Side conversations require a user session as their source.",
    )
}

export function createSideSessionHandlers(
  options: ThreadServerHandlerOptions,
  coordinator: SessionEventCoordinator,
): Pick<
  ServerHandlers,
  | "sideAnchor"
  | "forkSide"
  | "listSideChats"
  | "promoteSession"
  | "deleteSession"
> {
  const { queuedItems, reporter } = coordinator
  async function ownerOf(sessionId: string) {
    const metadata = await options.store.readThreadMetadata(sessionId)
    if (!metadata)
      throw notFound(`Session ${sessionId} was not found.`, { sessionId })
    return metadata.placement === "side"
      ? (metadata.parentThreadId ?? sessionId)
      : sessionId
  }

  // Fork, promotion and deletion order membership changes under the root lock.
  // A queued operation must recheck ownership after another one promotes its source.
  async function withOwner<T>(
    id: string,
    work: (owner: string) => Promise<T>,
  ): Promise<T> {
    const owner = await ownerOf(id)
    return queuedItems.withLock(owner, async () => {
      if (owner !== (await ownerOf(id)))
        throw conflict("Side chat ownership changed. Retry the operation.")
      return work(owner)
    })
  }

  async function discard(id: string) {
    await (options.discardThread?.(id) ?? options.manager.discardThread(id))
    queuedItems.deleteSession(id)
    options.goals?.clear(id)
    options.eventHub?.resetSession(id)
    coordinator.forgetWatermark(id)
  }

  return {
    async sideAnchor(input) {
      try {
        const { sessionId } = requireReadSessionRequest(input)
        const summary = await options.store.readThreadSummary(sessionId)
        if (!summary)
          throw notFound(`Session ${sessionId} was not found.`, { sessionId })
        requireSideSource(summary)
        return ok({
          rolloutId: summary.rolloutId,
          throughSeq: Math.max(
            summary.placement === "side"
              ? (summary.inheritedThroughSeq ?? 0)
              : 0,
            summary.latestCompletionSeq ?? 0,
          ),
        })
      } catch (error) {
        return fail(error, reporter, "side-chat-anchor")
      }
    },
    async forkSide(input) {
      try {
        const record = requireRecord(input, "Expected a side chat draft.")
        const threadId = requireSessionId(record.draftId, "draftId")
        const sourceId =
          record.sourceSessionId === undefined
            ? undefined
            : requireSessionId(record.sourceSessionId, "sourceSessionId")
        if ((sourceId === undefined) !== (record.anchor === undefined))
          throw invalidInput(
            "A conversation source and its frozen anchor must be supplied together.",
          )
        if (sourceId !== undefined) {
          if (sourceId === threadId)
            throw invalidInput("Draft and source IDs must differ.")
          const anchor = requireRecord(
            record.anchor,
            "Expected a frozen source anchor.",
          )
          const rolloutId = requireString(anchor.rolloutId, "rolloutId")
          const throughSeq = anchor.throughSeq
          if (
            typeof throughSeq !== "number" ||
            !Number.isSafeInteger(throughSeq) ||
            throughSeq < 0
          )
            throw invalidInput("Invalid side chat sequence.")
          // An acknowledged creation may be retried after promotion and removal
          // of the original source. The durable draft receipt belongs to the child.
          const existing = await options.store.readThreadMetadata(threadId)
          const lockTarget = existing ? threadId : sourceId
          return await withOwner(lockTarget, async (owner) => {
            if (!existing) {
              const source = await options.store.readThreadMetadata(sourceId)
              if (!source)
                throw notFound("The source conversation no longer exists.")
              requireSideSource(source)
            }
            const thread = await options.manager.createSideThread({
              threadId,
              source: { threadId: sourceId, rolloutId, throughSeq },
            })
            options.notifySidebarChanged?.(owner)
            return ok({ sessionId: thread.id })
          })
        }
        const projectId =
          record.projectId === undefined
            ? undefined
            : requireString(record.projectId, "projectId")
        if (projectId && !(await options.projectStore?.readProject(projectId)))
          throw invalidInput("projectId must name an existing project.")
        const defaults = await applySessionCreateDefaults(
          {
            ...(record.cwd === undefined
              ? {}
              : { workingDirectory: requireString(record.cwd, "cwd") }),
            ...(projectId === undefined ? {} : { projectId }),
          },
          options.sessionDefaults,
        )
        const thread = await queuedItems.withLock(threadId, () =>
          options.manager.createSideThread({ threadId, ...defaults }),
        )
        return ok({ sessionId: thread.id })
      } catch (error) {
        return fail(error, reporter, "fork-side-chat")
      }
    },
    async listSideChats(input) {
      try {
        const { sessionId } = requireReadSessionRequest(input)
        const owner = await ownerOf(sessionId)
        const groups = await sideChatsByParent(options, [owner])
        return ok({ sideChats: groups.get(owner) ?? [] })
      } catch (error) {
        return fail(error, reporter, "list-side-chats")
      }
    },
    async promoteSession(input) {
      try {
        const { sessionId } = requireReadSessionRequest(input)
        await withOwner(sessionId, async (owner) => {
          if (owner === sessionId)
            await options.manager.promoteSideThread(sessionId)
          else
            await queuedItems.withLock(sessionId, () =>
              options.manager.promoteSideThread(sessionId),
            )
          options.notifySidebarChanged?.(owner)
          options.notifySidebarChanged?.(sessionId)
        })
        return ok({ sessionId })
      } catch (error) {
        return fail(error, reporter, "promote-side-chat")
      }
    },
    async deleteSession(input) {
      try {
        const { sessionId } = requireReadSessionRequest(input)
        const { scope } = requireRecord(input, "Invalid delete request.")
        if (scope !== undefined && !isDeleteScope(scope))
          throw invalidInput("Invalid delete scope.")
        await withOwner(sessionId, async (owner) => {
          const side = owner !== sessionId
          const sideChatIds = side
            ? []
            : (await options.store.listSideThreadSummaries([owner])).map(
                (child) => child.id,
              )
          const targets = [...sideChatIds, sessionId]
          // Hold the child locks as well so a newly started turn can't be
          // discovered halfway through deleting the family.
          const locks = side ? targets : sideChatIds
          const remove = async (index: number): Promise<void> => {
            const id = locks[index]
            if (id) return queuedItems.withLock(id, () => remove(index + 1))
            if (
              scope &&
              !coversDeletion(scope, {
                ...(side ? { parentSessionId: owner } : {}),
                sideChatIds,
                runningIds: targets.filter(
                  (target) => options.manager.getThread(target)?.activeTurnId,
                ),
              })
            )
              throw conflict(
                "Conversation activity or side chats changed. Review and retry deletion.",
              )
            for (const target of targets) await discard(target)
          }
          await remove(0)
          if (side) options.notifySidebarChanged?.(owner)
        })
        return ok({ sessionId })
      } catch (error) {
        return fail(error, reporter, "delete-session")
      }
    },
  }
}
