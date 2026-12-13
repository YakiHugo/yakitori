import type { ContextExcerpt } from "../protocol/input-context.ts"
import type { VisualizationAddress } from "../protocol/visualization.ts"
import {
  readThreadScopeValue,
  useThreadScopeState,
  writeThreadScopeValue,
} from "./store/thread-scope-store.ts"

type Scope = Readonly<{
  apiBase: string
  threadId: string
  sessionId: string | undefined
  rolloutId?: string | undefined
}>

export type VisualizationSelection = VisualizationAddress &
  Readonly<{
    apiBase: string
    threadId: string
    title: string
    messageId: string
    modelContent: string
    revision: number
    multiple: boolean
  }>

type Candidates = Readonly<{
  items: readonly VisualizationSelection[]
  selected: VisualizationSelection | undefined
}>

const empty: Candidates = { items: [], selected: undefined }

// A restored card is not a draft. Only interactions in this pane can offer
// a selection, and replacing a session's history invalidates its candidates.
function scopeKey({ apiBase, sessionId, rolloutId }: Scope) {
  return JSON.stringify(["visualization", apiBase, sessionId, rolloutId])
}

function without(
  current: Candidates,
  item: VisualizationSelection,
): Candidates {
  return {
    items: current.items.filter((entry) => entry !== item),
    selected: current.selected === item ? undefined : current.selected,
  }
}

export function offerVisualizationSelection(
  input: VisualizationSelection,
): void {
  const key = scopeKey(input)
  const current = readThreadScopeValue(input.threadId, key, empty)
  const previous = current.items.find((item) => item.id === input.id)
  if (previous && previous.revision >= input.revision) return
  if (!input.modelContent.trim()) {
    if (previous)
      writeThreadScopeValue(input.threadId, key, without(current, previous))
    return
  }
  let selected = current.selected
  if (!previous)
    selected = !input.multiple && !current.items.length ? input : undefined
  else if (selected === previous) selected = input
  const items = previous
    ? current.items.map((item) => (item === previous ? input : item))
    : [...current.items, input]
  writeThreadScopeValue(input.threadId, key, { items, selected })
}

// Another pane may have changed this card while the draft was open.
// Discard the outdated offer without attaching the other pane's choice.
export function reconcileVisualizationSelection(
  scope: Scope,
  id: string,
  confirmed?: Readonly<{ revision: number; modelContent: string }>,
) {
  const key = scopeKey(scope)
  const current = readThreadScopeValue(scope.threadId, key, empty)
  const previous = current.items.find((item) => item.id === id)
  if (
    previous &&
    (!confirmed ||
      (previous.revision < confirmed.revision &&
        previous.modelContent !== confirmed.modelContent))
  )
    writeThreadScopeValue(scope.threadId, key, without(current, previous))
}

export function useVisualizationSelection(scope: Scope) {
  const [state, setState] = useThreadScopeState(
    scope.threadId,
    scopeKey(scope),
    empty,
  )
  return {
    ...state,
    toggle(item: VisualizationSelection) {
      setState((current) =>
        current.items.includes(item)
          ? {
              ...current,
              selected: current.selected === item ? undefined : item,
            }
          : current,
      )
    },
    remove(item: VisualizationSelection) {
      setState((current) => without(current, item))
    },
  }
}

export function isCurrentVisualizationSelection(
  scope: Scope,
  item: VisualizationSelection,
): boolean {
  return (
    readThreadScopeValue(scope.threadId, scopeKey(scope), empty).selected ===
    item
  )
}

export function consumeVisualizationSelection(
  item: VisualizationSelection,
): void {
  const key = scopeKey(item)
  const current = readThreadScopeValue(item.threadId, key, empty)
  // An acknowledgement may arrive after the next edit.
  if (current.selected === item)
    writeThreadScopeValue(item.threadId, key, without(current, item))
}

export function selectionReferences(
  excerpts: readonly ContextExcerpt[],
  item: VisualizationSelection | undefined,
): readonly ContextExcerpt[] | undefined {
  if (!item) return excerpts.length ? excerpts : undefined
  return [
    // A failed send restores its frozen references. A new choice replaces
    // the same card's snapshot, preserving any user-annotated quote.
    ...excerpts.filter(
      (excerpt) =>
        !excerpt.id.startsWith(`${item.id}:`) || !!excerpt.comment?.trim(),
    ),
    {
      id: `${item.id}:${item.revision}`,
      text: item.modelContent,
      source: {
        kind: "message",
        label: item.title,
        messageId: item.messageId,
        sessionId: item.sessionId,
      },
    },
  ]
}
