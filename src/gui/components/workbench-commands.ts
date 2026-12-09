import { Archive, ChartPie, MessageSquarePlus, Pencil, Pin } from "lucide-react"
import type { SidebarChange } from "../../protocol/sidebar.ts"
import { type InputDraft, inputContentText } from "../../protocol/user-input.ts"
import type { Message, Translate } from "../i18n/messages.ts"
import { useUiOverlayStore } from "../store/renderer-stores.ts"
import {
  type SideChatOrigin,
  useWorkspaceStore,
} from "../store/workspace-store.ts"
import type { ComposerCommand } from "./composer-suggestions.tsx"

const WORKBENCH_COMMANDS = [
  {
    name: "/usage",
    label: "Usage",
    description: "Open usage and billing",
    icon: ChartPie,
  },
  {
    name: "/side",
    label: "Side",
    description: "Start a side chat",
    icon: MessageSquarePlus,
  },
  {
    name: "/archive",
    label: "Archive",
    description: "Archive this conversation",
    icon: Archive,
    requiresSession: true,
  },
  {
    name: "/pin",
    label: "Pin",
    description: "Pin or unpin this conversation",
    icon: Pin,
    requiresSession: true,
  },
  {
    name: "/rename",
    label: "Rename",
    description: "Rename this conversation",
    icon: Pencil,
    requiresSession: true,
  },
] as const satisfies readonly (ComposerCommand & { description: Message })[]

export function workbenchCommands(
  t: Translate,
  {
    hideSessionCommands = false,
    completeSide = false,
  }: {
    hideSessionCommands?: boolean
    completeSide?: boolean
  } = {},
): ComposerCommand[] {
  return WORKBENCH_COMMANDS.flatMap((command) => {
    if (hideSessionCommands && "requiresSession" in command) return []
    return [
      {
        name: command.name,
        label: command.label,
        icon: command.icon,
        description: t(command.description),
        completeOnly: completeSide && command.name === "/side",
        allowWhileBusy: true,
      },
    ]
  })
}

export function submitWorkbenchCommand(
  draft: InputDraft,
  context: {
    hasExcerpts: boolean
    sessionId: string | undefined
    sectionId?: string | null | undefined
    sideChat?:
      | { sourceSessionId: string | undefined; origin: SideChatOrigin }
      | undefined
    rename(): void
    changeSidebar?: ((change: SidebarChange) => Promise<boolean>) | undefined
    clearDraft(): void
    isCurrentDraft(): boolean
    onMissingSession?: () => void
  },
): boolean {
  if (draft.attachments.length || context.hasExcerpts) return false
  const text = inputContentText(draft)
  const name = /^\/side(?:\s|$)/.test(text) ? "/side" : text
  const command = WORKBENCH_COMMANDS.find((command) => command.name === name)
  if (!command) return false

  const { sessionId, sideChat, clearDraft } = context
  if ("requiresSession" in command && sessionId === undefined) {
    if (!context.onMissingSession) return false
    context.onMissingSession()
    return true
  }

  switch (command.name) {
    case "/usage":
      useUiOverlayStore.getState().openSettings("subscriptions")
      break
    case "/side": {
      if (!sideChat) return false
      const question = text.slice(command.name.length).trim()
      useWorkspaceStore.getState().addTab("chat", sideChat.sourceSessionId, {
        ...sideChat.origin,
        ...(question ? { question } : {}),
      })
      break
    }
    case "/rename":
      context.rename()
      break
    case "/archive":
    case "/pin":
      if (sessionId !== undefined && context.changeSidebar) {
        void context
          .changeSidebar({
            type: "session",
            sessionId,
            ...(command.name === "/archive"
              ? { archived: true }
              : {
                  sectionId: context.sectionId === "pinned" ? null : "pinned",
                }),
          })
          .then((changed) => {
            if (changed && context.isCurrentDraft()) clearDraft()
          })
      }
      return true
  }
  clearDraft()
  return true
}
