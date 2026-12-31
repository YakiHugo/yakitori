import type { VideoAttachment } from "../protocol/asset-types.ts"

export function videoFrameDescription(video: VideoAttachment): string {
  return `[Video ${JSON.stringify(video.name)}, ${video.durationMs / 1000}s. The following image contains sampled frames ordered left to right, top to bottom, with timestamps in seconds. Audio and intervening frames are unavailable.]`
}
