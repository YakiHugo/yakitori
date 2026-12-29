import type {
  AnswerQuestionRequest,
  PendingElicitation,
} from "../protocol/interactions.ts"

export type {
  AnswerQuestionRequest,
  PendingElicitation,
} from "../protocol/interactions.ts"

import { createHash, randomUUID } from "node:crypto"
import type {
  ElicitRequest,
  ElicitResult,
  JsonSchemaType,
} from "@modelcontextprotocol/client"
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/client/validators/ajv"
import type { ThreadStore } from "../core/thread-store.ts"
import { createUserInput } from "../core/user-input.ts"
import { parseUserQuestions } from "../protocol/user-interaction.ts"
import type { ApplicationResult } from "./application-result.ts"
import type { ServerHandlers } from "./session-handler-contract.ts"
import type {
  ApiAdmitInputResponse,
  ApiSteerInputResponse,
} from "./protocol.ts"

export class UserInteractionError extends Error {}

export function createElicitationBroker(
  notifyChanged?: (
    sessionId: string,
    request: PendingElicitation,
    pending: boolean,
  ) => void,
) {
  const pending = new Map<
    string,
    {
      sessionId: string
      request: PendingElicitation
      finish(result: ElicitResult): void
      validate(content: unknown): void
    }
  >()
  return {
    request(
      sessionId: string,
      serverName: string,
      params: ElicitRequest["params"],
      signal: AbortSignal,
      turn?: PendingElicitation["turn"],
    ): Promise<ElicitResult> {
      signal.throwIfAborted()
      const requestId = randomUUID()
      const validator =
        params.mode === "url"
          ? undefined
          : new AjvJsonSchemaValidator().getValidator(
              params.requestedSchema as JsonSchemaType,
            )
      return new Promise((resolve) => {
        const finish = (result: ElicitResult) => {
          if (!pending.delete(requestId)) return
          signal.removeEventListener("abort", cancel)
          resolve(result)
          notifyChanged?.(sessionId, request, false)
        }
        const cancel = () => finish({ action: "cancel" })
        const request = {
          requestId,
          serverName,
          params,
          ...(turn === undefined ? {} : { turn }),
        }
        pending.set(requestId, {
          sessionId,
          request,
          finish,
          validate(content) {
            const result = validator?.(content)
            if (result !== undefined && !result.valid)
              throw new UserInteractionError(
                result.errorMessage ?? "Invalid form response.",
              )
          },
        })
        signal.addEventListener("abort", cancel, { once: true })
        if (signal.aborted) cancel()
        else notifyChanged?.(sessionId, request, true)
      })
    },
    list(sessionId: string): readonly PendingElicitation[] {
      return [...pending.values()]
        .filter((entry) => entry.sessionId === sessionId)
        .map((entry) => entry.request)
    },
    resolve(sessionId: string, requestId: string, result: ElicitResult): void {
      const entry = pending.get(requestId)
      if (entry === undefined || entry.sessionId !== sessionId)
        throw new UserInteractionError(
          "This request is no longer waiting for an answer.",
        )
      if (result.action === "accept") entry.validate(result.content ?? {})
      entry.finish(result)
    },
    cancelSession(sessionId: string): void {
      for (const entry of pending.values())
        if (entry.sessionId === sessionId) entry.finish({ action: "cancel" })
    },
    close(): void {
      for (const entry of pending.values()) entry.finish({ action: "cancel" })
    },
  }
}

export type ElicitationBroker = ReturnType<typeof createElicitationBroker>

export function createSessionInteractions(
  store: ThreadStore,
  handlers: Pick<ServerHandlers, "admitQuestionAnswer">,
  elicitations: ElicitationBroker,
) {
  return {
    elicitations,
    async answer(
      request: AnswerQuestionRequest,
    ): Promise<
      ApplicationResult<ApiAdmitInputResponse | ApiSteerInputResponse>
    > {
      const stored = await store.readThread(request.sessionId)
      const completed = stored?.rollout.find(
        ({ threadId, item }) =>
          threadId === request.sessionId &&
          item.type === "item_completed" &&
          "toolCallId" in item.item &&
          item.item.toolCallId === request.toolCallId &&
          item.item.name === "request_user_input_async" &&
          item.item.error === undefined,
      )?.item
      const questions =
        completed?.type === "item_completed" && "output" in completed.item
          ? parseUserQuestions(completed.item.output)
          : undefined
      if (
        stored === undefined ||
        completed?.type !== "item_completed" ||
        questions === undefined
      )
        throw new UserInteractionError(
          "The question request was not found in this conversation.",
        )
      if (
        request.answers.length !== questions.questions.length ||
        request.answers.some(
          (answer) => typeof answer !== "string" || answer.trim() === "",
        )
      )
        throw new UserInteractionError(
          "Answer each question before submitting.",
        )
      // A typed question response retains one delivery identity across reconnect
      // and restart; ordinary composer sends remain separate human inputs.
      return handlers.admitQuestionAnswer({
        sessionId: request.sessionId,
        questionOrigin: {
          rolloutId: stored.metadata.rolloutId,
          turnId: completed.turnId,
        },
        requestId: `question_${createHash("sha256").update(request.toolCallId).digest("hex")}`,
        role: "user",
        content: createUserInput(
          questions.questions
            .map(
              (question, index) =>
                `${question.title}\n${request.answers[index]}`,
            )
            .join("\n\n"),
        ),
        metadata: {
          userQuestionId: request.toolCallId,
          userQuestionAnswers: request.answers,
        },
      })
    },
  }
}

export type SessionInteractions = ReturnType<typeof createSessionInteractions>
