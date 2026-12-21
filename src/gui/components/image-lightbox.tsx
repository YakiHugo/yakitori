import {
  Check,
  Copy,
  Download,
  LoaderCircle,
  Minus,
  Plus,
  RotateCw,
  X,
} from "lucide-react"
import {
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react"
import { useTranslation } from "../i18n/use-translation.ts"
import { writeClipboardImage } from "../lib/clipboard.ts"
import { spinActivityIcon } from "./activity-motion.ts"

const ZOOM_STEP = 0.25
const ZOOM_MIN = 0.25
const ZOOM_MAX = 5
const WHEEL_DELTA_CLAMP = 25
const WHEEL_ZOOM_SENSITIVITY = 0.01
const PAN_DRAG_THRESHOLD_PX = 4
const COPIED_RESET_MS = 1800
const FEEDBACK_RESET_MS = 4000
const DOWNLOAD_REVOKE_MS = 1000

type Rotation = 0 | 90 | 180 | 270
type Dimensions = Readonly<{ width: number; height: number }>
type Point = Readonly<{ x: number; y: number }>
type ZoomAnchor = Readonly<{
  u: number
  v: number
  viewportX: number
  viewportY: number
}>
type DragState = {
  pointerId: number
  startX: number
  startY: number
  startScrollLeft: number
  startScrollTop: number
  startPanX: number
  startPanY: number
  moved: boolean
}
const ZERO_PAN: Point = { x: 0, y: 0 }
const MIN_VISIBLE_IMAGE_PX = 64
type GestureEvent = Event & {
  scale?: number
  clientX?: number
  clientY?: number
}

const IMAGE_EXTENSION = /\.(?:png|jpe?g|webp|gif|svg|avif|bmp)$/i
const MIME_EXTENSIONS: Readonly<Record<string, string>> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/svg+xml": ".svg",
  "image/avif": ".avif",
  "image/bmp": ".bmp",
}

function clampZoom(value: number, maxZoom: number): number {
  return Math.max(ZOOM_MIN, Math.min(maxZoom, value))
}

function nextRotation(current: Rotation, delta: 90 | -90): Rotation {
  return (((current + delta) % 360) + 360) % 360 as Rotation
}

function splitDragOffset(
  targetPos: number,
  maxScroll: number,
  viewportSpan: number,
  imageSpan: number,
): Readonly<{ scroll: number; pan: number }> {
  let scroll: number
  let rawPan: number
  if (targetPos > 0) {
    scroll = 0
    rawPan = targetPos
  } else if (targetPos < -maxScroll) {
    scroll = maxScroll
    rawPan = targetPos + maxScroll
  } else {
    scroll = -targetPos
    rawPan = 0
  }
  if (rawPan === 0 || viewportSpan <= 0 || imageSpan <= 0)
    return { scroll, pan: rawPan }
  const keepVisible = Math.min(MIN_VISIBLE_IMAGE_PX, imageSpan)
  const maxPan = Math.max(
    0,
    (maxScroll > 0 ? viewportSpan : (viewportSpan + imageSpan) / 2) -
      keepVisible,
  )
  return { scroll, pan: Math.max(-maxPan, Math.min(maxPan, rawPan)) }
}

function downloadFilename(
  name: string,
  mimeType: string,
  forcePng: boolean,
): string {
  const cleaned =
    name
      .trim()
      .replaceAll(/[\\/]/g, "-")
      .replaceAll(/[\0\r\n]/g, "") || "image"
  if (forcePng) {
    return IMAGE_EXTENSION.test(cleaned)
      ? cleaned.replace(IMAGE_EXTENSION, ".png")
      : `${cleaned}.png`
  }
  if (IMAGE_EXTENSION.test(cleaned)) return cleaned
  const extension = MIME_EXTENSIONS[mimeType.toLowerCase()] ?? ".png"
  return `${cleaned}${extension}`
}

function canvasToPngBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob)
      else reject(new Error("Could not encode image as PNG."))
    }, "image/png")
  })
}

async function drawSourceToPngBlob(
  source: CanvasImageSource,
  width: number,
  height: number,
  rotation: Rotation,
): Promise<Blob> {
  const rotated = rotation % 180 !== 0
  const canvas = document.createElement("canvas")
  canvas.width = rotated ? height : width
  canvas.height = rotated ? width : height
  const context = canvas.getContext("2d")
  if (!context) throw new Error("Canvas 2D context is unavailable.")
  context.translate(canvas.width / 2, canvas.height / 2)
  if (rotation !== 0) context.rotate((rotation * Math.PI) / 180)
  context.drawImage(source, -width / 2, -height / 2, width, height)
  return canvasToPngBlob(canvas)
}

function loadBlobImage(blob: Blob): Promise<HTMLImageElement> {
  const url = URL.createObjectURL(blob)
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => {
      URL.revokeObjectURL(url)
      resolve(img)
    }
    img.onerror = () => {
      URL.revokeObjectURL(url)
      reject(new Error("Could not decode image."))
    }
    img.src = url
  })
}

async function fetchImageBlob(src: string): Promise<Blob | undefined> {
  try {
    const response = await fetch(src)
    if (!response.ok) return undefined
    const blob = await response.blob()
    return blob.size > 0 ? blob : undefined
  } catch {
    return undefined
  }
}

async function imageToPngBlob(
  image: HTMLImageElement | null,
  src: string,
  rotation: Rotation,
): Promise<Blob> {
  const fetched = await fetchImageBlob(src)
  if (fetched !== undefined) {
    if (rotation === 0 && fetched.type === "image/png") return fetched
    if (
      fetched.type !== "image/svg+xml" &&
      typeof createImageBitmap === "function"
    ) {
      const bitmap = await createImageBitmap(fetched)
      try {
        return await drawSourceToPngBlob(
          bitmap,
          bitmap.width,
          bitmap.height,
          rotation,
        )
      } finally {
        bitmap.close()
      }
    }
    if (
      fetched.type === "image/svg+xml" &&
      image?.complete &&
      image.naturalWidth > 0 &&
      image.naturalHeight > 0
    ) {
      return drawSourceToPngBlob(
        image,
        image.naturalWidth,
        image.naturalHeight,
        rotation,
      )
    }
    const decoded = await loadBlobImage(fetched)
    if (decoded.naturalWidth > 0 && decoded.naturalHeight > 0) {
      return drawSourceToPngBlob(
        decoded,
        decoded.naturalWidth,
        decoded.naturalHeight,
        rotation,
      )
    }
  }
  if (
    image?.complete &&
    image.naturalWidth > 0 &&
    image.naturalHeight > 0
  ) {
    return drawSourceToPngBlob(
      image,
      image.naturalWidth,
      image.naturalHeight,
      rotation,
    )
  }
  throw new Error("Image is not available to copy.")
}

// Codex-style attachment preview: dimmed backdrop, centered image, and a
// floating toolbar. 100% fits the image into the viewport; +/-, trackpad
// pinch, Ctrl/Cmd+wheel, double-click, and keyboard shortcuts scale its
// laid-out size so zoomed images can be panned by trackpad scrolling or
// pointer dragging.
export function ImageLightbox({
  src,
  name,
  onClose,
}: Readonly<{
  src: string
  name: string
  onClose(): void
}>) {
  const { t } = useTranslation()
  const [zoom, setZoom] = useState<number | "actual">(1)
  const [rotation, setRotation] = useState<Rotation>(0)
  const [pan, setPan] = useState<Point>(ZERO_PAN)
  const [viewportSize, setViewportSize] = useState<Dimensions>()
  const [naturalSize, setNaturalSize] = useState<Dimensions>()
  const [dragging, setDragging] = useState(false)
  const [copyState, setCopyState] = useState<"idle" | "copying" | "copied">(
    "idle",
  )
  const [downloading, setDownloading] = useState(false)
  const [feedback, setFeedback] = useState<string>()

  const imageRef = useRef<HTMLImageElement>(null)
  const viewportRef = useRef<HTMLDivElement>(null)
  const dialogRef = useRef<HTMLDialogElement>(null)
  const pendingAnchorRef = useRef<ZoomAnchor | undefined>(undefined)
  const dragRef = useRef<DragState | undefined>(undefined)
  const suppressBackdropClickRef = useRef(false)
  const suppressTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  )
  const mountedRef = useRef(true)
  const copyingRef = useRef(false)
  const downloadingRef = useRef(false)
  const timersRef = useRef(new Set<ReturnType<typeof setTimeout>>())
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  )
  const feedbackTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  )

  const clearScheduledTimer = useCallback(
    (timer: ReturnType<typeof setTimeout> | undefined) => {
      if (timer === undefined) return
      clearTimeout(timer)
      timersRef.current.delete(timer)
    },
    [],
  )

  const scheduleTimer = useCallback((callback: () => void, ms: number) => {
    const timer = setTimeout(() => {
      timersRef.current.delete(timer)
      callback()
    }, ms)
    timersRef.current.add(timer)
    return timer
  }, [])

  useEffect(() => {
    mountedRef.current = true
    const timers = timersRef.current
    return () => {
      mountedRef.current = false
      for (const timer of timers) clearTimeout(timer)
      timers.clear()
    }
  }, [])

  const measure = useCallback(() => {
    const image = imageRef.current
    const viewport = image?.parentElement
    if (
      !image ||
      !viewport ||
      image.naturalWidth === 0 ||
      image.naturalHeight === 0
    )
      return
    const style = getComputedStyle(viewport)
    // client dimensions exclude borders/scrollbars but include padding.
    // Fit to the content box so the first view and reset show every edge.
    const width =
      viewport.clientWidth -
      (Number.parseFloat(style.paddingLeft) || 0) -
      (Number.parseFloat(style.paddingRight) || 0)
    const height =
      viewport.clientHeight -
      (Number.parseFloat(style.paddingTop) || 0) -
      (Number.parseFloat(style.paddingBottom) || 0)
    if (width <= 0 || height <= 0) return
    setNaturalSize({ width: image.naturalWidth, height: image.naturalHeight })
    setViewportSize({ width, height })
  }, [])

  useEffect(() => {
    window.addEventListener("resize", measure)
    const viewport = viewportRef.current
    const observer =
      viewport && typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => measure())
        : undefined
    if (viewport) observer?.observe(viewport)
    return () => {
      window.removeEventListener("resize", measure)
      observer?.disconnect()
    }
  }, [measure])

  useEffect(() => {
    const previous = document.activeElement
    const dialog = dialogRef.current
    dialog?.showModal()
    measure()
    return () => {
      dialog?.close()
      if (previous instanceof HTMLElement && previous.isConnected)
        previous.focus()
    }
  }, [measure])

  const rotatedQuarter = rotation % 180 !== 0
  const fittedWidth =
    naturalSize === undefined || viewportSize === undefined
      ? undefined
      : naturalSize.width *
        Math.min(
          1,
          viewportSize.width /
            (rotatedQuarter ? naturalSize.height : naturalSize.width),
          viewportSize.height /
            (rotatedQuarter ? naturalSize.width : naturalSize.height),
        )
  const actualZoomFactor =
    naturalSize === undefined ||
    fittedWidth === undefined ||
    fittedWidth === 0
      ? undefined
      : naturalSize.width / fittedWidth
  const effectiveZoomMax = Math.max(ZOOM_MAX, actualZoomFactor ?? ZOOM_MAX)
  const zoomFactor =
    zoom === "actual" ? (actualZoomFactor ?? 1) : zoom
  const renderedWidth =
    fittedWidth === undefined || naturalSize === undefined
      ? undefined
      : zoom === "actual"
        ? naturalSize.width
        : fittedWidth * zoom
  const renderedHeight =
    renderedWidth === undefined ||
    naturalSize === undefined ||
    naturalSize.width === 0
      ? undefined
      : renderedWidth * (naturalSize.height / naturalSize.width)

  const zoomStateRef = useRef({
    currentZoom: zoomFactor,
    maxZoom: effectiveZoomMax,
  })
  zoomStateRef.current = {
    currentZoom: zoomFactor,
    maxZoom: effectiveZoomMax,
  }

  const captureAnchor = useCallback((clientX: number, clientY: number) => {
    const image = imageRef.current
    const viewport = viewportRef.current
    if (!image || !viewport) return
    const imgRect = image.getBoundingClientRect()
    const vpRect = viewport.getBoundingClientRect()
    if (imgRect.width <= 0 || imgRect.height <= 0) return
    pendingAnchorRef.current = {
      u: (clientX - imgRect.left) / imgRect.width,
      v: (clientY - imgRect.top) / imgRect.height,
      viewportX: clientX - vpRect.left,
      viewportY: clientY - vpRect.top,
    }
  }, [])

  // biome-ignore lint/correctness/useExhaustiveDependencies: Rendered image geometry drives cursor-anchored scroll adjustment.
  useLayoutEffect(() => {
    const viewport = viewportRef.current
    const image = imageRef.current
    if (!viewport) return
    const anchor = pendingAnchorRef.current
    pendingAnchorRef.current = undefined
    if (anchor && image) {
      const imgRect = image.getBoundingClientRect()
      const vpRect = viewport.getBoundingClientRect()
      if (imgRect.width > 0 && imgRect.height > 0) {
        const contentImgLeft = imgRect.left - vpRect.left + viewport.scrollLeft
        const contentImgTop = imgRect.top - vpRect.top + viewport.scrollTop
        viewport.scrollLeft =
          contentImgLeft + anchor.u * imgRect.width - anchor.viewportX
        viewport.scrollTop =
          contentImgTop + anchor.v * imgRect.height - anchor.viewportY
      }
    }
  }, [renderedWidth, rotation, viewportSize])

  // Intercept trackpad pinch (ctrl+wheel in Chromium/Electron, gesture* in
  // Safari) and Ctrl/Cmd+wheel across the modal so the image zooms smoothly
  // around the pointer without triggering browser page zoom.
  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    let gestureStartZoom: number | undefined

    const handleWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return
      event.preventDefault()
      const unit =
        event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 100 : 1
      const normalized = event.deltaY * unit
      if (normalized === 0) return
      const clamped = Math.max(
        -WHEEL_DELTA_CLAMP,
        Math.min(WHEEL_DELTA_CLAMP, normalized),
      )
      const { currentZoom, maxZoom } = zoomStateRef.current
      const next = clampZoom(
        currentZoom * Math.exp(-clamped * WHEEL_ZOOM_SENSITIVITY),
        maxZoom,
      )
      if (Math.abs(next - currentZoom) < 0.0001) return
      zoomStateRef.current.currentZoom = next
      captureAnchor(event.clientX, event.clientY)
      setZoom(next)
    }

    const handleGestureStart = (event: Event) => {
      event.preventDefault()
      gestureStartZoom = zoomStateRef.current.currentZoom
    }

    const handleGestureChange = (event: Event) => {
      event.preventDefault()
      if (gestureStartZoom === undefined) return
      const gesture = event as GestureEvent
      if (
        typeof gesture.scale !== "number" ||
        !Number.isFinite(gesture.scale) ||
        gesture.scale <= 0
      )
        return
      const { maxZoom } = zoomStateRef.current
      const next = clampZoom(gestureStartZoom * gesture.scale, maxZoom)
      if (
        typeof gesture.clientX === "number" &&
        typeof gesture.clientY === "number"
      )
        captureAnchor(gesture.clientX, gesture.clientY)
      setZoom(next)
    }

    const handleGestureEnd = (event: Event) => {
      event.preventDefault()
      gestureStartZoom = undefined
    }

    dialog.addEventListener("wheel", handleWheel, { passive: false })
    dialog.addEventListener("gesturestart", handleGestureStart, {
      passive: false,
    })
    dialog.addEventListener("gesturechange", handleGestureChange, {
      passive: false,
    })
    dialog.addEventListener("gestureend", handleGestureEnd, { passive: false })
    return () => {
      dialog.removeEventListener("wheel", handleWheel)
      dialog.removeEventListener("gesturestart", handleGestureStart)
      dialog.removeEventListener("gesturechange", handleGestureChange)
      dialog.removeEventListener("gestureend", handleGestureEnd)
    }
  }, [captureAnchor])

  const showError = useCallback(
    (message: string) => {
      clearScheduledTimer(feedbackTimerRef.current)
      setFeedback(message)
      feedbackTimerRef.current = scheduleTimer(() => {
        feedbackTimerRef.current = undefined
        if (mountedRef.current)
          setFeedback((current) => (current === message ? undefined : current))
      }, FEEDBACK_RESET_MS)
    },
    [clearScheduledTimer, scheduleTimer],
  )

  const handleCopy = useCallback(async () => {
    if (copyingRef.current) return
    copyingRef.current = true
    clearScheduledTimer(copyTimerRef.current)
    copyTimerRef.current = undefined
    setCopyState("copying")
    setFeedback(undefined)
    try {
      await writeClipboardImage(imageToPngBlob(imageRef.current, src, rotation))
      if (!mountedRef.current) return
      setCopyState("copied")
      copyTimerRef.current = scheduleTimer(() => {
        copyTimerRef.current = undefined
        if (mountedRef.current) setCopyState("idle")
      }, COPIED_RESET_MS)
    } catch {
      if (!mountedRef.current) return
      setCopyState("idle")
      showError(t("Could not copy image."))
    } finally {
      copyingRef.current = false
    }
  }, [clearScheduledTimer, rotation, scheduleTimer, showError, src, t])

  const handleDownload = useCallback(async () => {
    if (downloadingRef.current) return
    downloadingRef.current = true
    setDownloading(true)
    setFeedback(undefined)
    try {
      const blob =
        rotation !== 0
          ? await imageToPngBlob(imageRef.current, src, rotation)
          : ((await fetchImageBlob(src)) ??
            (await imageToPngBlob(imageRef.current, src, 0)))
      const objectUrl = URL.createObjectURL(blob)
      const link = document.createElement("a")
      link.href = objectUrl
      link.download = downloadFilename(name, blob.type, rotation !== 0)
      const container = dialogRef.current ?? document.body
      container.appendChild(link)
      link.click()
      link.remove()
      scheduleTimer(() => URL.revokeObjectURL(objectUrl), DOWNLOAD_REVOKE_MS)
    } catch {
      if (mountedRef.current) showError(t("Could not save image."))
    } finally {
      downloadingRef.current = false
      if (mountedRef.current) setDownloading(false)
    }
  }, [name, rotation, scheduleTimer, showError, src, t])

  const zoomIn = useCallback(() => {
    setZoom((current) => {
      const base = current === "actual" ? (actualZoomFactor ?? 1) : current
      return clampZoom(base + ZOOM_STEP, effectiveZoomMax)
    })
  }, [actualZoomFactor, effectiveZoomMax])

  const zoomOut = useCallback(() => {
    setZoom((current) => {
      const base = current === "actual" ? (actualZoomFactor ?? 1) : current
      return clampZoom(base - ZOOM_STEP, effectiveZoomMax)
    })
  }, [actualZoomFactor, effectiveZoomMax])

  const resetZoom = useCallback(() => {
    measure()
    setZoom(1)
    setPan(ZERO_PAN)
    viewportRef.current?.scrollTo?.(0, 0)
  }, [measure])

  const setActualSize = useCallback(() => {
    if (naturalSize === undefined || fittedWidth === undefined) return
    setZoom("actual")
    setPan(ZERO_PAN)
  }, [fittedWidth, naturalSize])

  const rotateBy = useCallback((delta: 90 | -90) => {
    setRotation((current) => nextRotation(current, delta))
    setPan(ZERO_PAN)
  }, [])

  const keydownActionsRef = useRef({
    handleCopy,
    handleDownload,
    zoomIn,
    zoomOut,
    resetZoom,
    setActualSize,
    rotateBy,
  })
  keydownActionsRef.current = {
    handleCopy,
    handleDownload,
    zoomIn,
    zoomOut,
    resetZoom,
    setActualSize,
    rotateBy,
  }

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return
      const target = event.target
      if (
        target instanceof HTMLElement &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable)
      )
        return

      const mod = event.metaKey || event.ctrlKey
      const key = event.key.toLowerCase()
      const actions = keydownActionsRef.current

      if (mod && !event.altKey && key === "c") {
        if (window.getSelection()?.toString()) return
        event.preventDefault()
        void actions.handleCopy()
        return
      }
      if (mod && !event.altKey && key === "s") {
        event.preventDefault()
        void actions.handleDownload()
        return
      }
      if (!event.altKey && (event.key === "+" || event.key === "=")) {
        event.preventDefault()
        actions.zoomIn()
        return
      }
      if (!event.altKey && (event.key === "-" || event.key === "_")) {
        event.preventDefault()
        actions.zoomOut()
        return
      }
      if (!event.altKey && event.key === "0") {
        event.preventDefault()
        actions.resetZoom()
        return
      }
      if (!mod && !event.altKey && event.key === "1") {
        event.preventDefault()
        actions.setActualSize()
        return
      }
      if (!mod && !event.altKey && key === "r") {
        event.preventDefault()
        actions.rotateBy(event.shiftKey ? -90 : 90)
      }
    }
    window.addEventListener("keydown", handleKeyDown)
    return () => window.removeEventListener("keydown", handleKeyDown)
  }, [])

  const handleDoubleClick = (event: ReactMouseEvent<HTMLImageElement>) => {
    if (fittedWidth === undefined) return
    if (Math.abs(zoomFactor - 1) < 0.02) {
      captureAnchor(event.clientX, event.clientY)
      if (
        actualZoomFactor !== undefined &&
        actualZoomFactor > 1.2 &&
        actualZoomFactor <= 2.5
      )
        setZoom("actual")
      else setZoom(clampZoom(2, effectiveZoomMax))
    } else {
      resetZoom()
    }
  }

  const clearSuppressedBackdropClick = useCallback(() => {
    clearScheduledTimer(suppressTimerRef.current)
    suppressTimerRef.current = undefined
    suppressBackdropClickRef.current = false
  }, [clearScheduledTimer])

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    clearSuppressedBackdropClick()
    const viewport = viewportRef.current
    if (!viewport) return
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startScrollLeft: viewport.scrollLeft,
      startScrollTop: viewport.scrollTop,
      startPanX: pan.x,
      startPanY: pan.y,
      moved: false,
    }
  }

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    const viewport = viewportRef.current
    if (!drag || !viewport || drag.pointerId !== event.pointerId) return
    const dx = event.clientX - drag.startX
    const dy = event.clientY - drag.startY
    if (!drag.moved) {
      if (Math.hypot(dx, dy) < PAN_DRAG_THRESHOLD_PX) return
      drag.moved = true
      setDragging(true)
      viewport.setPointerCapture?.(event.pointerId)
    }
    const maxScrollX = Math.max(0, viewport.scrollWidth - viewport.clientWidth)
    const maxScrollY = Math.max(
      0,
      viewport.scrollHeight - viewport.clientHeight,
    )
    const imgRect = imageRef.current?.getBoundingClientRect()
    const visualWidth =
      imgRect && imgRect.width > 0
        ? imgRect.width
        : rotatedQuarter
          ? (renderedHeight ?? 0)
          : (renderedWidth ?? 0)
    const visualHeight =
      imgRect && imgRect.height > 0
        ? imgRect.height
        : rotatedQuarter
          ? (renderedWidth ?? 0)
          : (renderedHeight ?? 0)
    const nextX = splitDragOffset(
      drag.startPanX - drag.startScrollLeft + dx,
      maxScrollX,
      viewport.clientWidth,
      visualWidth,
    )
    const nextY = splitDragOffset(
      drag.startPanY - drag.startScrollTop + dy,
      maxScrollY,
      viewport.clientHeight,
      visualHeight,
    )
    viewport.scrollLeft = nextX.scroll
    viewport.scrollTop = nextY.scroll
    setPan((current) =>
      current.x === nextX.pan && current.y === nextY.pan
        ? current
        : { x: nextX.pan, y: nextY.pan },
    )
  }

  const endDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    const viewport = viewportRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    if (drag.moved) {
      clearSuppressedBackdropClick()
      if (event.type !== "pointercancel") {
        suppressBackdropClickRef.current = true
        // Reset after the current event turn so a drag that never dispatches a
        // synthetic click (e.g. released outside) cannot swallow the next click.
        suppressTimerRef.current = scheduleTimer(() => {
          suppressTimerRef.current = undefined
          suppressBackdropClickRef.current = false
        }, 0)
      }
      if (viewport?.hasPointerCapture?.(event.pointerId))
        viewport.releasePointerCapture(event.pointerId)
      setDragging(false)
    }
    dragRef.current = undefined
  }

  const rotationMargins =
    rotatedQuarter &&
    renderedWidth !== undefined &&
    renderedHeight !== undefined
      ? {
          marginInline: (renderedHeight - renderedWidth) / 2,
          marginBlock: (renderedWidth - renderedHeight) / 2,
        }
      : undefined

  const transforms: string[] = []
  if (pan.x !== 0 || pan.y !== 0)
    transforms.push(`translate3d(${pan.x}px, ${pan.y}px, 0)`)
  if (rotation !== 0) transforms.push(`rotate(${rotation}deg)`)
  const transform = transforms.length > 0 ? transforms.join(" ") : undefined

  const imageStyle =
    renderedWidth === undefined
      ? {
          maxWidth: "100%",
          maxHeight: "100%",
          ...(transform === undefined ? {} : { transform }),
        }
      : {
          width: renderedWidth,
          maxWidth: "none",
          ...(transform === undefined ? {} : { transform }),
          ...rotationMargins,
        }

  const copyLabel =
    copyState === "copied"
      ? t("Copied image")
      : copyState === "copying"
        ? t("Copying image…")
        : t("Copy image")

  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: Native cancel, keyboard shortcuts, and the close button handle keyboard interaction.
    <dialog
      ref={dialogRef}
      aria-label={t("Preview {0}", name)}
      className="fixed inset-0 m-0 h-dvh max-h-none w-screen max-w-none border-0 bg-black/85 p-0 open:flex open:flex-col"
      onCancel={(event) => {
        event.preventDefault()
        onClose()
      }}
      onClick={(event) => {
        if (suppressBackdropClickRef.current) {
          clearSuppressedBackdropClick()
          return
        }
        if (
          event.target instanceof HTMLElement &&
          event.target.dataset.backdrop !== undefined
        )
          onClose()
      }}
    >
      <div
        data-backdrop
        className="relative flex items-center justify-end p-4"
      >
        <div
          data-backdrop
          className="pointer-events-none absolute inset-x-24 flex justify-center"
        >
          <div className="flex max-w-full items-center gap-2 rounded-full bg-white/10 px-3.5 py-1.5 text-xs text-white/90 backdrop-blur-md">
            <span className="truncate font-medium">{name}</span>
            {naturalSize === undefined ? null : (
              <span className="shrink-0 text-white/60 tabular-nums">
                {naturalSize.width} × {naturalSize.height}
              </span>
            )}
          </div>
        </div>
        <button
          type="button"
          aria-label={t("Close preview")}
          title={t("Close preview")}
          onClick={onClose}
          className="relative z-10 grid size-10 place-items-center rounded-full bg-white/10 text-white transition-colors hover:bg-white/20"
        >
          <X className="size-5" />
        </button>
      </div>
      <div
        ref={viewportRef}
        data-backdrop
        className={`grid min-h-0 flex-1 overflow-auto px-10 pb-4 select-none ${
          dragging ? "cursor-grabbing" : ""
        }`}
        style={{ placeItems: "safe center" }}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
      >
        <img
          ref={imageRef}
          src={src}
          alt={name}
          draggable={false}
          onLoad={measure}
          onDoubleClick={handleDoubleClick}
          className={`rounded-lg ${dragging ? "cursor-grabbing" : "cursor-grab"}`}
          style={imageStyle}
        />
      </div>
      <div
        data-backdrop
        className="flex flex-col items-center gap-2 px-4 pb-6"
      >
        {feedback === undefined ? null : (
          <p
            role="status"
            className="rounded-full bg-black/80 px-3 py-1 text-xs text-white/90 shadow-md ring-1 ring-white/15"
          >
            {feedback}
          </p>
        )}
        <div className="flex items-center gap-1 rounded-full bg-white/95 px-2 py-1.5 text-sm text-black shadow-lg">
          <button
            type="button"
            aria-label={t("Zoom out")}
            title={t("Zoom out")}
            disabled={zoomFactor <= ZOOM_MIN}
            onClick={zoomOut}
            className="grid size-8 place-items-center rounded-full transition-colors hover:bg-black/10 disabled:opacity-40"
          >
            <Minus className="size-4" />
          </button>
          <button
            type="button"
            aria-label={t("Reset zoom")}
            title={t("Reset zoom")}
            onClick={resetZoom}
            className="min-w-12 rounded-full px-1 py-1 text-center text-[13px] font-medium tabular-nums transition-colors hover:bg-black/10"
          >
            {Math.round(zoomFactor * 100)}%
          </button>
          <button
            type="button"
            aria-label={t("Actual size")}
            title={t("Actual size")}
            aria-pressed={zoom === "actual"}
            disabled={naturalSize === undefined || fittedWidth === undefined}
            onClick={setActualSize}
            className={`rounded-full px-2 py-1 text-[13px] font-medium transition-colors hover:bg-black/10 disabled:opacity-40 ${
              zoom === "actual" ? "bg-black/12" : ""
            }`}
          >
            1:1
          </button>
          <button
            type="button"
            aria-label={t("Zoom in")}
            title={t("Zoom in")}
            disabled={zoomFactor >= effectiveZoomMax}
            onClick={zoomIn}
            className="grid size-8 place-items-center rounded-full transition-colors hover:bg-black/10 disabled:opacity-40"
          >
            <Plus className="size-4" />
          </button>
          <span
            aria-hidden="true"
            className="mx-1 h-4 w-px bg-black/15"
          />
          <button
            type="button"
            aria-label={t("Rotate image")}
            title={t("Rotate image")}
            onClick={() => rotateBy(90)}
            className="grid size-8 place-items-center rounded-full transition-colors hover:bg-black/10"
          >
            <RotateCw className="size-4" />
          </button>
          <button
            type="button"
            aria-label={copyLabel}
            title={copyLabel}
            disabled={copyState === "copying"}
            onClick={() => void handleCopy()}
            className="grid size-8 place-items-center rounded-full transition-colors hover:bg-black/10 disabled:opacity-40"
          >
            {copyState === "copying" ? (
              <LoaderCircle ref={spinActivityIcon} className="size-4" />
            ) : copyState === "copied" ? (
              <Check className="size-4 text-emerald-700" />
            ) : (
              <Copy className="size-4" />
            )}
          </button>
          <button
            type="button"
            aria-label={t("Download image")}
            title={t("Download image")}
            disabled={downloading}
            onClick={() => void handleDownload()}
            className="grid size-8 place-items-center rounded-full transition-colors hover:bg-black/10 disabled:opacity-40"
          >
            <Download className="size-4" />
          </button>
        </div>
      </div>
    </dialog>
  )
}
