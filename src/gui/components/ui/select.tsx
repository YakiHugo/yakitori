import {
  Content,
  Group,
  Icon,
  Item,
  ItemIndicator,
  ItemText,
  Label,
  Portal,
  Root,
  ScrollDownButton,
  ScrollUpButton,
  Trigger,
  Value,
  Viewport,
} from "@radix-ui/react-select"
import { Check, ChevronDown, ChevronUp } from "lucide-react"
import { type ComponentProps, type ReactNode, useState } from "react"
import { cn } from "../../lib/utils.ts"
import { ScrollArea } from "./scroll-area.tsx"
import "./select.css"

type SelectOption<T extends string | number> = Readonly<{
  value: T
  label: string
  disabled?: boolean
  group?: Readonly<{ id: string; label: string }>
}>

type SelectProps<T extends string | number> = Omit<
  ComponentProps<typeof Trigger>,
  "value" | "onChange" | "children"
> & {
  value: T | undefined
  options: readonly SelectOption<T>[]
  onValueChange(value: T): void
  placeholder?: string
  required?: boolean
  size?: "default" | "sm"
  variant?: "outline" | "ghost"
  triggerContent?: ReactNode
  maxVisibleOptions?: number
  action?: Readonly<{ label: string; icon: ReactNode; onSelect(): void }>
  optionDetails?: (option: SelectOption<T>) => Readonly<{
    icon: ReactNode
    description?: string
  }>
}

export function Select<T extends string | number>({
  value,
  options,
  onValueChange,
  placeholder = "Choose…",
  required,
  disabled,
  name,
  className,
  size = "default",
  variant = "outline",
  triggerContent,
  maxVisibleOptions,
  action,
  optionDetails,
  ...props
}: SelectProps<T>) {
  const [trigger, setTrigger] = useState<HTMLButtonElement | null>(null)
  // Prefix values so an explicit empty choice (e.g. "No project") remains selectable.
  const selected = options.find((option) => option.value === value)
  const grouped = new Map<
    string,
    { label: string; options: SelectOption<T>[] }
  >()
  for (const option of options) {
    if (option.group === undefined) continue
    const group = grouped.get(option.group.id)
    if (group !== undefined) group.options.push(option)
    else
      grouped.set(option.group.id, {
        label: option.group.label,
        options: [option],
      })
  }
  const renderOption = (option: SelectOption<T>) => {
    const details = optionDetails?.(option)
    return (
      <Item
        key={option.value}
        value={`value:${option.value}`}
        disabled={option.disabled}
        title={maxVisibleOptions ? option.label : undefined}
        aria-description={details?.description}
        data-detailed={details ? "" : undefined}
        className="ui-select-item"
      >
        {details ? (
          <>
            <span className="ui-select-item-icon">{details.icon}</span>
            <span className="ui-select-item-copy">
              <ItemText>{option.label}</ItemText>
              {details.description ? (
                <span aria-hidden="true" className="ui-select-item-description">
                  {details.description}
                </span>
              ) : null}
            </span>
          </>
        ) : (
          <ItemText>{option.label}</ItemText>
        )}
        <ItemIndicator className="ui-select-indicator">
          <Check size={14} />
        </ItemIndicator>
      </Item>
    )
  }
  const scrollOptions = !!action || maxVisibleOptions !== undefined
  const items = options.map((option) => {
    if (option.group === undefined) return renderOption(option)
    const group = grouped.get(option.group.id)
    return group?.options[0] === option ? (
      <Group key={`group:${option.group.id}`}>
        <Label className="px-2 py-1 text-xs text-muted-foreground">
          {group.label}
        </Label>
        {group.options.map(renderOption)}
      </Group>
    ) : null
  })
  return (
    <Root
      value={selected ? `value:${selected.value}` : ""}
      onValueChange={(next) => {
        // Radix also runs typeahead on a closed trigger. Only navigate from
        // the open menu, never when typing an engine name on the trigger.
        if (next === "action") {
          if (trigger?.ariaExpanded === "true") action?.onSelect()
          return
        }
        const option = options.find((entry) => `value:${entry.value}` === next)
        if (option) onValueChange(option.value)
      }}
      disabled={disabled}
      required={required}
      name={name}
    >
      <Trigger
        ref={setTrigger}
        data-slot="select-trigger"
        data-size={size}
        data-variant={variant}
        className={cn("ui-select-trigger", className)}
        {...props}
      >
        {triggerContent ?? (
          <>
            <Value placeholder={placeholder} />
            <Icon asChild>
              <ChevronDown
                aria-hidden="true"
                size={14}
                className="ui-select-chevron"
              />
            </Icon>
          </>
        )}
      </Trigger>
      {/* Keep the popup inside a native dialog's top layer when used in one. */}
      <Portal container={trigger?.closest("dialog") ?? undefined}>
        <Content
          className="ui-select-content"
          data-detailed={optionDetails ? "" : undefined}
          data-action={action ? "" : undefined}
          position="popper"
          align={optionDetails ? "start" : undefined}
          sideOffset={6}
          collisionPadding={8}
          onEscapeKeyDown={(event) => event.stopPropagation()}
          onKeyDown={(event) => {
            // An option can synchronously focus the composer. Don't let the
            // same Enter insert a paragraph and submit the draft there.
            if (event.key === "Enter") event.preventDefault()
          }}
        >
          <ScrollUpButton className="ui-select-scroll">
            <ChevronUp size={14} />
          </ScrollUpButton>
          <Viewport
            className={cn(
              "ui-select-viewport",
              scrollOptions && "flex flex-col",
            )}
          >
            {scrollOptions ? (
              <ScrollArea
                type="auto"
                className="flex min-h-0 flex-col"
                viewportClassName="overscroll-contain"
                style={{
                  maxHeight:
                    maxVisibleOptions &&
                    `calc(${maxVisibleOptions} * var(--ui-select-row-height))`,
                }}
              >
                {items}
              </ScrollArea>
            ) : (
              items
            )}
            {action && (
              <div className="ui-select-action">
                <Item value="action" className="ui-select-item gap-2">
                  {action.icon}
                  <ItemText>{action.label}</ItemText>
                </Item>
              </div>
            )}
          </Viewport>
          <ScrollDownButton className="ui-select-scroll">
            <ChevronDown size={14} />
          </ScrollDownButton>
        </Content>
      </Portal>
    </Root>
  )
}
