// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { ImageLightbox } from "../../src/gui/components/image-lightbox.tsx"

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  Object.defineProperty(window, "yakitoriDesktop", {
    configurable: true,
    value: undefined,
  })
})

function setupLoadedLightbox(
  options: Readonly<{
    src?: string
    name?: string
    naturalWidth?: number
    naturalHeight?: number
    viewportWidth?: number
    viewportHeight?: number
    onClose?: () => void
  }> = {},
) {
  const onClose = options.onClose ?? vi.fn()
  const view = render(
    <ImageLightbox
      src={options.src ?? "https://example.com/design.png"}
      name={options.name ?? "design.png"}
      onClose={onClose}
    />,
  )
  const image = screen.getByRole("img", {
    name: options.name ?? "design.png",
  }) as HTMLImageElement
  const viewport = image.parentElement as HTMLDivElement
  Object.defineProperties(image, {
    complete: { configurable: true, value: true },
    naturalWidth: { configurable: true, value: options.naturalWidth ?? 1200 },
    naturalHeight: { configurable: true, value: options.naturalHeight ?? 600 },
  })
  Object.defineProperties(viewport, {
    clientWidth: { configurable: true, value: options.viewportWidth ?? 800 },
    clientHeight: { configurable: true, value: options.viewportHeight ?? 300 },
  })
  fireEvent.load(image)
  return { ...view, image, viewport, dialog: screen.getByRole("dialog"), onClose }
}

describe("ImageLightbox interactions", () => {
  it("zooms on trackpad pinch (ctrl+wheel), Cmd+wheel, and Safari gesture events without blocking normal scroll", () => {
    const { image, dialog } = setupLoadedLightbox()
    expect(image.style.width).toBe("600px")

    // Plain wheel without modifier lets the scroll container pan naturally.
    const plainWheel = new WheelEvent("wheel", {
      deltaY: -20,
      cancelable: true,
    })
    fireEvent(dialog, plainWheel)
    expect(plainWheel.defaultPrevented).toBe(false)
    expect(image.style.width).toBe("600px")

    // Trackpad pinch (ctrlKey + wheel) zooms in and prevents browser page zoom.
    const pinchIn = Object.assign(
      new WheelEvent("wheel", {
        deltaY: -20,
        cancelable: true,
      }),
      { ctrlKey: true },
    )
    fireEvent(dialog, pinchIn)
    expect(pinchIn.defaultPrevented).toBe(true)
    const zoomedInWidth = Number.parseFloat(image.style.width)
    expect(zoomedInWidth).toBeGreaterThan(600)

    // Cmd+wheel zooms out.
    const cmdWheelOut = Object.assign(
      new WheelEvent("wheel", {
        deltaY: 20,
        cancelable: true,
      }),
      { metaKey: true },
    )
    fireEvent(dialog, cmdWheelOut)
    expect(cmdWheelOut.defaultPrevented).toBe(true)
    expect(Number.parseFloat(image.style.width)).toBeCloseTo(600, 1)

    // Safari gesturestart/gesturechange scales from the gesture's starting zoom.
    const gestureStart = new Event("gesturestart", { cancelable: true })
    fireEvent(dialog, gestureStart)
    expect(gestureStart.defaultPrevented).toBe(true)
    const gestureChange = Object.assign(
      new Event("gesturechange", { cancelable: true }),
      { scale: 1.5 },
    )
    fireEvent(dialog, gestureChange)
    expect(gestureChange.defaultPrevented).toBe(true)
    expect(Number.parseFloat(image.style.width)).toBeCloseTo(900, 1)
  })

  it("allows dragging even at 100% fit, toggles zoom on double-click, and pans zoomed images without dismissing on release", () => {
    const { image, viewport, dialog, onClose } = setupLoadedLightbox({
      naturalWidth: 1200,
      naturalHeight: 600,
      viewportWidth: 800,
      viewportHeight: 300,
    })
    // Dragging works immediately at 100% fit even with zero scroll overflow.
    fireEvent.pointerDown(viewport, {
      pointerId: 1,
      button: 0,
      clientX: 300,
      clientY: 150,
    })
    fireEvent.pointerMove(viewport, {
      pointerId: 1,
      clientX: 390,
      clientY: 200,
    })
    fireEvent.pointerUp(viewport, { pointerId: 1, clientX: 390, clientY: 200 })
    expect(image.style.transform).toBe("translate3d(90px, 50px, 0)")
    // Releasing a drag over the backdrop must not close the lightbox.
    fireEvent.click(viewport)
    expect(onClose).not.toHaveBeenCalled()

    // Reset zoom recenters pan as well.
    fireEvent.click(screen.getByRole("button", { name: "Reset zoom" }))
    expect(image.style.transform).toBe("")

    // Fitted at 600px (1:1 is 200%, which is within [1.2, 2.5]).
    fireEvent.doubleClick(image)
    expect(image.style.width).toBe("1200px")

    // Simulate scrollable overflow and drag the viewport.
    Object.defineProperties(viewport, {
      scrollWidth: { configurable: true, value: 1400 },
      scrollHeight: { configurable: true, value: 800 },
    })
    viewport.scrollLeft = 200
    viewport.scrollTop = 100
    fireEvent.pointerDown(viewport, {
      pointerId: 2,
      button: 0,
      clientX: 300,
      clientY: 200,
    })
    fireEvent.pointerMove(viewport, {
      pointerId: 2,
      clientX: 240,
      clientY: 160,
    })
    expect(viewport.scrollLeft).toBe(260)
    expect(viewport.scrollTop).toBe(140)
    fireEvent.pointerUp(viewport, { pointerId: 2, clientX: 240, clientY: 160 })

    // The synthetic click right after dragging must not close the lightbox.
    fireEvent.click(viewport)
    expect(onClose).not.toHaveBeenCalled()

    // Double-clicking while zoomed resets back to fit.
    fireEvent.doubleClick(image)
    expect(image.style.width).toBe("600px")

    // A normal backdrop click still closes the lightbox.
    fireEvent.click(viewport)
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(dialog).toBeDefined()
  })

  it("rotates in 90-degree increments, refits rotated bounds, and responds to keyboard shortcuts", () => {
    const { image } = setupLoadedLightbox({
      naturalWidth: 1200,
      naturalHeight: 600,
      viewportWidth: 800,
      viewportHeight: 600,
    })
    expect(screen.getByText("1200 × 600")).toBeDefined()
    expect(image.style.width).toBe("800px")

    // Rotate 90deg clockwise: visual 600x1200 fits into 800x600 at 0.5 scale -> laid-out width 600px.
    fireEvent.click(screen.getByRole("button", { name: "Rotate image" }))
    expect(image.style.transform).toBe("rotate(90deg)")
    expect(image.style.width).toBe("600px")
    expect(image.style.marginInline).toBe("-150px")
    expect(image.style.marginBlock).toBe("150px")

    // Shift+R rotates counter-clockwise back to 0deg.
    fireEvent.keyDown(window, { key: "R", shiftKey: true })
    expect(image.style.transform).toBe("")
    expect(image.style.width).toBe("800px")

    // Keyboard zoom shortcuts: +, -, 1 (actual), 0 (reset).
    fireEvent.keyDown(window, { key: "+" })
    expect(image.style.width).toBe("1000px")
    fireEvent.keyDown(window, { key: "-" })
    expect(image.style.width).toBe("800px")
    fireEvent.keyDown(window, { key: "1" })
    expect(image.style.width).toBe("1200px")
    fireEvent.keyDown(window, { key: "0" })
    expect(image.style.width).toBe("800px")
  })

  it("copies PNG bytes via the native bridge, supports Cmd+C, and reports failures cleanly", async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(pngBytes, { headers: { "content-type": "image/png" } })),
    )
    const writeClipboardImage = vi
      .fn<(_data: Uint8Array) => Promise<void>>()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("clipboard busy"))
    Object.defineProperty(window, "yakitoriDesktop", {
      configurable: true,
      value: {
        writeClipboardText: vi.fn(async () => {}),
        writeClipboardImage,
      },
    })

    const { unmount } = setupLoadedLightbox()
    fireEvent.click(screen.getByRole("button", { name: "Copy image" }))
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Copied image" })).toBeDefined()
    })
    expect(writeClipboardImage).toHaveBeenCalledWith(pngBytes)

    // Cmd+C triggers copy too; second call rejects and shows status feedback.
    fireEvent.keyDown(window, { key: "c", metaKey: true })
    await waitFor(() => {
      expect(screen.getByRole("status").textContent).toBe(
        "Could not copy image.",
      )
    })

    // Unmounting clears all pending timers.
    unmount()
  })

  it("downloads the image with an inferred extension and supports Cmd+S", async () => {
    const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff])
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(jpegBytes, { headers: { "content-type": "image/jpeg" } }),
      ),
    )
    const createObjectUrl = vi
      .spyOn(URL, "createObjectURL")
      .mockReturnValue("blob:yakitori-test-image")
    const revokeObjectUrl = vi
      .spyOn(URL, "revokeObjectURL")
      .mockImplementation(() => {})
    const clicked: { href: string; download: string }[] = []
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      clicked.push({ href: this.href, download: this.download })
    })

    setupLoadedLightbox({ name: "Live computer preview" })
    fireEvent.click(screen.getByRole("button", { name: "Download image" }))
    await waitFor(() => {
      expect(clicked).toHaveLength(1)
      expect(
        screen.getByRole("button", { name: "Download image" }),
      ).toHaveProperty("disabled", false)
    })
    expect(clicked[0]).toEqual({
      href: "blob:yakitori-test-image",
      download: "Live computer preview.jpg",
    })
    expect(createObjectUrl).toHaveBeenCalledTimes(1)

    // Cmd+S also triggers download.
    const cmdS = new KeyboardEvent("keydown", {
      key: "s",
      metaKey: true,
      cancelable: true,
    })
    act(() => {
      window.dispatchEvent(cmdS)
    })
    expect(cmdS.defaultPrevented).toBe(true)
    await waitFor(() => {
      expect(clicked).toHaveLength(2)
    })
    expect(revokeObjectUrl).not.toHaveBeenCalled()
  })

  it("does not leave backdrop clicks suppressed after a cancelled or clickless drag", () => {
    vi.useFakeTimers()
    const { viewport, onClose } = setupLoadedLightbox()

    // Cancelled drags never emit a click event, so the next backdrop click must close immediately.
    fireEvent.pointerDown(viewport, {
      pointerId: 1,
      button: 0,
      clientX: 200,
      clientY: 150,
    })
    fireEvent.pointerMove(viewport, {
      pointerId: 1,
      clientX: 260,
      clientY: 180,
    })
    fireEvent.pointerCancel(viewport, {
      pointerId: 1,
      clientX: 260,
      clientY: 180,
    })
    fireEvent.click(viewport)
    expect(onClose).toHaveBeenCalledTimes(1)

    // A pointerUp that does not dispatch a synthetic click clears suppression after the event turn.
    fireEvent.pointerDown(viewport, {
      pointerId: 2,
      button: 0,
      clientX: 200,
      clientY: 150,
    })
    fireEvent.pointerMove(viewport, {
      pointerId: 2,
      clientX: 260,
      clientY: 180,
    })
    fireEvent.pointerUp(viewport, {
      pointerId: 2,
      clientX: 260,
      clientY: 180,
    })
    act(() => {
      vi.runOnlyPendingTimers()
    })
    fireEvent.click(viewport)
    expect(onClose).toHaveBeenCalledTimes(2)
  })
})
