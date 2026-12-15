import { useState } from "react"
import { createRoot } from "react-dom/client"
import { ImageLightbox } from "../../../src/gui/components/image-lightbox.tsx"
import "../../../src/gui/styles/globals.css"

const params = new URLSearchParams(window.location.search)

// Create a crisp 1400x900 PNG data URL via canvas so real Chromium tests
// exercise PNG/canvas decode, pinch zoom, drag-to-pan, rotate, copy & download.
function createSampleImageDataUrl(): string {
  const canvas = document.createElement("canvas")
  canvas.width = 1400
  canvas.height = 900
  const ctx = canvas.getContext("2d")
  if (!ctx) return ""
  ctx.fillStyle = "#111318"
  ctx.fillRect(0, 0, 1400, 900)
  // Mock settings panel card so screenshots look realistic and inspectable.
  ctx.fillStyle = "#1b1e26"
  ctx.fillRect(60, 60, 1280, 780)
  ctx.strokeStyle = "#2f3542"
  ctx.lineWidth = 2
  ctx.strokeRect(60, 60, 1280, 780)
  ctx.fillStyle = "#f4f6fb"
  ctx.font = "600 32px -apple-system, BlinkMacSystemFont, sans-serif"
  ctx.fillText("Settings · Appearance & Layout", 110, 140)
  for (let row = 0; row < 5; row += 1) {
    const y = 210 + row * 115
    ctx.fillStyle = "#222631"
    ctx.fillRect(110, y, 1180, 88)
    ctx.fillStyle = "#e2e8f0"
    ctx.font = "500 22px -apple-system, BlinkMacSystemFont, sans-serif"
    ctx.fillText(`Configuration option ${row + 1}`, 144, y + 42)
    ctx.fillStyle = "#94a3b8"
    ctx.font = "400 16px -apple-system, BlinkMacSystemFont, sans-serif"
    ctx.fillText("Fine-grained detail for zoom & pixel inspection", 144, y + 68)
    ctx.fillStyle = "#3b82f6"
    ctx.fillRect(1130, y + 24, 120, 40)
    ctx.fillStyle = "#ffffff"
    ctx.font = "600 16px -apple-system, BlinkMacSystemFont, sans-serif"
    ctx.fillText("Configure", 1152, y + 50)
  }
  return canvas.toDataURL("image/png")
}

const sampleSrc = createSampleImageDataUrl()

function Fixture() {
  const [open, setOpen] = useState(params.get("open") !== "0")
  return (
    <div className="dark flex h-dvh flex-col items-end justify-center gap-3 bg-[#0c0d10] p-12 text-white">
      <button
        type="button"
        aria-label="Preview screenshot-design.png"
        onClick={() => setOpen(true)}
        className="overflow-hidden rounded-2xl border border-blue-400/70"
      >
        <img
          src={sampleSrc}
          alt="screenshot-design.png"
          className="block h-44 w-64 object-cover"
        />
      </button>
      {open ? (
        <ImageLightbox
          src={sampleSrc}
          name="screenshot-design.png"
          onClose={() => setOpen(false)}
        />
      ) : null}
    </div>
  )
}

const root = document.getElementById("app")
if (!root) throw new Error("Missing renderer fixture root")
createRoot(root).render(<Fixture />)
