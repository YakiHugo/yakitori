import { Plus, Settings2 } from "lucide-react"
import {
  type CSSProperties,
  type PointerEvent,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react"
import { flushSync } from "react-dom"
import type { EngineDescriptor } from "../../protocol/engine.ts"
import {
  maxWelcomeEngines,
  useWelcomeEngines,
} from "../hooks/use-welcome-engines.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { chooseNewEngine, useEngineStore } from "../store/engine-store.ts"
import { useSessionStore, useUiOverlayStore } from "../store/renderer-stores.ts"
import { engineBrand, engineBrandIcons, engineInitial } from "./engine-icon.tsx"
import { Select } from "./ui/select.tsx"
import { YakitoriMascot } from "./yakitori-mascot.tsx"
import "./engine-selector.css"

function EngineMark({ engine }: { engine: EngineDescriptor }) {
  const brand = engineBrand(engine)
  return (
    <span className="engine-mark" aria-hidden="true" data-brand={brand}>
      {brand === "yakitori" ? (
        <YakitoriMascot />
      ) : brand ? (
        <img src={engineBrandIcons[brand]} alt="" draggable={false} />
      ) : (
        <span className="engine-initial">{engineInitial(engine)}</span>
      )}
    </span>
  )
}

const motionQuery = "(prefers-reduced-motion: reduce)"

function subscribeToMotion(change: () => void) {
  const media = window.matchMedia(motionQuery)
  media.addEventListener("change", change)
  return () => media.removeEventListener("change", change)
}

function prefersReducedMotion() {
  return window.matchMedia(motionQuery).matches
}

function settle(stage: HTMLElement | null | undefined, offset: number) {
  if (!stage || !offset || prefersReducedMotion()) return
  stage.animate?.(
    [{ "--engine-offset": String(offset) }, { "--engine-offset": "0" }],
    {
      duration: 280,
      easing: "cubic-bezier(.2,.8,.2,1)",
    },
  )
}

export function EngineSelector({ locked = false }: { locked?: boolean }) {
  const { t } = useTranslation()
  const engines = useEngineStore((state) => state.engines)
  const selected = useEngineStore((state) => state.engineId ?? "yakitori")
  const sending = useEngineStore((state) => state.sending)
  const creating = useSessionStore((state) =>
    state.inFlightActions.has(
      `queue-first-input:${state.sessionSelectionIntentRevision}`,
    ),
  )
  const stage = useRef<HTMLDivElement>(null)
  const [radius, setRadius] = useState(1)
  useLayoutEffect(() => {
    const element = stage.current
    if (!element) return
    const measure = () => {
      // A pair of captions needs about 180px. Grow both sides together so
      // the spotlight stays aligned with the heading as the pane resizes.
      const pairs = Math.floor((element.clientWidth / 90 - 1) / 2)
      setRadius(Math.max(1, pairs))
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  const reducedMotion = useSyncExternalStore(
    subscribeToMotion,
    prefersReducedMotion,
  )
  const [replay, setReplay] = useState(0)
  const drag = useRef<{
    pointerId: number
    x: number
    y: number
    stride: number
    offset: number
  } | null>(null)
  const moved = useRef(false)
  const { available, favorites } = useWelcomeEngines(engines)
  const current = available.find((engine) => engine.id === selected)
  // A non-favorite selection temporarily takes the last slot.
  const shown =
    current && !favorites.includes(current)
      ? [...favorites.slice(0, maxWelcomeEngines - 1), current]
      : favorites
  const index = current ? shown.indexOf(current) : -1
  const brand = current && engineBrand(current)
  const showAdd =
    !locked &&
    !!current &&
    available.length <= maxWelcomeEngines &&
    shown.length < maxWelcomeEngines
  // Keep both neighbors on narrow panes by moving setup to a separate row.
  const count = locked || !current ? 1 : Math.min(shown.length, radius * 2 + 1)
  const compact = showAdd && count > radius * 2
  const columnsPerSide =
    showAdd && !compact ? Math.ceil(count / 2) : Math.floor(count / 2)
  // With only two engines, keep their order instead of wrapping a duplicate.
  const before = count === 2 ? index : Math.floor(count / 2)
  const after = count - before - 1
  const disabled = locked || sending || creating
  const draggable = !disabled && count > 1
  const manageEngines = () =>
    useUiOverlayStore.getState().openSettings("engines")
  const others = engines.filter(
    (engine) => !engine.preferredEngineId && !favorites.includes(engine),
  )

  function engineAt(distance: number) {
    return shown[(index + distance + shown.length) % shown.length]
  }

  function switchEngine(distance: number, offset = 0) {
    const target = engineAt(distance)
    if (!target || !draggable || distance < -before || distance > after) {
      settle(stage.current, offset)
      return
    }
    // Each engine owns a different composer tree. Continue the slide on the
    // replacement stage without delaying the actual draft selection.
    const main = stage.current?.closest("main")
    flushSync(() => chooseNewEngine(target.id))
    settle(main?.querySelector(".engine-stage"), offset + distance)
  }

  function finishDrag(event: PointerEvent<HTMLDivElement>) {
    const start = drag.current
    if (start?.pointerId !== event.pointerId) return
    drag.current = null
    event.currentTarget.style.removeProperty("--engine-offset")
    const { offset } = start
    const distance = Math.abs(offset)
    if (event.type === "pointerup" && distance >= 0.3) {
      const steps = Math.max(1, Math.round(distance))
      switchEngine(offset > 0 ? -steps : steps, offset)
    } else settle(event.currentTarget, offset)
  }

  function neighbor(distance: number) {
    const engine = engineAt(distance)
    if (!engine) return null
    return (
      <button
        key={engine.id}
        type="button"
        className="engine-slot"
        style={{ "--side": distance } as CSSProperties}
        aria-label={t("Switch to {0}", engine.label)}
        title={engine.label}
        disabled={disabled}
        onClick={() => switchEngine(distance)}
      >
        <EngineMark engine={engine} />
        <span className="engine-caption">{engine.label}</span>
      </button>
    )
  }

  return (
    <div
      ref={stage}
      className="engine-stage"
      style={
        {
          "--before": before,
          "--after": after,
          "--radius": columnsPerSide,
        } as CSSProperties
      }
      data-interactive={draggable || undefined}
      data-compact={compact || undefined}
      onPointerDown={(event) => {
        if (!event.isPrimary || event.button !== 0 || drag.current) return
        moved.current = false
        // Select options live in a portal but bubble through this React tree.
        if (
          !draggable ||
          !(event.target instanceof Element) ||
          !event.currentTarget.contains(event.target) ||
          event.target.closest('[role="combobox"], .engine-add')
        )
          return
        const stride = event.currentTarget
          .querySelector(".engine-current")
          ?.getBoundingClientRect().width
        if (!stride) return
        for (const animation of event.currentTarget.getAnimations())
          animation.cancel()
        drag.current = {
          pointerId: event.pointerId,
          x: event.clientX,
          y: event.clientY,
          stride,
          offset: 0,
        }
        const owner = event.target.closest("button") ?? event.currentTarget
        owner.setPointerCapture(event.pointerId)
      }}
      onPointerMove={(event) => {
        const start = drag.current
        if (start?.pointerId !== event.pointerId) return
        const delta = event.clientX - start.x
        if (!moved.current && Math.hypot(delta, event.clientY - start.y) < 5)
          return
        moved.current = true
        start.offset = Math.max(-after, Math.min(before, delta / start.stride))
        event.currentTarget.style.setProperty(
          "--engine-offset",
          String(start.offset),
        )
      }}
      onPointerUp={finishDrag}
      onPointerCancel={finishDrag}
      onLostPointerCapture={finishDrag}
      onClickCapture={(event) => {
        if (moved.current && event.detail) event.stopPropagation()
      }}
    >
      {current && (
        <span
          className="engine-light"
          aria-hidden="true"
          data-cool={
            brand === "codex" ||
            brand === "gemini" ||
            brand === "antigravity" ||
            undefined
          }
        />
      )}
      {Array.from({ length: before }, (_, i) => neighbor(i - before))}
      <div
        className="engine-slot engine-current"
        title={draggable ? t("Drag to switch engines") : undefined}
      >
        {current &&
          (locked || reducedMotion ? (
            <EngineMark engine={current} />
          ) : (
            <button
              className="engine-action"
              type="button"
              aria-label={t("Replay {0} animation", current.label)}
              onClick={() => setReplay((count) => count + 1)}
            >
              <EngineMark key={`${current.id}:${replay}`} engine={current} />
            </button>
          ))}
        {locked || !current ? (
          <span className="engine-caption">{current?.label}</span>
        ) : (
          // Retire the old trigger so menu dismissal cannot refocus it
          // after the new engine has focused the shared draft.
          <Select
            key={selected}
            size="sm"
            variant="ghost"
            className="engine-caption"
            aria-label={t("New session engine")}
            title={current?.label}
            disabled={disabled}
            value={selected}
            onValueChange={(id) => chooseNewEngine(id)}
            maxVisibleOptions={maxWelcomeEngines}
            action={{
              label: t("Manage engines"),
              icon: <Settings2 size={14} aria-hidden="true" />,
              onSelect: manageEngines,
            }}
            options={[...favorites, ...others].map((engine) => ({
              value: engine.id,
              label: engine.available
                ? engine.label
                : t("{0} (unavailable)", engine.label),
              disabled: !engine.available,
            }))}
          />
        )}
      </div>
      {Array.from({ length: after }, (_, i) => neighbor(i + 1))}
      {showAdd && (
        <button
          type="button"
          className="engine-slot engine-add"
          data-leading={after > before || undefined}
          title={t("Add engine")}
          disabled={disabled}
          onClick={manageEngines}
        >
          {compact ? (
            <Plus size={14} aria-hidden="true" />
          ) : (
            <span className="engine-mark">
              <Plus aria-hidden="true" />
            </span>
          )}
          <span className="engine-caption">{t("Add engine")}</span>
        </button>
      )}
    </div>
  )
}
