const imageTypes = new Map([
  [".apng", "image/png"],
  [".avif", "image/avif"],
  [".bmp", "image/bmp"],
  [".gif", "image/gif"],
  [".ico", "image/x-icon"],
  [".jfif", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".jpg", "image/jpeg"],
  [".png", "image/png"],
  [".svg", "image/svg+xml"],
  [".tif", "image/tiff"],
  [".tiff", "image/tiff"],
  [".webp", "image/webp"],
])

export function workspaceImageMime(path: string): string | undefined {
  return imageTypes.get(path.slice(path.lastIndexOf(".")).toLowerCase())
}

const mediaTypes = new Map([
  [".mp4", "video/mp4"],
  [".m4v", "video/mp4"],
  [".mov", "video/quicktime"],
  [".webm", "video/webm"],
  [".ogv", "video/ogg"],
  [".mp3", "audio/mpeg"],
  [".m4a", "audio/mp4"],
  [".aac", "audio/aac"],
  [".wav", "audio/wav"],
  [".flac", "audio/flac"],
  [".ogg", "audio/ogg"],
  [".oga", "audio/ogg"],
  [".opus", "audio/ogg"],
  [".weba", "audio/webm"],
  [".webm-audio", "audio/webm"],
])

export function workspaceMediaMime(path: string): string | undefined {
  return mediaTypes.get(path.slice(path.lastIndexOf(".")).toLowerCase())
}
