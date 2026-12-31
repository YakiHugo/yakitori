import { createContext, type ReactNode, useContext } from "react"
import type { InputContent } from "../../protocol/user-input.ts"
import type { ExecutionEntry } from "../../shared/execution-view.ts"
import { useSessionStore } from "../store/renderer-stores.ts"
import { selectCurrentThreadId } from "../store/session-state.ts"

// A transcript's identity must never come from whichever other pane is selected.
// Containers own lifecycle and capabilities; message renderers share this scope.
export type ConversationCapabilities = Readonly<{
  editable: boolean
  supportsContextExcerpts: boolean
  historyOwnership: "canonical" | "observed"
}>

export type ConversationScope = {
  sessionId: string | undefined
  rolloutId?: string | undefined
  engineId?: string | undefined
  threadId: string
  apiBase: string
  workspaceRoot: string | undefined
  capabilities: ConversationCapabilities
  interactiveQuestions: boolean
  editBusy?: boolean
  renderTurnActions?(turnId: string): ReactNode
  onEditInput?(inputId: string, content: InputContent): Promise<void>
  renderApproval?(
    entry: Extract<ExecutionEntry, { kind: "permission" }>,
  ): ReactNode
  focusItemId?: string | undefined
  loadTurnActivity?(turnId: string): Promise<void>
}

export const ConversationScopeContext = createContext<
  ConversationScope | undefined
>(undefined)

export function useConversationScope(): ConversationScope {
  const override = useContext(ConversationScopeContext)
  const sessionId = useSessionStore((state) => state.selection.sessionId)
  const threadId = useSessionStore(selectCurrentThreadId)
  const apiBase = useSessionStore((state) => state.apiBase)
  const workspaceRoot = useSessionStore(
    (state) => state.execution.workingDirectory,
  )
  return (
    override ?? {
      sessionId,
      threadId,
      apiBase,
      workspaceRoot,
      capabilities: {
        editable: true,
        supportsContextExcerpts: true,
        historyOwnership: "canonical",
      },
      interactiveQuestions: true,
    }
  )
}
