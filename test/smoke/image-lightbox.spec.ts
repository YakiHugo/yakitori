import { expect, test } from "@playwright/test"
import { createServer, type ViteDevServer } from "vite"

let server: ViteDevServer
let baseUrl: string

test.beforeAll(async () => {
  server = await createServer({ server: { host: "127.0.0.1", port: 0 } })
  await server.listen()
  const address = server.httpServer?.address()
  if (!address || typeof address === "string")
    throw new Error("Missing renderer address")
  baseUrl = `http://127.0.0.1:${address.port}/test/smoke/renderer/image-lightbox.html`
})

test.afterAll(async () => {
  await server?.close()
})

test("supports trackpad pinch zoom, drag-to-pan, double-click, rotate, copy, download, and shortcuts", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1200, height: 800 })
  await page.addInitScript(() => {
    const writes: number[][] = []
    Object.defineProperty(window, "__copiedImages", { value: writes })
    Object.defineProperty(window, "yakitoriDesktop", {
      configurable: true,
      value: {
        writeClipboardText: async () => {},
        writeClipboardImage: async (data: Uint8Array) => {
          writes.push(Array.from(data.slice(0, 8)))
        },
      },
    })
  })

  await page.goto(`${baseUrl}?open=0`)
  const trigger = page.getByRole("button", {
    name: "Preview screenshot-design.png",
  })
  await trigger.click()
  const dialog = page.getByRole("dialog", {
    name: "Preview screenshot-design.png",
  })
  await expect(dialog).toBeVisible()
  await expect(
    dialog.getByRole("button", { name: "Close preview", exact: true }),
  ).toBeFocused()
  await expect(dialog.getByText("1400 × 900")).toBeVisible()

  const image = dialog.getByRole("img", { name: "screenshot-design.png" })
  const initialBox = await image.boundingBox()
  if (!initialBox) throw new Error("Missing image bounding box")
  expect(initialBox.width).toBeGreaterThan(500)
  expect(initialBox.width).toBeLessThan(1200)

  // Dragging works immediately at 100% fit without zooming in first.
  const cx = initialBox.x + initialBox.width / 2
  const cy = initialBox.y + initialBox.height / 2
  await page.mouse.move(cx, cy)
  await page.mouse.down()
  await page.mouse.move(cx + 120, cy + 70, { steps: 6 })
  await page.mouse.up()
  await expect(dialog).toBeVisible()
  const pannedAtFit = await image.boundingBox()
  if (!pannedAtFit) throw new Error("Missing panned image box")
  expect(pannedAtFit.x).toBeGreaterThan(initialBox.x + 100)
  expect(pannedAtFit.y).toBeGreaterThan(initialBox.y + 50)

  // Reset zoom recenters the image cleanly.
  await dialog.getByRole("button", { name: "Reset zoom" }).click()
  await expect
    .poll(async () => {
      const box = await image.boundingBox()
      return box ? Math.abs(box.x - initialBox.x) : 999
    })
    .toBeLessThan(2)

  // Trackpad pinch (ctrlKey + wheel) zooms in around pointer without zooming page.
  await dialog.evaluate((el) => {
    const img = el.querySelector("img")
    const rect = img?.getBoundingClientRect()
    if (!rect) return
    const clientX = rect.left + rect.width * 0.75
    const clientY = rect.top + rect.height * 0.25
    for (let i = 0; i < 6; i += 1) {
      el.dispatchEvent(
        new WheelEvent("wheel", {
          deltaY: -15,
          ctrlKey: true,
          clientX,
          clientY,
          bubbles: true,
          cancelable: true,
        }),
      )
    }
  })

  const pinchedBox = await image.boundingBox()
  if (!pinchedBox) throw new Error("Missing pinched image box")
  expect(pinchedBox.width).toBeGreaterThan(initialBox.width * 1.8)

  // Drag-to-pan scrolls the viewport and does not dismiss the dialog.
  const scrollBeforeDrag = await image.evaluate((img) => {
    const vp = img.parentElement
    if (!vp) throw new Error("Missing viewport")
    vp.scrollTo(200, 150)
    return { left: vp.scrollLeft, top: vp.scrollTop }
  })
  await page.mouse.move(600, 400)
  await page.mouse.down()
  await page.mouse.move(480, 320, { steps: 6 })
  await page.mouse.up()
  await expect(dialog).toBeVisible()
  const scrollAfterDrag = await image.evaluate((img) => {
    const vp = img.parentElement
    if (!vp) throw new Error("Missing viewport")
    return { left: vp.scrollLeft, top: vp.scrollTop }
  })
  expect(scrollAfterDrag.left).toBeGreaterThan(scrollBeforeDrag.left + 80)
  expect(scrollAfterDrag.top).toBeGreaterThan(scrollBeforeDrag.top + 50)

  // Double-click while zoomed resets to fit.
  await image.dblclick()
  await expect
    .poll(async () => {
      const box = await image.boundingBox()
      return box ? Math.abs(box.width - initialBox.width) : 999
    })
    .toBeLessThan(2)

  // Rotate 90 degrees clockwise and verify the image still fits inside viewport.
  await dialog.getByRole("button", { name: "Rotate image" }).click()
  await expect
    .poll(async () =>
      image.evaluate((node) => {
        const vp = node.parentElement
        if (!vp) return false
        const imgRect = node.getBoundingClientRect()
        const vpRect = vp.getBoundingClientRect()
        return (
          imgRect.height > imgRect.width &&
          imgRect.top >= vpRect.top - 1 &&
          imgRect.bottom <= vpRect.bottom + 1
        )
      }),
    )
    .toBe(true)

  // Copy rotated image produces real PNG signature bytes via native bridge.
  await dialog.getByRole("button", { name: "Copy image" }).click()
  await expect(
    dialog.getByRole("button", { name: "Copied image" }),
  ).toBeVisible()
  const copiedHeaders = await page.evaluate(
    () => (window as unknown as { __copiedImages: number[][] }).__copiedImages,
  )
  expect(copiedHeaders).toHaveLength(1)
  expect(copiedHeaders[0]).toEqual([137, 80, 78, 71, 13, 10, 26, 10])

  // Download image triggers a real browser download with .png filename.
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    dialog.getByRole("button", { name: "Download image" }).click(),
  ])
  expect(download.suggestedFilename()).toBe("screenshot-design.png")

  // Keyboard Escape closes the dialog and restores focus to trigger thumbnail.
  await page.keyboard.press("Escape")
  await expect(dialog).toHaveCount(0)
  await expect(
    page.getByRole("button", { name: "Preview screenshot-design.png" }),
  ).toBeFocused()
})

test("clears macOS titlebar drag region while open so the close button responds on the first click", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1200, height: 800 })
  await page.goto(`${baseUrl}?open=0`)

  await page.evaluate(() => {
    document.documentElement.dataset.desktop = "macos"
    const titlebar = document.createElement("header")
    titlebar.className = "window-titlebar"
    document.body.prepend(titlebar)
  })

  const appRegion = () =>
    page.evaluate(() => {
      const titlebar = document.querySelector(".window-titlebar")
      const dialog = document.querySelector("dialog[open]")
      return {
        titlebar: titlebar
          ? getComputedStyle(titlebar).getPropertyValue("-webkit-app-region")
          : "",
        dialog: dialog
          ? getComputedStyle(dialog).getPropertyValue("-webkit-app-region")
          : "",
      }
    })

  expect((await appRegion()).titlebar).toBe("drag")

  const trigger = page.getByRole("button", {
    name: "Preview screenshot-design.png",
  })
  await trigger.click()

  const dialog = page.getByRole("dialog", {
    name: "Preview screenshot-design.png",
  })
  await expect(dialog).toBeVisible()
  expect(await appRegion()).toEqual({
    titlebar: "no-drag",
    dialog: "no-drag",
  })

  const closeButton = dialog.getByRole("button", {
    name: "Close preview",
    exact: true,
  })
  await closeButton.click()
  await expect(dialog).toHaveCount(0)
  await expect(trigger).toBeFocused()
  expect((await appRegion()).titlebar).toBe("drag")
})
