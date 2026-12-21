import { LoaderCircle, Mic, X } from "lucide-react"
import {
  type ReactElement,
  type RefObject,
  useLayoutEffect,
  useRef,
} from "react"
import { useTranslation } from "../i18n/use-translation.ts"
import { spinActivityIcon } from "./activity-motion.ts"
import { Button } from "./ui/button.tsx"
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip.tsx"

function DictationTooltip({
  label,
  shortcut,
  children,
}: Readonly<{ label: string; shortcut: string; children: ReactElement }>) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent
        side="top"
        sideOffset={5}
        className="z-[75] flex items-center gap-1.5 rounded-full px-2.5 py-1.5 font-medium"
      >
        {label}
        <kbd className="rounded-full bg-background/20 px-1.5 font-sans text-[11px] leading-4">
          {shortcut}
        </kbd>
      </TooltipContent>
    </Tooltip>
  )
}

export function DictationButton({
  onClick,
  disabled,
}: Readonly<{ onClick(): void; disabled?: boolean }>) {
  const { t } = useTranslation()
  return (
    <DictationTooltip label={t("Dictate")} shortcut="⇧⌘M">
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        className="size-7 rounded-full text-muted-foreground hover:text-foreground"
        disabled={disabled}
        aria-label={t("Start dictation")}
        aria-keyshortcuts="Meta+Shift+M"
        onMouseDown={(event) => event.preventDefault()}
        onClick={onClick}
      >
        <Mic className="size-4" />
      </Button>
    </DictationTooltip>
  )
}

// Draw twelve peaks per second at five-pixel intervals. The microphone can
// deliver multiple levels per visual column, including a short loud syllable.
const columnMs = 1000 / 12
const columnPitch = 5

export function DictationBar({
  phase,
  cancel,
  finish,
  meter,
}: Readonly<{
  phase: "starting" | "recording" | "stopping"
  cancel(): void
  finish(): void
  meter: RefObject<((level: number) => void) | undefined>
}>) {
  const { t } = useTranslation()
  const controls = useRef<HTMLFieldSetElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const stop = useRef<HTMLButtonElement>(null)
  const recording = useRef(false)
  useLayoutEffect(() => {
    recording.current = phase === "recording"
  }, [phase])
  useLayoutEffect(() => {
    controls.current?.focus({ preventScroll: true })
  }, [])
  useLayoutEffect(() => {
    if (phase === "stopping" && document.activeElement === stop.current)
      controls.current?.focus({ preventScroll: true })
  }, [phase])

  useLayoutEffect(() => {
    const element = canvas.current
    const ctx = element?.getContext("2d")
    if (!element || !ctx) return
    const peaks = new Map<number, number>()
    let time = 0
    const draw = () => {
      const { width, height } = element.getBoundingClientRect()
      if (!width || !height) {
        peaks.clear()
        return
      }
      const ratio = window.devicePixelRatio || 1
      if (
        element.width !== Math.round(width * ratio) ||
        element.height !== Math.round(height * ratio)
      ) {
        element.width = Math.round(width * ratio)
        element.height = Math.round(height * ratio)
      }
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0)
      ctx.clearRect(0, 0, width, height)
      ctx.fillStyle = getComputedStyle(element).color
      const column = time / columnMs
      const latest = Math.floor(column)
      const right = width - 2 - (column - latest) * columnPitch
      let index = latest
      for (let x = right; x > -2; x -= columnPitch) {
        const peak = peaks.get(index) ?? 0
        const h = 2 + peak * (height - 2)
        ctx.globalAlpha = 0.15 + 0.15 * peak
        ctx.beginPath()
        ctx.roundRect(x, (height - h) / 2, 2, h, 1)
        ctx.fill()
        index--
      }
      for (const key of peaks.keys()) {
        if (key > index) break
        peaks.delete(key)
      }
    }
    meter.current = (level) => {
      if (!recording.current) return
      time = performance.now()
      const index = Math.floor(time / columnMs)
      peaks.set(index, Math.max(peaks.get(index) ?? 0, level))
      draw()
    }
    const resize = new ResizeObserver(draw)
    resize.observe(element)
    return () => {
      meter.current = undefined
      resize.disconnect()
    }
  }, [meter])
  return (
    <fieldset
      ref={controls}
      aria-label={t("Dictation")}
      tabIndex={-1}
      className="flex min-w-0 flex-1 items-center outline-none"
    >
      <DictationTooltip label={t("Cancel dictation")} shortcut="Esc">
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="size-7 rounded-full border border-foreground/10"
          data-dictation-cancel=""
          aria-label={t("Cancel dictation")}
          aria-keyshortcuts="Escape"
          onClick={cancel}
        >
          <X className="size-3.5" />
        </Button>
      </DictationTooltip>
      <canvas
        ref={canvas}
        className="mx-2 h-6 w-0 min-w-0 flex-1 text-foreground [mask-image:linear-gradient(to_right,transparent,black_10px,black_calc(100%_-_10px),transparent)]"
      />
      <span role="status" className="sr-only">
        {phase === "starting"
          ? t("Starting dictation…")
          : phase === "stopping"
            ? t("Finishing dictation…")
            : t("Listening")}
      </span>
      <DictationTooltip label={t("Stop dictation")} shortcut="Enter">
        <Button
          ref={stop}
          type="button"
          variant="ghost"
          size="icon-sm"
          className="size-7 rounded-full border border-foreground/10"
          disabled={phase !== "recording"}
          aria-label={t("Finish dictation")}
          aria-keyshortcuts="Enter"
          onClick={finish}
        >
          {phase === "recording" ? (
            <span className="size-[9px] rounded-[2px] bg-current" />
          ) : (
            <LoaderCircle ref={spinActivityIcon} className="size-3.5" />
          )}
        </Button>
      </DictationTooltip>
    </fieldset>
  )
}
