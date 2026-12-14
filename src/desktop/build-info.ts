import type { DesktopBuildInfo } from "../protocol/desktop-update.ts"

const repository = "YakiHugo/yakitori"

export function parseDesktopBuildInfo(value: unknown): DesktopBuildInfo {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("Desktop build identity must be an object.")
  const build = value as Record<string, unknown>
  if (
    build.repository !== repository ||
    typeof build.version !== "string" ||
    build.version.length === 0 ||
    typeof build.commit !== "string" ||
    !/^[a-f0-9]{40}$/.test(build.commit) ||
    typeof build.dirty !== "boolean" ||
    typeof build.builtAt !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T/.test(build.builtAt) ||
    !Number.isFinite(Date.parse(build.builtAt)) ||
    build.platform !== "darwin" ||
    build.arch !== "arm64"
  ) {
    throw new Error(
      "Desktop build identity is invalid or outside the trusted repository/platform.",
    )
  }
  return {
    repository: build.repository,
    version: build.version,
    commit: build.commit,
    dirty: build.dirty,
    builtAt: build.builtAt,
    platform: build.platform,
    arch: build.arch,
  }
}
