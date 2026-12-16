// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import { ActivitySpinner } from "../../src/gui/components/activity-spinner.tsx"
import { ImageLightbox } from "../../src/gui/components/image-lightbox.tsx"
import { TurnActivityLabel } from "../../src/gui/components/turn-activity-label.tsx"

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

function activityViewport() {
  vi.useFakeTimers()
  const intersections = new Map<Element, (visible: boolean) => void>()
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(
        private readonly notify: (
          entries: Partial<IntersectionObserverEntry>[],
        ) => void,
      ) {}
      observe(target: Element) {
        intersections.set(target, (isIntersecting) =>
          this.notify([{ target, isIntersecting }]),
        )
      }
      unobserve(target: Element) {
        intersections.delete(target)
      }
      disconnect() {}
    },
  )
  return (node: Element, visible: boolean) => {
    const change = intersections.get(node)
    if (!change) throw new Error("Missing activity observer")
    change(visible)
  }
}

it("shares one timer across visible indicators and stops when all are hidden", () => {
  const show = activityViewport()
  const { unmount } = render(
    <>
      <ActivitySpinner label="One" />
      <ActivitySpinner label="Two" />
    </>,
  )
  const first = screen.getByRole("status", { name: "One" })
  const second = screen.getByRole("status", { name: "Two" })
  show(first, true)
  show(second, true)
  expect(vi.getTimerCount()).toBe(1)
  vi.advanceTimersByTime(100)
  expect(first.textContent).toBe("⠙")
  expect(second.textContent).toBe("⠙")
  show(first, false)
  vi.advanceTimersByTime(100)
  expect(first.textContent).toBe("⠋")
  expect(second.textContent).toBe("⠹")
  show(second, false)
  expect(vi.getTimerCount()).toBe(0)
  show(first, true)
  vi.advanceTimersByTime(1000)
  expect(first.textContent).toBe("⠋")
  unmount()
  expect(vi.getTimerCount()).toBe(0)
})

it("only resumes visible activity when both page and motion settings allow it", () => {
  const show = activityViewport()
  const media = window.matchMedia("(prefers-reduced-motion: reduce)")
  const reduced = vi.spyOn(media, "matches", "get").mockReturnValue(true)
  vi.spyOn(window, "matchMedia").mockReturnValue(media)
  render(<ActivitySpinner />)
  const spinner = screen.getByRole("status")
  show(spinner, true)
  expect(vi.getTimerCount()).toBe(0)
  reduced.mockReturnValue(false)
  media.dispatchEvent(new Event("change"))
  vi.advanceTimersByTime(100)
  expect(spinner.textContent).toBe("⠙")
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true)
  document.dispatchEvent(new Event("visibilitychange"))
  expect(vi.getTimerCount()).toBe(0)
  hidden.mockReturnValue(false)
  document.dispatchEvent(new Event("visibilitychange"))
  vi.advanceTimersByTime(100)
  expect(spinner.textContent).toBe("⠙")
  reduced.mockReturnValue(true)
  media.dispatchEvent(new Event("change"))
  expect(spinner.textContent).toBe("⠋")
  expect(vi.getTimerCount()).toBe(0)
})

it("leaves the label still between sweeps and clears motion on completion", () => {
  const show = activityViewport()
  const props = { id: "work", timing: undefined, retry: undefined }
  const { rerender } = render(<TurnActivityLabel {...props} active />)
  const label = screen.getByRole("status")
  show(label, true)
  const position = () => label.style.backgroundPosition
  vi.advanceTimersByTime(500)
  expect(position()).toBe("")
  vi.advanceTimersByTime(500)
  expect(position()).not.toBe("")
  vi.advanceTimersByTime(600)
  expect(position()).toBe("")
  vi.advanceTimersByTime(1900)
  expect(position()).toBe("")
  vi.advanceTimersByTime(500)
  expect(position()).not.toBe("")
  rerender(<TurnActivityLabel {...props} active={false} />)
  expect(position()).toBe("")
  expect(vi.getTimerCount()).toBe(0)
})

it("fits a loaded image, bounds zoom, and closes its native dialog on unmount", () => {
  const onClose = vi.fn()
  const { unmount } = render(
    <ImageLightbox
      src="https://example.com/image.png"
      name="sample"
      onClose={onClose}
    />,
  )
  const image = screen.getByRole("img", { name: "sample" })
  Object.defineProperties(image, {
    naturalWidth: { value: 1200 },
    naturalHeight: { value: 600 },
  })
  const parent = image.parentElement
  if (!parent) throw new Error("Expected image viewport")
  Object.defineProperties(parent, {
    clientWidth: { value: 800 },
    clientHeight: { value: 300 },
  })
  fireEvent.load(image)
  expect(image.style.width).toBe("600px")
  fireEvent.click(screen.getByRole("button", { name: "Zoom in" }))
  expect(image.style.width).toBe("750px")
  for (let count = 0; count < 30; count += 1)
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }))
  expect(screen.getByRole("button", { name: "Zoom in" })).toHaveProperty(
    "disabled",
    true,
  )
  expect(image.style.width).toBe("3000px")
  fireEvent.click(screen.getByRole("button", { name: "Reset zoom" }))
  expect(image.style.width).toBe("600px")
  const dialog = screen.getByRole("dialog") as HTMLDialogElement
  expect(dialog.open).toBe(true)
  fireEvent(dialog, new Event("cancel", { cancelable: true }))
  expect(onClose).toHaveBeenCalledTimes(1)
  unmount()
  expect(dialog.open).toBe(false)
})

it("refits after viewport changes while preserving actual-size pixels", () => {
  const addListener = vi.spyOn(window, "addEventListener")
  const removeListener = vi.spyOn(window, "removeEventListener")
  const { unmount } = render(
    <ImageLightbox
      src="diagram.svg"
      name="resizable diagram"
      onClose={() => {}}
    />,
  )
  const image = screen.getByRole("img", { name: "resizable diagram" })
  Object.defineProperties(image, {
    naturalWidth: { value: 1200 },
    naturalHeight: { value: 600 },
  })
  const viewport = image.parentElement
  if (!viewport) throw new Error("Expected image viewport")
  let width = 800
  let height = 600
  Object.defineProperties(viewport, {
    clientWidth: { get: () => width },
    clientHeight: { get: () => height },
  })
  viewport.style.padding = "0px 40px 16px"
  fireEvent.load(image)
  expect(image.style.width).toBe("720px")

  width = 400
  fireEvent(window, new Event("resize"))
  fireEvent.click(screen.getByRole("button", { name: "Reset zoom" }))
  expect(image.style.width).toBe("320px")

  fireEvent.click(screen.getByRole("button", { name: "Actual size" }))
  expect(image.style.width).toBe("1200px")
  height = 116
  fireEvent(window, new Event("resize"))
  expect(image.style.width).toBe("1200px")
  fireEvent.click(screen.getByRole("button", { name: "Reset zoom" }))
  expect(image.style.width).toBe("200px")

  width = 1000
  height = 816
  fireEvent(window, new Event("resize"))
  expect(image.style.width).toBe("920px")

  // Reset takes a fresh measurement even if a resize notification is pending.
  width = 300
  fireEvent.click(screen.getByRole("button", { name: "Reset zoom" }))
  expect(image.style.width).toBe("220px")
  const resizeListener = addListener.mock.calls.find(
    ([event]) => event === "resize",
  )?.[1]
  expect(resizeListener).toBeTypeOf("function")
  unmount()
  expect(removeListener).toHaveBeenCalledWith("resize", resizeListener)
})
