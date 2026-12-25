import { create } from "zustand"

export type QuestionDraft =
  | string
  | Readonly<{
      choice: string | null
      custom: string
      notes: ReadonlyMap<string, string>
    }>

// Both submission and turn-end recovery use only the active answer. Switching
// choices keeps the other drafts local without having to parse answer text.
export function questionAnswerText(draft: QuestionDraft): string {
  if (typeof draft === "string") return draft
  if (draft.choice === null) return draft.custom
  const note = draft.notes.get(draft.choice)?.trim()
  return note ? `${draft.choice} · ${note}` : draft.choice
}

type Delivery = Readonly<{
  status: "sending" | "received" | "unconfirmed"
  answers: readonly string[]
}>

// Like ordinary input recovery, this outbox lives for the renderer lifetime.
// Keep answers across navigation/reconnect until a durable question reply is seen.
const useOutbox = create<ReadonlyMap<string, Delivery>>(() => new Map())

function key(apiBase: string, sessionId: string, questionId: string): string {
  return JSON.stringify([apiBase, sessionId, questionId])
}

export function useQuestionDelivery(
  apiBase: string,
  sessionId: string | undefined,
  questionId: string,
): Delivery | undefined {
  const id = sessionId && key(apiBase, sessionId, questionId)
  return useOutbox((entries) => (id ? entries.get(id) : undefined))
}

export const questionAnswerMemory = {
  read(
    apiBase: string,
    sessionId: string,
    questionId: string,
  ): readonly string[] | undefined {
    return useOutbox.getState().get(key(apiBase, sessionId, questionId))
      ?.answers
  },
  reserve(
    apiBase: string,
    sessionId: string,
    questionId: string,
    answers: readonly string[],
  ) {
    const id = key(apiBase, sessionId, questionId)
    const previous = useOutbox.getState().get(id)
    if (previous && previous.status !== "unconfirmed") return
    const attempt: Delivery = {
      status: "sending",
      answers: previous?.answers ?? answers.slice(),
    }
    useOutbox.setState((entries) => new Map(entries).set(id, attempt), true)
    return {
      answers: attempt.answers,
      settle(status: "received" | "unconfirmed" | "rejected"): boolean {
        // A durable reply can arrive before the RPC finishes.
        const entries = useOutbox.getState()
        if (entries.get(id) !== attempt) return false
        const next = new Map(entries)
        if (status === "rejected") next.delete(id)
        else next.set(id, { ...attempt, status })
        useOutbox.setState(next, true)
        return true
      },
    }
  },
  acknowledge(apiBase: string, sessionId: string, questionId: string): void {
    const entries = new Map(useOutbox.getState())
    if (entries.delete(key(apiBase, sessionId, questionId)))
      useOutbox.setState(entries, true)
  },
  clear(): void {
    useOutbox.setState(new Map(), true)
  },
}
