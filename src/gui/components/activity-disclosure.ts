import { createContext, useContext } from "react"
import type { ActivityBatchEntry } from "../conversation-activity.ts"
import { useThreadScopeState } from "../store/thread-scope-store.ts"
import { useConversationScope } from "./conversation-scope.tsx"

function itemId(entry: ActivityBatchEntry) {
  return entry.kind === "tool" ? entry.execution.itemId : entry.itemId
}

// A single row has no group trigger. Its last explicit toggle determines
// whether its details stay visible when more rows arrive.
export const SingleActivityToggle = createContext<
  ((open: boolean) => void) | undefined
>(undefined)

export function useActivityBatchDisclosure(
  entries: readonly [ActivityBatchEntry, ...ActivityBatchEntry[]],
) {
  const { threadId, focusItemId } = useConversationScope()
  const [choices, setChoices] = useThreadScopeState<
    ReadonlyMap<string, boolean>
  >(threadId, `activity-batches:${entries[0].turnId}`, () => new Map())
  // Loading an earlier page can change the first row. A choice follows the
  // item it was made on, even when the surrounding batch is rebuilt.
  const anchor = entries.find((entry) => choices.has(itemId(entry)))
  const choice = anchor && choices.get(itemId(anchor))
  const focused =
    focusItemId !== undefined &&
    entries.some((entry) => itemId(entry) === focusItemId)
  const grouped = entries.length > 1
  return {
    grouped,
    open: !grouped || (choice ?? focused),
    explicitlyClosed: choice === false,
    onOpenChange(open: boolean) {
      setChoices((previous) => {
        const next = new Map(previous)
        for (const entry of entries) next.delete(itemId(entry))
        next.set(itemId(anchor ?? entries[0]), open)
        return next
      })
    },
  }
}

export function useActivityDetail(entry: ActivityBatchEntry) {
  const { threadId, focusItemId } = useConversationScope()
  const toggleSingle = useContext(SingleActivityToggle)
  const id = itemId(entry)
  const [choice, setChoice] = useThreadScopeState<boolean | undefined>(
    threadId,
    `activity-detail:${id}`,
    undefined,
  )
  const problem =
    entry.kind === "tool" &&
    (entry.state === "failed" || entry.state === "interrupted")
  return {
    open: choice ?? (problem || id === focusItemId),
    onOpenChange(open: boolean) {
      setChoice(open)
      toggleSingle?.(open)
    },
  }
}
