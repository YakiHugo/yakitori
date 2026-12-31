import { Check, ChevronRight, MoreHorizontal, X } from "lucide-react"
import {
  type ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react"
import { createPortal } from "react-dom"
import { isUnmodifiedEscape } from "../lib/escape-key.ts"

export function SidebarDialog({
  title,
  onClose,
  children,
  dismissible = true,
  dismissImmediately = false,
  showHeader = true,
  className,
}: Readonly<{
  title: string
  onClose(): void
  children: ReactNode
  dismissible?: boolean
  dismissImmediately?: boolean
  showHeader?: boolean
  className?: string
}>) {
  const ref = useRef<HTMLDialogElement>(null)
  const [closing, setClosing] = useState(false)
  const closeCallback = useRef(onClose)
  useLayoutEffect(() => {
    closeCallback.current = onClose
  }, [onClose])
  useEffect(() => {
    if (!closing) return
    const timer = window.setTimeout(
      () => closeCallback.current(),
      window.matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 100,
    )
    return () => window.clearTimeout(timer)
  }, [closing])
  const close = () => {
    if (!dismissible) return
    // Authentication cancellation cannot wait for a visual exit animation.
    if (dismissImmediately) closeCallback.current()
    else setClosing(true)
  }
  useEffect(() => {
    const previous = document.activeElement
    const dialog = ref.current
    dialog?.showModal()
    dialog?.querySelector<HTMLElement>("[data-autofocus]")?.focus()
    return () => {
      dialog?.close()
      if (previous instanceof HTMLElement && previous.isConnected)
        previous.focus()
    }
  }, [])
  return createPortal(
    <dialog
      ref={ref}
      aria-label={title}
      className={["sidebar-dialog", className].filter(Boolean).join(" ")}
      data-closing={closing}
      onCancel={(event) => {
        event.preventDefault()
        close()
      }}
      onKeyDown={(event) => {
        if (
          event.key !== "Escape" ||
          event.nativeEvent.isComposing ||
          event.nativeEvent.keyCode === 229
        )
          return
        const dismiss = isUnmodifiedEscape(event.nativeEvent)
        // Prevent the native dialog cancel action for held or modified Escape.
        event.preventDefault()
        event.stopPropagation()
        if (dismiss) close()
      }}
      onClick={(event) => {
        // Opening a native modal retargets the rest of a trigger double-click
        // to its backdrop. That repeated click must not dismiss the new dialog.
        if (event.target !== event.currentTarget || event.detail > 1) return
        const rect = event.currentTarget.getBoundingClientRect()
        if (
          event.clientX < rect.left ||
          event.clientX > rect.right ||
          event.clientY < rect.top ||
          event.clientY > rect.bottom
        )
          close()
      }}
    >
      {showHeader ? (
        <div className="mb-4 flex items-center justify-between gap-4">
          <h2 className="text-sm font-semibold">{title}</h2>
          <button
            type="button"
            aria-label="Close"
            disabled={!dismissible}
            className="sidebar-icon"
            onClick={close}
          >
            <X size={16} />
          </button>
        </div>
      ) : null}
      {children}
    </dialog>,
    document.body,
  )
}

type MenuAction = Readonly<{
  id?: string
  label: string
  icon?: ReactNode
  destructive?: boolean
  checked?: boolean
  disabled?: boolean
  separatorBefore?: boolean
  action(): void
}>
type MenuItem =
  | MenuAction
  | Readonly<{
      label: string
      icon?: ReactNode
      separatorBefore?: boolean
      items: readonly MenuAction[]
    }>

export function SidebarMenu({
  label,
  items,
  children,
  triggerContent,
  triggerClassName,
  triggerTitle,
  showTrigger = true,
}: Readonly<{
  label: string
  triggerContent?: ReactNode
  triggerClassName?: string
  triggerTitle?: string
  showTrigger?: boolean
  items: readonly MenuItem[]
  children: ReactNode
}>) {
  const owner = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const returnFocus = useRef<HTMLElement | null>(null)
  const [anchor, setAnchor] = useState<{ x: number; y: number }>()
  const [closing, setClosing] = useState(false)
  const [submenu, setSubmenu] = useState<{
    label: string
    trigger: HTMLButtonElement
    keyboard: boolean
  }>()
  const submenuItem = items.find((item) => item.label === submenu?.label)
  useLayoutEffect(() => {
    if (!submenu || (submenuItem && "items" in submenuItem)) return
    setSubmenu(undefined)
    if (document.activeElement === document.body) {
      const next =
        document.querySelector<HTMLButtonElement>(
          `[data-menu-owner="${owner}"] button`,
        ) ??
        trigger.current ??
        returnFocus.current
      next?.focus()
    }
  }, [owner, submenu, submenuItem])
  const close = (restoreFocus = true) => {
    setSubmenu(undefined)
    setClosing(true)
    if (restoreFocus) (trigger.current ?? returnFocus.current)?.focus()
  }
  useEffect(() => {
    if (!closing) return
    const timer = window.setTimeout(
      () => {
        setAnchor(undefined)
        setClosing(false)
      },
      window.matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 90,
    )
    return () => window.clearTimeout(timer)
  }, [closing])
  useEffect(() => {
    if (!anchor) return
    const belongsToMenu = (target: EventTarget | null) =>
      target instanceof Element &&
      target.closest<HTMLElement>("[data-menu-owner]")?.dataset.menuOwner ===
        owner
    const outside = (event: PointerEvent) => {
      if (
        !belongsToMenu(event.target) &&
        !(
          event.target instanceof Node &&
          trigger.current?.contains(event.target)
        )
      ) {
        setSubmenu(undefined)
        setClosing(true)
      }
    }
    const dismiss = (event: Event) => {
      if (belongsToMenu(event.target)) return
      setSubmenu(undefined)
      setClosing(true)
    }
    document.addEventListener("pointerdown", outside)
    window.addEventListener("resize", dismiss)
    window.addEventListener("scroll", dismiss, true)
    return () => {
      document.removeEventListener("pointerdown", outside)
      window.removeEventListener("resize", dismiss)
      window.removeEventListener("scroll", dismiss, true)
    }
  }, [anchor, owner])
  return (
    <fieldset
      aria-label={label}
      className="contents"
      onContextMenu={(event) => {
        event.preventDefault()
        const focusTarget =
          event.target instanceof Element
            ? event.target.closest<HTMLElement>("button, [tabindex]")
            : null
        returnFocus.current =
          focusTarget ??
          (document.activeElement instanceof HTMLElement
            ? document.activeElement
            : null)
        setSubmenu(undefined)
        setClosing(false)
        if (event.clientX === 0 && event.clientY === 0 && focusTarget) {
          const rect = focusTarget.getBoundingClientRect()
          setAnchor({ x: rect.left, y: rect.bottom + 4 })
        } else {
          setAnchor({ x: event.clientX, y: event.clientY })
        }
      }}
    >
      {children}
      {showTrigger && (
        <button
          ref={trigger}
          type="button"
          className={
            triggerClassName ??
            (triggerContent
              ? "sidebar-brand"
              : "sidebar-icon sidebar-row-action")
          }
          aria-label={label}
          title={triggerTitle}
          aria-haspopup="menu"
          aria-expanded={anchor !== undefined && !closing}
          onClick={(event) => {
            const rect = event.currentTarget.getBoundingClientRect()
            if (anchor && !closing) close()
            else {
              setClosing(false)
              setAnchor({ x: rect.left, y: rect.bottom + 4 })
            }
          }}
        >
          {triggerContent ?? <MoreHorizontal size={16} />}
        </button>
      )}
      {anchor &&
        createPortal(
          <>
            <MenuPanel
              owner={owner}
              label={label}
              items={items}
              anchor={anchor}
              closing={closing}
              focusOnOpen
              onClose={close}
              activeSubmenu={submenu?.label}
              onSubmenu={(item, button, keyboard) =>
                setSubmenu(
                  item && button
                    ? {
                        label: item.label,
                        trigger: button,
                        keyboard: keyboard ?? false,
                      }
                    : undefined,
                )
              }
            />
            {submenu && submenuItem && "items" in submenuItem && !closing && (
              <MenuPanel
                key={submenuItem.label}
                owner={owner}
                label={submenuItem.label}
                items={submenuItem.items}
                anchor={{
                  x: submenu.trigger.getBoundingClientRect().right + 5,
                  y: submenu.trigger.getBoundingClientRect().top - 5,
                }}
                parentTrigger={submenu.trigger}
                focusOnOpen={submenu.keyboard}
                closing={false}
                onClose={close}
                onBack={() => {
                  submenu.trigger.focus()
                  setSubmenu(undefined)
                }}
              />
            )}
          </>,
          document.body,
        )}
    </fieldset>
  )
}

function MenuPanel({
  owner,
  label,
  items,
  anchor,
  closing,
  focusOnOpen,
  parentTrigger,
  activeSubmenu,
  onClose,
  onBack,
  onSubmenu,
}: Readonly<{
  owner: string
  label: string
  items: readonly MenuItem[]
  anchor: { x: number; y: number }
  closing: boolean
  focusOnOpen: boolean
  parentTrigger?: HTMLButtonElement
  activeSubmenu?: string | undefined
  onClose(restoreFocus?: boolean): void
  onBack?(): void
  onSubmenu?(
    item?: Extract<MenuItem, { items: readonly MenuAction[] }>,
    button?: HTMLButtonElement,
    keyboard?: boolean,
  ): void
}>) {
  const ref = useRef<HTMLDivElement>(null)
  const focusedItem = useRef<HTMLButtonElement | null>(null)
  // A live refresh may remove the focused row. Preserve a usable keyboard
  // target without moving focus away from surviving rows or another control.
  // biome-ignore lint/correctness/useExhaustiveDependencies: items changes the rendered rows that own focus.
  useLayoutEffect(() => {
    if (
      focusedItem.current &&
      !focusedItem.current.isConnected &&
      document.activeElement === document.body
    ) {
      const next =
        ref.current?.querySelector<HTMLButtonElement>("button") ?? parentTrigger
      next?.focus()
    }
  }, [items, parentTrigger])
  // Focus only when opening a panel; changing its highlighted row keeps focus.
  useLayoutEffect(() => {
    if (focusOnOpen)
      ref.current?.querySelector<HTMLButtonElement>("button")?.focus()
  }, [focusOnOpen])
  // biome-ignore lint/correctness/useExhaustiveDependencies: items changes the measured menu dimensions.
  useLayoutEffect(() => {
    const panel = ref.current
    if (!panel) return
    const rect = panel.getBoundingClientRect()
    const x =
      parentTrigger && anchor.x + rect.width > window.innerWidth - 8
        ? (parentTrigger.closest("[role=menu]")?.getBoundingClientRect().left ??
          anchor.x)
        : undefined
    panel.style.left = `${Math.max(8, Math.min(x === undefined ? anchor.x : x - rect.width - 5, window.innerWidth - rect.width - 8))}px`
    panel.style.top = `${Math.max(8, Math.min(anchor.y, window.innerHeight - rect.height - 8))}px`
  }, [anchor.x, anchor.y, parentTrigger, items])
  return (
    <div
      ref={ref}
      role="menu"
      aria-label={label}
      data-menu-owner={owner}
      className="sidebar-menu"
      inert={closing}
      data-closing={closing}
      style={{ left: anchor.x, top: anchor.y }}
      onFocusCapture={(event) => {
        if (event.target instanceof HTMLButtonElement)
          focusedItem.current = event.target
      }}
      onKeyDown={(event) => {
        if (event.key === "ArrowLeft" && onBack) {
          event.preventDefault()
          onBack()
          return
        }
        if (isUnmodifiedEscape(event.nativeEvent) || event.key === "Tab") {
          event.preventDefault()
          onClose()
          return
        }
        const buttons = [
          ...event.currentTarget.querySelectorAll<HTMLButtonElement>(
            "button:not(:disabled)",
          ),
        ]
        const index = buttons.indexOf(
          document.activeElement as HTMLButtonElement,
        )
        const next =
          event.key === "ArrowDown"
            ? (index + 1) % buttons.length
            : event.key === "ArrowUp"
              ? (index + buttons.length - 1) % buttons.length
              : event.key === "Home"
                ? 0
                : event.key === "End"
                  ? buttons.length - 1
                  : undefined
        if (next !== undefined) {
          event.preventDefault()
          buttons[next]?.focus()
        }
      }}
    >
      {items.map((item) => (
        <button
          key={"id" in item ? (item.id ?? item.label) : item.label}
          type="button"
          disabled={"disabled" in item && item.disabled}
          {...("checked" in item
            ? { role: "menuitemradio", "aria-checked": item.checked }
            : { role: "menuitem" })}
          aria-haspopup={"items" in item ? "menu" : undefined}
          aria-expanded={
            "items" in item ? activeSubmenu === item.label : undefined
          }
          data-submenu-open={activeSubmenu === item.label}
          data-destructive={"destructive" in item && item.destructive}
          data-separator-before={item.separatorBefore}
          onPointerEnter={(event) => {
            if (event.pointerType === "touch") return
            if ("items" in item) onSubmenu?.(item, event.currentTarget, false)
            else onSubmenu?.()
          }}
          onFocus={() => {
            if (!("items" in item)) onSubmenu?.()
          }}
          onKeyDown={(event) => {
            if (event.key === "ArrowRight" && "items" in item) {
              event.preventDefault()
              onSubmenu?.(item, event.currentTarget, true)
            }
          }}
          onClick={(event) => {
            if ("disabled" in item && item.disabled) return
            if ("items" in item) onSubmenu?.(item, event.currentTarget, true)
            else {
              onClose()
              item.action()
            }
          }}
        >
          <span className="sidebar-menu-icon">
            {"checked" in item
              ? item.checked && <Check size={14} />
              : item.icon}
          </span>
          <span className="flex-1">{item.label}</span>
          {"items" in item && <ChevronRight size={12} />}
        </button>
      ))}
    </div>
  )
}
