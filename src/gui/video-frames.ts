import { translate } from "./i18n/use-translation.ts"

// Decode the staged snapshot. A Blob URL keeps the canvas origin-clean
// even with a separate GUI dev server.
export async function sampleVideo(url: string, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(30_000)
  const deadline = signal ? AbortSignal.any([timeout, signal]) : timeout
  const failure = () =>
    new Error(
      translate(
        "Could not decode this video. Try MP4 (H.264) or WebM (VP8/VP9).",
      ),
    )
  const response = await fetch(url, { signal: deadline })
  if (!response.ok) throw failure()
  const source = URL.createObjectURL(await response.blob())
  const video = document.createElement("video")
  video.muted = true
  video.preload = "auto"
  function wait(
    event: "loadeddata" | "seeked" | "durationchange",
    start: () => void,
  ) {
    deadline.throwIfAborted()
    const listeners = new AbortController()
    return new Promise<void>((resolve, reject) => {
      const options = { signal: listeners.signal }
      // Chromium may signal loadeddata or seeked while drawImage still sees
      // a blank canvas or the previous frame. Subscribe before starting the
      // operation so that either notification can arrive first.
      let ready = false
      let presented =
        event === "durationchange" ||
        typeof video.requestVideoFrameCallback !== "function"
      if (!presented) {
        const id = video.requestVideoFrameCallback(() => {
          presented = true
          if (ready) resolve()
        })
        listeners.signal.addEventListener("abort", () =>
          video.cancelVideoFrameCallback(id),
        )
      }
      video.addEventListener(
        event,
        () => {
          ready = true
          if (presented) resolve()
        },
        options,
      )
      video.addEventListener("error", () => reject(failure()), options)
      deadline.addEventListener("abort", () => reject(failure()), options)
      start()
    }).finally(() => listeners.abort())
  }
  try {
    await wait("loadeddata", () => {
      video.src = source
    })
    // MediaRecorder WebM clips can omit the duration until the first end seek.
    if (video.duration === Infinity)
      await wait("durationchange", () => {
        video.currentTime = Number.MAX_SAFE_INTEGER
      })
    const { duration, videoWidth, videoHeight } = video
    if (
      !(duration > 0 && Number.isFinite(duration) && videoWidth && videoHeight)
    )
      throw failure()
    // One JPEG and at most a 1920² RGBA canvas (~14 MiB) per decoder.
    // Preserve more detail per frame for short clips.
    const samples = Math.min(9, Math.max(2, Math.ceil(duration * 2)))
    const columns = Math.ceil(Math.sqrt(samples))
    const rows = Math.ceil(samples / columns)
    const count = rows * columns
    const scale = Math.min(
      1920 / columns / videoWidth,
      (1920 / rows - 30) / videoHeight,
    )
    const width = Math.max(1, Math.floor(videoWidth * scale))
    const height = Math.max(1, Math.floor(videoHeight * scale))
    const canvas = document.createElement("canvas")
    canvas.width = width * columns
    canvas.height = (height + 30) * rows
    const drawing = canvas.getContext("2d", { alpha: false })
    if (!drawing) throw failure()
    drawing.fillStyle = "white"
    drawing.font = "20px monospace"
    for (let i = 0; i < count; i++) {
      const time =
        (i * (duration - Math.min(0.04, duration / 10))) / (count - 1)
      if (video.currentTime !== time || video.seeking)
        await wait("seeked", () => {
          video.currentTime = time
        })
      const x = (i % columns) * width
      const y = Math.floor(i / columns) * (height + 30)
      drawing.drawImage(video, x, y, width, height)
      drawing.fillText(`${time.toFixed(2)}s`, x + 6, y + height + 22)
    }
    const data = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, "image/jpeg", 0.9),
    )
    if (!data) throw failure()
    return {
      durationMs: Math.max(1, Math.round(duration * 1000)),
      file: new File([data], "video-frames.jpg", { type: "image/jpeg" }),
    }
  } finally {
    video.removeAttribute("src")
    video.load()
    URL.revokeObjectURL(source)
  }
}
