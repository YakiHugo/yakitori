import {
  FileText,
  Folder,
  Globe,
  type LucideIcon,
  MessageCircle,
  MessageSquare,
  Package,
  Terminal,
} from "lucide-react"
import { createElement, useLayoutEffect, useRef } from "react"
import type { ApiSkillSummary } from "../../protocol/application.ts"
import type { Message } from "../i18n/messages.ts"
import { useTranslation } from "../i18n/use-translation.ts"

export type ComposerCommand = Readonly<{
  name: string
  description: string
  label?: string
  icon?: LucideIcon
  completeOnly?: boolean
  requiresSession?: boolean
  allowWhileBusy?: boolean
  blocksAttachments?: string
}>

export type ComposerSuggestionSection =
  | "Add"
  | "Commands"
  | "Side chats"
  | "Skills"
  | "Conversations"
  | "Tabs"
  | "Files and folders"

export type ComposerSuggestion =
  | (ComposerCommand & { kind: "command" })
  | Readonly<{
      kind: "action"
      id: string
      name: string
      description: string
      ariaLabel?: string
      shortcut?: string
      icon: LucideIcon
      disabled?: boolean
      onSelect(): void
    }>
  | Readonly<{
      kind: "side_chat"
      name: string
      description: string
      sessionId: string
      running: boolean
      open: boolean
    }>
  | Readonly<{
      kind: "skill"
      name: string
      description: string
      skill: ApiSkillSummary
    }>
  | Readonly<{
      kind: "session"
      name: string
      description: string
      sessionId: string
      engineLabel: string
    }>
  | Readonly<{
      kind: "browser_tab"
      name: string
      description: string
      tabId: string
      url?: string | undefined
    }>
  | Readonly<{
      kind: "file"
      name: string
      description: string
      file: Readonly<{ name: string; path: string; kind?: "file" | "folder" }>
    }>

function suggestionKey(item: ComposerSuggestion): string {
  switch (item.kind) {
    case "action":
      return `action:${item.id}`
    case "command":
      return `command:${item.name}`
    case "side_chat":
      return `side_chat:${item.sessionId}`
    case "skill":
      return `skill:${item.skill.path}`
    case "session":
      return `session:${item.sessionId}`
    case "browser_tab":
      return `browser_tab:${item.tabId}`
    case "file":
      return `file:${item.file.path}`
  }
}

function suggestionSection(item: ComposerSuggestion): ComposerSuggestionSection {
  switch (item.kind) {
    case "action":
      return "Add"
    case "command":
      return "Commands"
    case "side_chat":
      return "Side chats"
    case "skill":
      return "Skills"
    case "session":
      return "Conversations"
    case "browser_tab":
      return "Tabs"
    case "file":
      return "Files and folders"
  }
}

export function isSuggestionDisabled(item: ComposerSuggestion): boolean {
  return item.kind === "action" && item.disabled === true
}

function skillDisplayName(name: string): string {
  return name
    .split("-")
    .map((word) => word.slice(0, 1).toUpperCase() + word.slice(1))
    .join(" ")
}

function suggestionIcon(item: ComposerSuggestion): {
  icon: LucideIcon
  toneClass?: string
} {
  switch (item.kind) {
    case "action":
      return { icon: item.icon }
    case "command":
      return { icon: item.icon ?? Terminal }
    case "side_chat":
      return {
        icon: MessageSquare,
        toneClass: "text-violet-600 dark:text-violet-300",
      }
    case "skill":
      return { icon: Package, toneClass: "text-blue-600 dark:text-blue-300" }
    case "session":
      return { icon: MessageCircle }
    case "browser_tab":
      return {
        icon: Globe,
        toneClass: "text-emerald-600 dark:text-emerald-300",
      }
    case "file":
      return { icon: item.file.kind === "folder" ? Folder : FileText }
  }
}

export function ComposerSuggestions({
  id,
  items,
  activeIndex,
  listLabel,
  showHeaders = true,
  trailingHint,
  error,
  emptyLabel,
  onHighlight,
  onPick,
}: Readonly<{
  id: string
  items: readonly ComposerSuggestion[]
  activeIndex: number
  listLabel:
    | "Add context"
    | "Context"
    | "Files and folders"
    | "Skills"
    | "Slash commands"
  showHeaders?: boolean
  trailingHint?: Readonly<{ section: Message; text: string }> | undefined
  error: string | undefined
  emptyLabel?: string | undefined
  onHighlight(index: number): void
  onPick(item: ComposerSuggestion): void
}>) {
  const { t } = useTranslation()
  const listRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const list = listRef.current
    const option = list?.querySelector<HTMLElement>(
      `[id="${id}-${activeIndex}"]`,
    )
    if (!list || !option) return
    if (option.offsetTop < list.scrollTop) list.scrollTop = option.offsetTop
    else if (
      option.offsetTop + option.offsetHeight >
      list.scrollTop + list.clientHeight
    ) {
      list.scrollTop =
        option.offsetTop + option.offsetHeight - list.clientHeight
    }
  }, [activeIndex, id])

  const defaultHeader: Message =
    listLabel === "Slash commands"
      ? "Commands"
      : listLabel === "Context" || listLabel === "Add context"
        ? "Add"
        : listLabel

  return (
    <div
      ref={listRef}
      id={id}
      role="listbox"
      aria-label={t(listLabel)}
      className="composer-suggestions overflow-y-auto p-2 text-[14px]"
    >
      {showHeaders && items.length === 0 && !trailingHint ? (
        <div
          className={`pb-1.5 text-[13px] text-muted-foreground/75 ${listLabel === "Skills" ? "sticky top-0 z-10 -mx-2 bg-popover px-3 pt-2" : "px-2 pt-1"}`}
        >
          {t(defaultHeader)}
        </div>
      ) : null}
      {items.map((item, index) => {
        const section = suggestionSection(item)
        const previousItem = index > 0 ? items[index - 1] : undefined
        const previousSection = previousItem
          ? suggestionSection(previousItem)
          : undefined
        const showSectionHeader = showHeaders && section !== previousSection
        const disabled = isSuggestionDisabled(item)
        const selected = !disabled && index === activeIndex
        const { icon, toneClass } = suggestionIcon(item)
        const titleText =
          item.kind === "skill"
            ? `${item.description}\n${item.skill.path}`
            : item.kind === "file"
              ? item.file.path
              : item.kind === "side_chat" || item.kind === "session"
                ? `${item.name} (${item.sessionId})`
                : item.kind === "browser_tab"
                  ? (item.url ?? item.name)
                  : item.description
        return (
          <div key={suggestionKey(item)}>
            {showSectionHeader ? (
              <div
                className={`px-2 pb-1.5 text-[12.5px] font-medium text-muted-foreground/75 ${
                  index === 0 ? "pt-1" : "pt-2.5"
                } ${
                  listLabel === "Skills" && index === 0
                    ? "sticky top-0 z-10 -mx-2 bg-popover px-3 pt-2"
                    : ""
                }`}
              >
                {t(section)}
              </div>
            ) : null}
            <button
              id={`${id}-${index}`}
              type="button"
              role="option"
              tabIndex={-1}
              disabled={disabled}
              aria-label={
                item.kind === "action" ? item.ariaLabel : undefined
              }
              aria-selected={selected}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                if (!disabled) onPick(item)
              }}
              onMouseEnter={() => {
                if (!disabled) onHighlight(index)
              }}
              title={titleText}
              className={`flex w-full items-center gap-2 rounded-xl px-2 py-1.5 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                selected
                  ? "bg-foreground/[0.06] text-foreground"
                  : "text-foreground/75 hover:bg-foreground/[0.04]"
              }`}
            >
              <span
                aria-hidden="true"
                className={`grid size-4 shrink-0 place-items-center ${
                  toneClass ??
                  (selected ? "text-foreground" : "text-foreground/65")
                }`}
              >
                {createElement(icon, { className: "size-[14px]" })}
              </span>
              <span className="flex min-w-0 flex-1 items-baseline gap-2">
                <span
                  className={`composer-suggestion-label max-w-[72%] shrink-0 truncate leading-5 ${selected ? "font-medium" : ""}`}
                >
                  {item.kind === "command"
                    ? (item.label ?? item.name)
                    : item.kind === "skill"
                      ? skillDisplayName(item.name)
                      : item.name}
                </span>
                {item.description ? (
                  <span className="composer-suggestion-description min-w-0 flex-1 truncate text-[13px] leading-5 text-muted-foreground">
                    {item.description}
                  </span>
                ) : null}
              </span>
              {item.kind === "action" && item.shortcut ? (
                <kbd className="shrink-0 rounded-md border border-border/80 bg-muted/60 px-1.5 py-0.5 font-sans text-[11px] leading-none text-muted-foreground">
                  {item.shortcut}
                </kbd>
              ) : item.kind === "side_chat" ? (
                <span className="inline-flex shrink-0 items-center gap-1.5 text-[11.5px] leading-5">
                  {item.running ? (
                    <span
                      aria-hidden="true"
                      className="size-1.5 rounded-full bg-emerald-500"
                    />
                  ) : null}
                  <span className="rounded-md bg-violet-500/12 px-1.5 py-0.5 text-violet-700 dark:text-violet-300">
                    {item.running
                      ? t("Running")
                      : item.open
                        ? t("Current side chat")
                        : t("Side chat")}
                  </span>
                </span>
              ) : item.kind === "skill" ? (
                <span className="min-w-[3.25rem] shrink-0 text-right text-[12px] leading-5 text-muted-foreground/75">
                  {item.skill.scope === "repo" ? t("Project") : t("Personal")}
                </span>
              ) : item.kind === "session" ? (
                <span className="shrink-0 rounded-md bg-muted px-1.5 py-0.5 text-[11.5px] leading-4 text-muted-foreground">
                  {item.engineLabel}
                </span>
              ) : item.kind === "browser_tab" ? (
                <span className="shrink-0 text-[12px] leading-5 text-muted-foreground/75">
                  {t("Browser")}
                </span>
              ) : null}
            </button>
          </div>
        )
      })}
      {trailingHint ? (
        <div>
          <div
            className={`px-2 pb-1 text-[12.5px] font-medium text-muted-foreground/75 ${
              items.length === 0 ? "pt-1" : "pt-2.5"
            }`}
          >
            {t(trailingHint.section)}
          </div>
          <p className="px-2 pb-1.5 text-[13px] text-muted-foreground/80">
            {trailingHint.text}
          </p>
        </div>
      ) : null}
      {items.length === 0 && !trailingHint ? (
        <p className="px-3 py-4 text-sm text-muted-foreground">
          {error ?? emptyLabel ?? t("No matching commands or skills")}
        </p>
      ) : null}
      {error && items.length > 0 ? (
        <p role="status" className="px-3 py-2 text-xs text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  )
}
