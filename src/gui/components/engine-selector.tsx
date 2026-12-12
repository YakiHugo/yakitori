import { Plus } from "lucide-react"
import {
  type PointerEvent,
  useRef,
  useState,
  useSyncExternalStore,
} from "react"
import { flushSync } from "react-dom"
import type { EngineDescriptor } from "../../protocol/engine.ts"
import antigravity from "../assets/engines/antigravity.svg"
import claude from "../assets/engines/claude.svg"
import codex from "../assets/engines/codex.png"
import gemini from "../assets/engines/gemini.png"
import opencode from "../assets/engines/opencode.svg"
import { useTranslation } from "../i18n/use-translation.ts"
import { chooseNewEngine, useEngineStore } from "../store/engine-store.ts"
import { useSessionStore, useUiOverlayStore } from "../store/renderer-stores.ts"
import { Select } from "./ui/select.tsx"
import { YakitoriMascot } from "./yakitori-mascot.tsx"
import "./engine-selector.css"

const icons = { antigravity, claude, codex, gemini, opencode }
const brands = new Map<string, keyof typeof icons>([
  ["antigravity", "antigravity"],
  ["agy", "antigravity"],
  ["claude", "claude"],
  ["claudecode", "claude"],
  ["codex", "codex"],
  ["codexcli", "codex"],
  ["gemini", "gemini"],
  ["geminicli", "gemini"],
  ["opencode", "opencode"],
])

function engineBrand(engine: EngineDescriptor) {
  if (engine.kind === "native") return "yakitori"
  if (engine.googleSignIn) return "antigravity"
  for (const name of [engine.id, engine.label]) {
    const key = name
      .toLowerCase()
      .replace(/[\s_.-]/g, "")
      .replace(/acp$/, "")
    const brand = brands.get(key)
    if (brand) return brand
  }
}

function EngineMark({ engine }: { engine: EngineDescriptor }) {
  const brand = engineBrand(engine)
  return (
    <span className="engine-mark" aria-hidden="true" data-brand={brand}>
      {brand === "yakitori" ? (
        <YakitoriMascot />
      ) : brand ? (
        <img src={icons[brand]} alt="" draggable={false} />
      ) : (
        <span className="engine-initial">
          {Array.from(engine.label.trim())[0]}
        </span>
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
  const available = engines.filter((engine) => engine.available)
  const index = available.findIndex((engine) => engine.id === selected)
  const current = available[index]
  const brand = current && engineBrand(current)
  const previous =
    available[index - 1] ??
    (available.length > 2 ? available.at(-1) : undefined)
  const next =
    available[index + 1] ?? (available.length > 2 ? available[0] : undefined)
  const disabled = locked || sending || creating
  const draggable = !disabled && current !== undefined && available.length > 1
  const addEngine = () => useUiOverlayStore.getState().openSettings("engines")

  function switchEngine(direction: -1 | 1, offset = 0) {
    const target = direction < 0 ? previous : next
    if (!target || !draggable) {
      settle(stage.current, offset)
      return
    }
    // Each engine owns a different composer tree. Continue the slide on the
    // replacement stage without delaying the actual draft selection.
    const main = stage.current?.closest("main")
    flushSync(() => chooseNewEngine(target.id))
    settle(main?.querySelector(".engine-stage"), offset + direction)
  }

  function finishDrag(event: PointerEvent<HTMLDivElement>) {
    const start = drag.current
    if (start?.pointerId !== event.pointerId) return
    drag.current = null
    event.currentTarget.style.removeProperty("--engine-offset")
    const { offset } = start
    if (event.type === "pointerup" && Math.abs(offset) >= 0.3)
      switchEngine(offset > 0 ? -1 : 1, offset)
    else settle(event.currentTarget, offset)
  }

  function neighbor(direction: -1 | 1) {
    if (!current || locked || available.length < 2) return null
    const engine = direction < 0 ? previous : next
    const label = engine?.label ?? t("Add engine")
    return (
      <button
        type="button"
        className="engine-slot"
        data-side={direction}
        aria-label={engine ? t("Switch to {0}", label) : label}
        title={label}
        disabled={disabled}
        onClick={() => (engine ? switchEngine(direction) : addEngine())}
      >
        {engine ? (
          <EngineMark engine={engine} />
        ) : (
          <span className="engine-mark">
            <Plus aria-hidden="true" />
          </span>
        )}
        <span className="engine-caption">{label}</span>
      </button>
    )
  }

  return (
    <div
      ref={stage}
      className="engine-stage"
      data-interactive={draggable || undefined}
      onPointerDown={(event) => {
        if (!event.isPrimary || event.button !== 0 || drag.current) return
        moved.current = false
        // Select options live in a portal but bubble through this React tree.
        if (
          !draggable ||
          !(event.target instanceof Element) ||
          !event.currentTarget.contains(event.target) ||
          event.target.closest('[role="combobox"]')
        )
          return
        const stride = event.currentTarget.getBoundingClientRect().width / 3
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
        start.offset = Math.max(
          next ? -1 : 0,
          Math.min(previous ? 1 : 0, delta / start.stride),
        )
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
      {neighbor(-1)}
      <div
        className="engine-slot"
        data-side="0"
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
        {locked ? (
          <span className="engine-caption">{current?.label}</span>
        ) : engines.some((engine) => engine.kind === "acp") ? (
          <Select
            size="sm"
            variant="ghost"
            className="engine-caption"
            aria-label={t("New session engine")}
            title={current?.label}
            disabled={disabled}
            value={selected}
            onValueChange={(id) => chooseNewEngine(id)}
            options={engines.map((engine) => ({
              value: engine.id,
              label: engine.available
                ? engine.label
                : t("{0} (unavailable)", engine.label),
              disabled: !engine.available,
            }))}
          />
        ) : (
          current && (
            <button
              type="button"
              className="engine-caption"
              aria-label={t("Add engine")}
              title={t("Add engine")}
              disabled={disabled}
              onClick={addEngine}
            >
              {current.label}
              <Plus size={14} aria-hidden="true" />
            </button>
          )
        )}
      </div>
      {neighbor(1)}
    </div>
  )
}
