import { HostedToolCell } from "./components/cells/hosted-tool-cell.tsx"
import { SourceCode } from "./components/source-code.tsx"
import type { ComponentType, ReactNode } from "react"
import type { ExecutionEntry } from "./execution-view.ts"
import type { ToolPresentation } from "./tool-presentation.ts"

export type SlotContexts = {
  entry: Readonly<{ entry: ExecutionEntry }>
  tool_detail: Readonly<{
    entry: Extract<ExecutionEntry, { kind: "tool" }>
    presentation: ToolPresentation
  }>
  turn_activity: Readonly<{
    turnId: string
    entries: readonly ExecutionEntry[]
    active: boolean
  }>
}
export type SlotName = keyof SlotContexts
export type PresenterProps<Name extends SlotName> = Readonly<{
  context: SlotContexts[Name] & Readonly<{ engineId?: string }>
  fallback: ReactNode
}>
export type Presenter<Name extends SlotName> = Readonly<{
  id: string
  entryKind?: Name extends "entry" ? ExecutionEntry["kind"] : never
  matches(context: PresenterProps<Name>["context"]): boolean
  before?: ComponentType<PresenterProps<Name>>
  replace?: ComponentType<PresenterProps<Name>>
  after?: ComponentType<PresenterProps<Name>>
}>

export type TranscriptPresenterRegistry = Readonly<{
  [Name in SlotName]?: readonly Presenter<Name>[]
}>

// Register independent provider and engine presenters here. The application
// supplies this registry to all transcript slots, including observed sessions.
export const transcriptPresenterRegistry: TranscriptPresenterRegistry = {
  entry: [
    {
      id: "hosted-code",
      entryKind: "hosted_tool",
      matches: ({ entry }) =>
        entry.kind === "hosted_tool" && entry.tool.sourceCode !== undefined,
      replace: ({ context: { entry }, fallback }) =>
        entry.kind !== "hosted_tool" || entry.tool.sourceCode === undefined ? (
          fallback
        ) : (
          <HostedToolCell
            entry={entry}
            code={
              <SourceCode
                code={entry.tool.sourceCode}
                path="hosted.py"
                className="mt-2 max-h-64 overflow-auto"
              />
            }
          />
        ),
    },
  ],
}
