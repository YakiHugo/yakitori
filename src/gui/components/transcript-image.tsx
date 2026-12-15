import { useState } from "react"
import { createPortal } from "react-dom"
import { ImageLightbox } from "./image-lightbox.tsx"

export function TranscriptImage({
  src,
  alt,
  title,
  width,
  height,
  preview = true,
  onError,
}: Readonly<{
  src: string | undefined
  alt: string
  title?: string | undefined
  width?: number | undefined
  height?: number | undefined
  preview?: boolean
  onError?: () => boolean | undefined
}>) {
  const [failedSrc, setFailedSrc] = useState<string>()
  const [previewOpen, setPreviewOpen] = useState(false)
  if (src === undefined || src === failedSrc)
    return (
      <span
        data-find-ignore
        className="inline-flex rounded border px-2 py-1 text-sm text-muted-foreground"
      >
        {alt ? `Image unavailable · ${alt}` : "Image unavailable"}
      </span>
    )

  const name = alt || "image"
  const frame = "inline-block w-fit max-w-[min(100%,15rem)] align-middle"
  const image = (
    <img
      src={src}
      alt={alt}
      title={title}
      width={width}
      height={height}
      loading="lazy"
      decoding="async"
      onError={() => {
        if (onError?.() === true) return
        setFailedSrc(src)
      }}
      className="block h-auto max-h-40 max-w-full rounded-lg object-contain"
    />
  )

  return preview ? (
    <>
      <button
        type="button"
        aria-label={`Preview ${name}`}
        aria-haspopup="dialog"
        onClick={() => setPreviewOpen(true)}
        className={`${frame} cursor-zoom-in rounded-lg hover:outline hover:outline-border focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring`}
      >
        {image}
      </button>
      {previewOpen
        ? createPortal(
            <ImageLightbox
              src={src}
              name={name}
              onClose={() => setPreviewOpen(false)}
            />,
            document.body,
          )
        : null}
    </>
  ) : (
    <span className={frame}>{image}</span>
  )
}
