import {
  BookOpen,
  Files,
  FileText,
  GitCompareArrows,
  Globe,
  MessageCirclePlus,
  Monitor,
  Plus,
  Target,
  Users,
} from "lucide-react"
import { lazy } from "react"
import type { Message, Translate } from "../i18n/messages.ts"
import { usePreferencesStore } from "../store/preferences-store.ts"
import type { WorkspaceTab, WorkspaceView } from "../store/workspace-store.ts"

export const developerPlugins = {
  files: {
    kind: "files",
    label: "Files",
    action: "Project files",
    icon: Files,
    Panel: lazy(async () => ({
      default: (await import("./workspace-file-tree.tsx")).WorkspaceFileTree,
    })),
    Editor: lazy(async () => ({
      default: (await import("./file-editor.tsx")).FileEditor,
    })),
    DiscardDialog: lazy(async () => ({
      default: (await import("./file-editor.tsx")).DiscardFileDialog,
    })),
  },
  changes: {
    kind: "changes",
    label: "Changes",
    action: "Git changes",
    icon: GitCompareArrows,
    Panel: lazy(async () => ({
      default: (await import("./workspace-changes.tsx")).WorkspaceChanges,
    })),
    Summary: lazy(async () => ({
      default: (await import("./workspace-git-summary.tsx")).WorkspaceGitSummary,
    })),
  },
} as const

export function useDeveloperPlugins() {
  return usePreferencesStore((state) => state.developerTools)
    ? developerPlugins
    : undefined
}

export const workspaceViews = {
  ...developerPlugins,
  browser: { label: "Browser", icon: Globe },
  computer: { label: "Computer", icon: Monitor },
  chat: { label: "Side chat", icon: MessageCirclePlus },
  agents: { label: "Subagents", icon: Users, nativeOnly: true },
} satisfies Record<
  WorkspaceView,
  {
    label: Message
    icon: typeof Files
    nativeOnly?: boolean
  }
>

export function workspaceTabPresentation(tab: WorkspaceTab, t: Translate) {
  if (tab.kind === "launcher") return { label: t("New tab"), icon: Plus }
  if (tab.kind === "goal") return { label: t("Goal"), icon: Target }
  if (tab.kind === "skill")
    return { label: tab.name, icon: BookOpen, title: tab.path }
  if (tab.kind === "config")
    return {
      label: tab.cwd
        ? `${tab.cwd.split("/").at(-1)}/config.toml`
        : "config.toml",
      icon: FileText,
      title: tab.cwd ?? t("User configuration"),
    }
  if (tab.kind === "file")
    return {
      label: tab.path.split("/").at(-1) ?? tab.path,
      icon: FileText,
      title: tab.path,
    }
  const { label, icon } = workspaceViews[tab.kind]
  return {
    label:
      tab.kind === "chat"
        ? (tab.title ??
          (tab.ordinal && tab.ordinal > 1
            ? t("Side chat {0}", tab.ordinal)
            : t(label)))
        : (tab.kind === "browser" && tab.title) || t(label),
    icon,
  }
}
