import { execFile } from "node:child_process"
import { lstat, realpath } from "node:fs/promises"
import { devNull } from "node:os"
import { isAbsolute, join, relative, win32 } from "node:path"
import { promisify } from "node:util"
import { isJsonObject } from "../protocol/json.ts"
import { ToolLimitDefaults } from "../runtime/limits.ts"
import { createGrepTool } from "../runtime/tools/grep.ts"
import { createReadFileTool } from "../runtime/tools/read-file.ts"
import { textPreview } from "../runtime/tools/result-output.ts"
import { runRipgrepRecords } from "../runtime/tools/ripgrep.ts"

const read = createReadFileTool()
const grep = createGrepTool({}, (args, options) =>
  runRipgrepRecords(
    [
      "--no-config",
      "--no-follow",
      "--no-ignore-global",
      "--no-ignore-parent",
      "--iglob",
      "!.git",
      ...args,
    ],
    options,
  ),
)
const budget = {
  maxBytes: ToolLimitDefaults.toolPreviewBytes,
  maxLines: ToolLimitDefaults.toolPreviewLines,
}

export async function inspectGoalEvidence(
  input: Readonly<{
    workspace: string
    request: unknown
    signal: AbortSignal
    enabledTools: readonly string[]
  }>,
): Promise<string> {
  const { request, signal, enabledTools } = input
  signal.throwIfAborted()
  if (!isJsonObject(request))
    throw new Error("Expected a goal evidence request.")
  const { kind, path = kind === "read" ? undefined : "." } = request
  if (kind !== "read" && kind !== "search" && kind !== "diff")
    throw new Error("Unknown goal evidence operation.")
  const tool = { read: "read_file", search: "grep", diff: "exec_command" }[kind]
  if (!enabledTools.includes(tool))
    throw new Error(`${tool} is disabled for goal review.`)
  const fields =
    kind === "read" ? ["offset", "limit"] : kind === "search" ? ["pattern"] : []
  if (
    Object.keys(request).some(
      (key) => !["kind", "path", ...fields].includes(key),
    )
  )
    throw new Error("Unexpected goal evidence field.")
  if (
    kind === "search" &&
    (typeof request.pattern !== "string" ||
      !request.pattern ||
      request.pattern.includes("\0") ||
      Buffer.byteLength(request.pattern) > ToolLimitDefaults.commandTextBytes)
  )
    throw new Error("Expected a bounded, nonempty search pattern.")

  const root = await realpath(input.workspace)
  const file = await workspacePath(root, path, kind)
  signal.throwIfAborted()
  let text: string
  if (kind === "diff") {
    text = await trackedDiff(root, file, signal)
  } else {
    const context = { workspaceRoot: root, signal }
    const result =
      kind === "read"
        ? await read.execute(
            { path: file, offset: request.offset, limit: request.limit },
            context,
          )
        : await grep.execute(
            { path: file, pattern: request.pattern, output_mode: "content" },
            context,
          )
    signal.throwIfAborted()
    if (!result.ok)
      throw new Error(textPreview(result.message, budget, "[Error truncated]"))
    // Native read and grep also accept paths outside the workspace. Discard
    // their result if the resolved target changed after the scope check.
    if (!isJsonObject(result.output) || result.output.path !== file)
      throw new Error("The goal evidence path changed during inspection.")
    text = result.content
  }
  signal.throwIfAborted()
  return textPreview(text, budget, "[Evidence truncated]")
}

function unsafePath(path: string) {
  return (
    isAbsolute(path) ||
    win32.isAbsolute(path) ||
    /^[A-Za-z]:/.test(path) ||
    path
      .split(/[\\/]/)
      .some((part) => part === ".." || /^\.git[ .]*$/i.test(part))
  )
}

async function entryAt(path: string) {
  try {
    return await lstat(path)
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return undefined
    throw new Error("Goal evidence path is not accessible.", { cause: error })
  }
}

async function workspacePath(root: string, path: unknown, kind: string) {
  if (
    typeof path !== "string" ||
    !path.trim() ||
    Buffer.byteLength(path) > ToolLimitDefaults.commandTextBytes ||
    path.includes("\0") ||
    unsafePath(path)
  )
    throw new Error("Evidence requires a relative workspace path outside .git.")
  let target = root
  for (const part of path.split("/")) {
    if (!part || part === ".") continue
    const next = join(target, part)
    // A tracked deletion has no live file. Check every existing ancestor
    // before passing the missing filename to Git as a literal pathspec.
    if (!(await entryAt(next))) {
      if (kind === "diff") return path
      throw new Error("Goal evidence path does not exist.")
    }
    target = await realpath(next)
    if (unsafePath(relative(root, target)))
      throw new Error(
        "Goal evidence cannot leave the workspace or access .git.",
      )
  }
  const info = await lstat(target)
  if (!info.isFile() && !(kind !== "read" && info.isDirectory()))
    throw new Error(
      "Goal evidence requires a regular file or search directory.",
    )
  return relative(root, target) || "."
}

const execute = promisify(execFile)

async function trackedDiff(cwd: string, path: string, signal: AbortSignal) {
  // Never discover a repository in a parent directory or inherit GIT_*.
  const gitDir = join(cwd, ".git")
  if (!(await entryAt(gitDir))?.isDirectory())
    throw new Error(
      "Goal diff requires a local Git repository at the workspace root.",
    )
  const git = async (...args: string[]) => {
    signal.throwIfAborted()
    try {
      const result = await execute(
        "git",
        [
          "--no-pager",
          "--no-lazy-fetch",
          "--no-replace-objects",
          "--literal-pathspecs",
          "-c",
          "core.fsmonitor=false",
          "-c",
          `core.hooksPath=${devNull}`,
          "-c",
          `core.attributesFile=${devNull}`,
          ...args,
        ],
        {
          cwd,
          signal,
          encoding: "utf8",
          maxBuffer: ToolLimitDefaults.toolDiffBytes,
          timeout: 10_000, // Same deadline as the workspace Git viewer.
          env: {
            PATH:
              process.platform === "win32" ? process.env.PATH : "/usr/bin:/bin",
            GIT_DIR: gitDir,
            GIT_WORK_TREE: cwd,
            GIT_OPTIONAL_LOCKS: "0",
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_CONFIG_GLOBAL: devNull,
            GIT_ATTR_NOSYSTEM: "1",
            GIT_TERMINAL_PROMPT: "0",
            GIT_ALLOW_PROTOCOL: "",
          },
        },
      )
      return result.stdout
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof Error && "code" in error) {
        if (error.code === 1 && args[0] === "rev-parse") return undefined
        if (
          error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" &&
          args[0] === "diff" &&
          "stdout" in error &&
          typeof error.stdout === "string" &&
          Buffer.byteLength(error.stdout) > budget.maxBytes
        )
          return error.stdout
      }
      throw new Error("Cannot inspect the workspace Git diff.", {
        cause: error,
      })
    }
  }
  // Even --no-ext-diff and --no-textconv permit Git to invoke clean filters
  // while comparing a working file with its index entry.
  const config = await git("config", "--includes", "--name-only", "--list")
  if (!config || /^filter\..*\.(clean|process)$/im.test(config))
    throw new Error("Goal diff cannot use external Git filters.")
  const head = await git("rev-parse", "--quiet", "--verify", "HEAD")
  const diff = await git(
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    "--ignore-submodules=all",
    head ? "HEAD" : "--cached",
    "--",
    path,
  )
  return diff || "(No tracked changes.)"
}
