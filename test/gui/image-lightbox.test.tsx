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
  return {
    ...view,
    image,
    viewport,
    dialog: screen.getByRole("dialog"),
    onClose,
  }
}

describe("ImageLightbox interactions", () => {
  it("copies PNG bytes via the native bridge, supports Cmd+C, and reports failures cleanly", async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(pngBytes, { headers: { "content-type": "image/png" } }),
      ),
    )
    const copied = Promise.withResolvers<void>()
    const writeClipboardImage = vi
      .fn<(_data: Uint8Array) => Promise<void>>()
      .mockImplementationOnce(async () => copied.resolve())
      .mockRejectedValueOnce(new Error("clipboard busy"))
    Object.defineProperty(window, "yakitoriDesktop", {
      configurable: true,
      value: {
        writeClipboardText: vi.fn(async () => {}),
        writeClipboardImage,
      },
    })

    const { unmount } = setupLoadedLightbox()
    // The button can change before the window shortcut effect has replaced
    // its busy handler. Flush the completed clipboard operation and effects.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copy image" }))
      await copied.promise
    })
    expect(screen.getByRole("button", { name: "Copied image" })).toBeDefined()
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
          new Response(jpegBytes, {
            headers: { "content-type": "image/jpeg" },
          }),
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
})
