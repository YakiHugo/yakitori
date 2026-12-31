import type { JsonObject } from "../../kernel/index.ts"

export type GrepOutputMode = "content" | "count" | "files_with_matches"

export type GrepInput = {
  readonly pattern: string
  readonly path: string
  readonly glob?: string
  readonly outputMode: GrepOutputMode
  readonly caseInsensitive: boolean
  readonly lineNumbers: boolean
  readonly beforeContext: number
  readonly afterContext: number
  readonly headLimit: number
  readonly offset: number
  readonly type?: string
  readonly multiline: boolean
  readonly onlyMatching: boolean
}

const VCS_DIRECTORIES = [".git", ".svn", ".hg", ".bzr", ".jj", ".sl"]
const MAX_HEAD_LIMIT = 250

export const GrepInputSchema: JsonObject = {
  type: "object",
  additionalProperties: false,
  properties: {
    pattern: {
      type: "string",
      description: "The regular expression pattern to search for.",
    },
    path: {
      type: "string",
      description:
        'Workspace-relative or absolute file or directory to search. Defaults to ".".',
    },
    glob: {
      type: "string",
      description: 'Filter files with a glob such as "*.ts".',
    },
    output_mode: {
      type: "string",
      enum: ["content", "files_with_matches", "count", "count_matches"],
      default: "files_with_matches",
      description:
        "Return matching lines, matching file paths, or match counts. Defaults to files_with_matches; count_matches is an alias for count.",
    },
    "-B": {
      type: "integer",
      minimum: 0,
      maximum: 20,
      description: "Lines of context to include before each match.",
    },
    "-A": {
      type: "integer",
      minimum: 0,
      maximum: 20,
      description: "Lines of context to include after each match.",
    },
    "-C": {
      type: "integer",
      minimum: 0,
      maximum: 20,
      description: "Lines of context to include before and after each match.",
    },
    context: {
      type: "integer",
      minimum: 0,
      maximum: 20,
      description: "Alias for -C; takes precedence when both are provided.",
    },
    "-n": {
      type: "boolean",
      description: "Include line numbers in content output. Defaults to true.",
    },
    "-i": {
      type: "boolean",
      description: "Use case-insensitive matching. Defaults to false.",
    },
    "-o": {
      type: "boolean",
      description:
        "Return each nonempty match separately in content mode. Pagination counts matches; requested context lines are retained.",
    },
    type: {
      type: "string",
      description: 'Restrict search to a ripgrep file type such as "ts".',
    },
    head_limit: {
      type: "integer",
      minimum: 1,
      maximum: MAX_HEAD_LIMIT,
      description: "Maximum results to return on this page.",
    },
    offset: {
      type: "integer",
      minimum: 0,
      description: "Zero-based result offset for pagination. Defaults to 0.",
    },
    multiline: {
      type: "boolean",
      description:
        "Allow patterns to span lines and make dot match newlines. Defaults to false.",
    },
  },
  required: ["pattern"],
}

export function parseGrepInput(
  input: unknown,
  maxResults: number,
):
  | ({ readonly ok: true } & GrepInput)
  | { readonly ok: false; readonly message: string } {
  if (
    !isRecord(input) ||
    typeof input.pattern !== "string" ||
    input.pattern.length === 0
  ) {
    return { ok: false, message: "grep pattern must be a non-empty string." }
  }
  const allowed = new Set([
    "pattern",
    "path",
    "glob",
    "output_mode",
    "-B",
    "-A",
    "-C",
    "context",
    "-n",
    "-i",
    "-o",
    "type",
    "head_limit",
    "offset",
    "multiline",
  ])
  const unsupported = Object.keys(input).find((key) => !allowed.has(key))
  if (unsupported !== undefined) {
    const suggestion =
      unsupported === "C"
        ? ' Use "context": 2 with "output_mode": "content" to see two surrounding lines.'
        : unsupported === "i"
          ? ' Use "-i": true for case-insensitive matching.'
          : allowed.has(`-${unsupported}`)
            ? ` Use "-${unsupported}" instead.`
            : ""
    return {
      ok: false,
      message: `grep does not accept the ${unsupported} argument.${suggestion}`,
    }
  }
  for (const key of ["path", "glob", "type"] as const) {
    if (input[key] !== undefined && typeof input[key] !== "string") {
      return { ok: false, message: `grep ${key} must be a string.` }
    }
  }
  for (const key of ["pattern", "glob", "type"] as const) {
    const value = input[key]
    if (typeof value === "string" && value.includes("\0")) {
      return { ok: false, message: `grep ${key} must not contain NUL bytes.` }
    }
  }
  const mode = input.output_mode ?? "files_with_matches"
  if (
    !(
      mode === "content" ||
      mode === "files_with_matches" ||
      mode === "count" ||
      mode === "count_matches"
    )
  ) {
    return { ok: false, message: "grep output_mode is invalid." }
  }
  for (const key of ["-i", "-n", "-o", "multiline"] as const) {
    if (input[key] !== undefined && typeof input[key] !== "boolean") {
      return { ok: false, message: `grep ${key} must be a boolean.` }
    }
  }
  for (const key of ["-B", "-A", "-C", "context"] as const) {
    if (input[key] !== undefined && !boundedInteger(input[key], 0, 20)) {
      return {
        ok: false,
        message: `grep ${key} must be an integer from 0 to 20.`,
      }
    }
  }
  if (
    input.head_limit !== undefined &&
    !boundedInteger(input.head_limit, 1, MAX_HEAD_LIMIT)
  ) {
    return {
      ok: false,
      message: `grep head_limit must be an integer from 1 to ${MAX_HEAD_LIMIT}.`,
    }
  }
  if (typeof input.head_limit === "number" && input.head_limit > maxResults) {
    return {
      ok: false,
      message: `grep head_limit exceeds the Runtime maximum of ${maxResults}.`,
    }
  }
  if (input.offset !== undefined && !boundedInteger(input.offset, 0)) {
    return {
      ok: false,
      message: "grep offset must be a non-negative integer.",
    }
  }

  const sharedContext =
    typeof input.context === "number"
      ? input.context
      : typeof input["-C"] === "number"
        ? input["-C"]
        : undefined
  return {
    ok: true,
    pattern: input.pattern,
    path: typeof input.path === "string" ? input.path : ".",
    ...(typeof input.glob === "string" ? { glob: input.glob } : {}),
    outputMode: mode === "count_matches" ? "count" : mode,
    caseInsensitive: input["-i"] === true,
    lineNumbers: input["-n"] !== false,
    beforeContext:
      sharedContext ?? (typeof input["-B"] === "number" ? input["-B"] : 0),
    afterContext:
      sharedContext ?? (typeof input["-A"] === "number" ? input["-A"] : 0),
    headLimit:
      typeof input.head_limit === "number"
        ? input.head_limit
        : Math.min(maxResults, MAX_HEAD_LIMIT),
    offset: typeof input.offset === "number" ? input.offset : 0,
    ...(typeof input.type === "string" ? { type: input.type } : {}),
    multiline: input.multiline === true,
    onlyMatching: input["-o"] === true,
  }
}

export function buildGrepArguments(
  input: GrepInput,
  path: string,
): readonly string[] {
  // TODO(grep-ordering): Evaluate removing ripgrep sorting so broad searches
  // can stop during traversal instead of collecting enough state to sort
  // globally.
  const common = [
    "--hidden",
    "--no-require-git",
    ...VCS_DIRECTORIES.flatMap((directory) => ["--glob", `!${directory}`]),
    ...(input.caseInsensitive ? ["-i"] : []),
    ...(input.glob === undefined ? [] : ["--glob", input.glob]),
    ...(input.type === undefined ? [] : ["--type", input.type]),
    ...(input.multiline ? ["--multiline", "--multiline-dotall"] : []),
  ]
  if (input.outputMode === "files_with_matches") {
    return [
      "--files-with-matches",
      "--null",
      "--sortr=modified",
      ...common,
      "--",
      input.pattern,
      path,
    ]
  }
  if (input.outputMode === "count") {
    return [
      "--count-matches",
      "--with-filename",
      "--null",
      "--sort=path",
      ...common,
      "--",
      input.pattern,
      path,
    ]
  }
  return [
    "--json",
    "--sort=path",
    "--max-columns",
    "500",
    ...common,
    ...(input.beforeContext > 0 ? ["-B", String(input.beforeContext)] : []),
    ...(input.afterContext > 0 ? ["-A", String(input.afterContext)] : []),
    ...(input.onlyMatching ? ["--only-matching"] : []),
    "--",
    input.pattern,
    path,
  ]
}

function boundedInteger(value: unknown, minimum: number, maximum = Infinity) {
  return (
    Number.isInteger(value) &&
    (value as number) >= minimum &&
    (value as number) <= maximum
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
