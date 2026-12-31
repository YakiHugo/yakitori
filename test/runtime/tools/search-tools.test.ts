import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import { createGlobTool } from "../../../src/runtime/tools/glob.ts"
import { createGrepTool } from "../../../src/runtime/tools/grep.ts"
import { resolveWorkspaceRoot } from "../../../src/runtime/tools/path-policy.ts"

describe("workspace search tools", () => {
  it("runs grep and glob without a user-installed executable on PATH", async () => {
    await withWorkspace(async (workspace) => {
      await writeFile(join(workspace, "needle.ts"), "const needle = 1\n")
      vi.stubEnv("PATH", "")
      try {
        const grep = await createGrepTool().execute(
          { pattern: "needle", output_mode: "content" },
          { workspaceRoot: workspace },
        )
        expect(grep).toMatchObject({
          ok: true,
          output: { count: 1, locations: [{ path: "needle.ts", line: 1 }] },
        })
        const glob = await createGlobTool().execute(
          { pattern: "*.ts" },
          { workspaceRoot: workspace },
        )
        expect(glob).toMatchObject({
          ok: true,
          output: { paths: ["needle.ts"] },
        })
      } finally {
        vi.unstubAllEnvs()
      }
    })
  })

  it("rejects model-supplied grep ignored-file switches", async () => {
    await withWorkspace(async (workspace) => {
      const result = await createGrepTool().execute(
        { pattern: "needle", include_ignored: true },
        { workspaceRoot: workspace },
      )
      expect(result).toMatchObject({
        ok: false,
        code: "invalid_tool_input",
      })
    })
  })

  it("validates head_limit instead of treating zero as the default or clamping", async () => {
    await withWorkspace(async (workspace) => {
      const zero = await createGrepTool().execute(
        { pattern: "needle", head_limit: 0 },
        { workspaceRoot: workspace },
      )
      expect(zero).toMatchObject({
        ok: false,
        code: "invalid_tool_input",
        content: expect.stringContaining("integer from 1 to 250"),
      })

      const abovePublicLimit = await createGrepTool().execute(
        { pattern: "needle", head_limit: 251 },
        { workspaceRoot: workspace },
      )
      expect(abovePublicLimit).toMatchObject({
        ok: false,
        code: "invalid_tool_input",
        content: expect.stringContaining("integer from 1 to 250"),
      })

      const overRuntimeLimit = await createGrepTool({
        maxResults: 2,
      }).execute(
        { pattern: "needle", head_limit: 3 },
        { workspaceRoot: workspace },
      )
      expect(overRuntimeLimit).toMatchObject({
        ok: false,
        code: "invalid_tool_input",
        content: expect.stringContaining("Runtime maximum of 2"),
      })
    })
  })

  it("enables multiline matching and dotall together", async () => {
    await withWorkspace(async (workspace) => {
      const result = await createGrepTool({}, async (args, input) => {
        expect(args).toEqual(
          expect.arrayContaining(["--multiline", "--multiline-dotall"]),
        )
        input.onRecord(ripgrepMatch("missing.ts", 1, "needle\nnext\n"))
        return { ok: true }
      }).execute(
        {
          pattern: "needle.*next",
          output_mode: "content",
          multiline: true,
        },
        { workspaceRoot: workspace },
      )

      expect(result).toMatchObject({
        ok: true,
        output: {
          count: 1,
          content: "Grep returned 1 result.\nmissing.ts:1:needle\\nnext",
        },
      })
    })
  })

  it("paginates individual Unicode matches on the same line", async () => {
    await withWorkspace(async (workspace) => {
      await writeFile(join(workspace, "unicode.txt"), "前缀 猫 猫 猫 后缀\n")
      const tool = createGrepTool()
      const input = {
        pattern: "猫",
        output_mode: "content",
        "-o": true,
        head_limit: 2,
      }
      const first = await tool.execute(input, { workspaceRoot: workspace })
      expect(first).toMatchObject({
        ok: true,
        output: {
          count: 2,
          locations: [
            { path: "unicode.txt", line: 1, text: "猫" },
            { path: "unicode.txt", line: 1, text: "猫" },
          ],
          page: { has_more: true, next: { offset: 2 } },
        },
      })
      expect(first.content).not.toContain("前缀")
      const second = await tool.execute(
        { ...input, offset: 2 },
        { workspaceRoot: workspace },
      )
      expect(second).toMatchObject({
        ok: true,
        output: {
          count: 1,
          locations: [{ path: "unicode.txt", line: 1, text: "猫" }],
          page: { has_more: false },
        },
      })
    })
  })

  it("uses byte offsets for multiline submatch line numbers and keeps context", async () => {
    await withWorkspace(async (workspace) => {
      await writeFile(
        join(workspace, "multi.txt"),
        "before\n中文a\nb 中文a\nb\nafter\n",
      )
      const result = await createGrepTool().execute(
        {
          pattern: "a\\nb",
          output_mode: "content",
          "-o": true,
          multiline: true,
          context: 1,
        },
        { workspaceRoot: workspace },
      )
      expect(result).toMatchObject({
        ok: true,
        output: {
          locations: [
            { path: "multi.txt", line: 1, text: "before" },
            { path: "multi.txt", line: 2, text: "a\nb" },
            { path: "multi.txt", line: 3, text: "a\nb" },
            { path: "multi.txt", line: 5, text: "after" },
          ],
        },
      })
    })
  })

  it("omits empty only-matching results without changing count mode", async () => {
    await withWorkspace(async (workspace) => {
      await writeFile(join(workspace, "empty.txt"), "abc\n")
      const tool = createGrepTool()
      const result = await tool.execute(
        { pattern: "^", output_mode: "content", "-o": true },
        { workspaceRoot: workspace },
      )
      expect(result).toMatchObject({ ok: true, output: { count: 0 } })
      const count = await tool.execute(
        { pattern: "a|b", output_mode: "count", "-o": true },
        { workspaceRoot: workspace },
      )
      expect(count).toMatchObject({
        ok: true,
        output: { locations: [{ path: "empty.txt", count: 2 }] },
      })
    })
  })

  it("keeps ignored grep discovery as construction-time configuration", async () => {
    await withWorkspace(async (workspace) => {
      await mkdir(join(workspace, "ignored"))
      await writeFile(join(workspace, "visible.ts"), "needle\n")
      await writeFile(join(workspace, "ignored", "generated.ts"), "needle\n")
      await writeFile(join(workspace, ".gitignore"), "ignored/\n")

      const normal = await createGrepTool().execute(
        { pattern: "needle" },
        { workspaceRoot: workspace },
      )
      expect(successContent(normal)).toBe("Grep returned 1 result.\nvisible.ts")
    })
  })

  it("paginates a live search without claiming snapshot consistency", async () => {
    await withWorkspace(async (workspace) => {
      await writeFile(join(workspace, "a.ts"), "needle\n")
      await writeFile(join(workspace, "b.ts"), "needle\n")
      const tool = createGrepTool()
      const first = await tool.execute(
        { pattern: "needle", output_mode: "content", head_limit: 1 },
        { workspaceRoot: workspace },
      )
      expect(first).toMatchObject({
        ok: true,
        output: {
          count: 1,
          truncated: true,
          truncationReason: "result_limit",
          timedOut: false,
          lineTruncated: false,
          page: {
            has_more: true,
            next: { offset: 1 },
          },
        },
      })
      if (!first.ok || !isObject(first.output)) return
      const page = first.output.page
      if (!isObject(page) || !isObject(page.next)) return

      const second = await tool.execute(
        {
          pattern: "needle",
          output_mode: "content",
          head_limit: 1,
          offset: page.next.offset,
        },
        { workspaceRoot: workspace },
      )
      expect(successContent(second)).toContain("b.ts:1:needle")
      await writeFile(join(workspace, "b.ts"), "changed needle\n")
      const livePage = await tool.execute(
        {
          pattern: "needle",
          output_mode: "content",
          head_limit: 1,
          offset: page.next.offset,
        },
        { workspaceRoot: workspace },
      )
      expect(successContent(livePage)).toContain("b.ts:1:changed needle")

      const exhausted = await tool.execute(
        {
          pattern: "needle",
          path: "a.ts",
          output_mode: "content",
          offset: 1,
        },
        { workspaceRoot: workspace },
      )
      expect(exhausted).toMatchObject({
        ok: true,
        output: {
          count: 0,
          offset: 1,
          content: "Grep returned 0 results at offset 1.",
          page: { has_more: false },
        },
        content: "Grep returned 0 results at offset 1.",
      })
    })
  })

  it("distinguishes pageable result limits from non-pageable timeouts", async () => {
    await withWorkspace(async (workspace) => {
      await writeFile(join(workspace, "a.ts"), "needle\n")
      await writeFile(join(workspace, "b.ts"), "needle\n")
      let offered = 0
      const tool = createGrepTool({}, async (_arguments, input) => {
        const records = [
          ripgrepMatch("a.ts", 1, "needle\n"),
          ripgrepMatch("b.ts", 1, "needle\n"),
        ]
        for (const record of records) {
          offered += 1
          if (!input.onRecord(record)) {
            return { ok: true, stopReason: "consumer_limit" }
          }
        }
        return { ok: true, stopReason: "timeout" }
      })
      const result = await tool.execute(
        { pattern: "needle", output_mode: "content", head_limit: 1 },
        { workspaceRoot: workspace },
      )
      expect(offered).toBe(2)
      expect(result).toMatchObject({
        ok: true,
        output: {
          count: 1,
          truncated: true,
          timedOut: false,
          lineTruncated: false,
          truncationReason: "result_limit",
          page: {
            has_more: true,
            next: { offset: 1 },
          },
        },
      })

      const timedOut = await createGrepTool({}, async (_arguments, input) => {
        input.onRecord(ripgrepMatch("a.ts", 1, "needle\n"))
        return { ok: true, stopReason: "timeout" }
      }).execute(
        { pattern: "needle", output_mode: "content" },
        { workspaceRoot: workspace },
      )
      expect(timedOut).toMatchObject({
        ok: true,
        output: {
          count: 1,
          timedOut: true,
          truncated: true,
          lineTruncated: false,
          content:
            "Grep returned 1 result before timing out.\na.ts:1:needle\n(Search timed out; partial results shown.)",
          page: { has_more: false },
        },
      })
      if (timedOut.ok && isObject(timedOut.output)) {
        expect(timedOut.output).not.toHaveProperty("truncationReason")
        expect(timedOut.output.page).not.toHaveProperty("next")
      }

      const emptyTimeout = await createGrepTool({}, async () => ({
        ok: true,
        stopReason: "timeout",
      })).execute(
        { pattern: "needle", output_mode: "content" },
        { workspaceRoot: workspace },
      )
      expect(emptyTimeout).toMatchObject({
        ok: false,
        code: "search_timeout",
        content:
          "search_timeout: Grep search timed out after returning 0 results.",
      })
    })
  })

  it("reports a pageable model-output byte limit", async () => {
    await withWorkspace(async (workspace) => {
      let offered = 0
      const tool = createGrepTool(
        { maxOutputBytes: 2 * 1024 },
        async (_arguments, input) => {
          for (let line = 1; line <= 100; line += 1) {
            offered += 1
            if (
              !input.onRecord(
                ripgrepMatch("a.ts", line, `needle ${"x".repeat(80)}\n`),
              )
            ) {
              return { ok: true, stopReason: "consumer_limit" }
            }
          }
          return { ok: true }
        },
      )
      const result = await tool.execute(
        { pattern: "needle", output_mode: "content" },
        { workspaceRoot: workspace },
      )
      expect(result).toMatchObject({
        ok: true,
        output: {
          truncated: true,
          truncationReason: "output_byte_limit",
          timedOut: false,
          lineTruncated: false,
          page: {
            has_more: true,
            next: { offset: expect.any(Number) },
          },
          content: expect.stringContaining(
            "Search output exceeded the byte limit; partial results shown.",
          ),
        },
      })
      expect(offered).toBeLessThan(100)
      if (result.ok) {
        expect(Buffer.byteLength(result.content, "utf8")).toBeLessThanOrEqual(
          2 * 1024,
        )
        const output = result.output
        if (isObject(output)) {
          expect(
            Buffer.byteLength(JSON.stringify(output), "utf8"),
          ).toBeLessThanOrEqual(2 * 1024)
        }
      }
    })
  })

  it("rejects impossible output budgets and does not paginate an empty bounded result", async () => {
    expect(() => createGrepTool({ maxOutputBytes: 511 })).toThrow(
      "grep maxOutputBytes must be an integer of at least 512.",
    )

    await withWorkspace(async (workspace) => {
      const result = await createGrepTool(
        { maxOutputBytes: 512 },
        async (_arguments, input) => {
          input.onRecord(ripgrepMatch("a.ts", 1, "needle\n"))
          return { ok: true, stopReason: "consumer_limit" }
        },
      ).execute(
        { pattern: "needle", output_mode: "content" },
        { workspaceRoot: workspace },
      )

      expect(result).toMatchObject({
        ok: true,
        output: {
          count: 0,
          truncated: true,
          truncationReason: "output_byte_limit",
          content:
            "Grep returned 0 results.\n(Search output exceeded the byte limit before a complete result was returned.)",
          page: { has_more: false },
        },
      })
      if (result.ok && isObject(result.output)) {
        expect(result.output.page).not.toHaveProperty("next")
        expect(
          Buffer.byteLength(JSON.stringify(result.output), "utf8"),
        ).toBeLessThanOrEqual(512)
      }

      const longPath = ["a".repeat(180), "b".repeat(180), "c".repeat(180)].join(
        "/",
      )
      await mkdir(join(workspace, longPath), { recursive: true })
      const irreducible = await createGrepTool(
        { maxOutputBytes: 512 },
        async () => ({ ok: true }),
      ).execute(
        { pattern: "needle", path: longPath },
        { workspaceRoot: workspace },
      )
      expect(irreducible).toMatchObject({
        ok: false,
        code: "output_budget_too_small",
      })
    })
  })

  it("retains a long matching line's location within the public output budget", async () => {
    await withWorkspace(async (workspace) => {
      await writeFile(
        join(workspace, "generated.txt"),
        `${"猫".repeat(18_000)}needle${"x".repeat(30_000)}\n`,
      )
      const result = await createGrepTool().execute(
        { pattern: "needle", output_mode: "content" },
        { workspaceRoot: workspace },
      )
      expect(result).toMatchObject({
        ok: true,
        output: {
          count: 1,
          locations: [
            {
              path: "generated.txt",
              line: 1,
              text: expect.stringContaining("needle"),
            },
          ],
          lineTruncated: true,
          page: { has_more: false },
        },
      })
      expect(
        Buffer.byteLength(JSON.stringify(result.output)),
      ).toBeLessThanOrEqual(40 * 1024)
    })
  })

  it.skipIf(process.platform === "win32")(
    "keeps a literal backslash distinct from a directory separator in search results",
    async () => {
      await withWorkspace(async (workspaceRoot) => {
        await mkdir(join(workspaceRoot, "src"))
        await writeFile(join(workspaceRoot, "src", "file"), "other")
        await writeFile(join(workspaceRoot, "src\\file"), "needle")
        const grep = await createGrepTool().execute(
          { pattern: "needle", output_mode: "content" },
          { workspaceRoot },
        )
        const glob = await createGlobTool().execute(
          { pattern: "**/*" },
          { workspaceRoot },
        )
        expect({ grep, glob }).toMatchObject({
          grep: {
            ok: true,
            output: { locations: [{ path: "src\\file", text: "needle" }] },
          },
          glob: { ok: true, output: { paths: ["src/file", "src\\file"] } },
        })
      })
    },
  )

  it.skipIf(process.platform === "win32")(
    "preserves newline filenames in count results",
    async () => {
      await withWorkspace(async (workspace) => {
        const path = "line\nname.txt"
        await writeFile(join(workspace, path), "needle needle\n")
        const result = await createGrepTool().execute(
          { pattern: "needle", path, output_mode: "count" },
          { workspaceRoot: workspace },
        )
        expect(result).toMatchObject({
          ok: true,
          output: { locations: [{ path, count: 2 }], truncated: false },
        })
      })
    },
  )

  it.each([
    "raw_byte_limit",
    "record_byte_limit",
  ] as const)("maps %s to a non-pageable output byte limit", async (stopReason) => {
    await withWorkspace(async (workspace) => {
      const result = await createGrepTool({}, async (_arguments, input) => {
        input.onRecord(ripgrepMatch("a.ts", 1, "needle\n"))
        return { ok: true, stopReason }
      }).execute(
        { pattern: "needle", output_mode: "content" },
        { workspaceRoot: workspace },
      )

      expect(result).toMatchObject({
        ok: true,
        output: {
          count: 1,
          truncated: true,
          truncationReason: "output_byte_limit",
          timedOut: false,
          page: { has_more: false },
        },
      })
      if (result.ok && isObject(result.output)) {
        expect(result.output.page).not.toHaveProperty("next")
      }
    })
  })

  it("keeps grep abort and ripgrep failures as tool failures", async () => {
    await withWorkspace(async (workspace) => {
      const aborted = await createGrepTool({}, async () => ({
        ok: true,
        stopReason: "aborted",
      })).execute({ pattern: "needle" }, { workspaceRoot: workspace })
      expect(aborted).toMatchObject({
        ok: false,
        code: "search_aborted",
      })

      const failed = await createGrepTool({}, async () => ({
        ok: false,
        message: "ripgrep failed",
      })).execute({ pattern: "needle" }, { workspaceRoot: workspace })
      expect(failed).toMatchObject({
        ok: false,
        code: "search_failed",
      })
    })
  })

  it("rejects model-supplied ignored-file switches", async () => {
    await withWorkspace(async (workspace) => {
      const result = await createGlobTool().execute(
        { pattern: "*", include_ignored: true },
        { workspaceRoot: workspace },
      )
      expect(result).toMatchObject({
        ok: false,
        code: "invalid_tool_input",
        content:
          "invalid_tool_input: glob does not accept the include_ignored argument.",
      })
    })
  })

  it("stops on the 101st valid path and reports the result limit", async () => {
    await withWorkspace(async (workspace) => {
      let offered = 0
      const result = await createGlobTool({}, async (args, input) => {
        expect(args).not.toContain("--sortr=modified")
        for (let index = 100; index >= 0; index -= 1) {
          offered += 1
          if (!input.onRecord(`file-${String(index).padStart(3, "0")}.ts`)) {
            return { ok: true, stopReason: "consumer_limit" }
          }
        }
        return { ok: true }
      }).execute({ pattern: "*.ts" }, { workspaceRoot: workspace })

      expect(offered).toBe(101)
      expect(result).toMatchObject({
        ok: true,
        output: {
          count: 100,
          truncated: true,
          truncationReason: "result_limit",
        },
      })
      expect(successContent(result).split("\n")).toEqual([
        "Glob returned 100 files.",
        ...Array.from(
          { length: 100 },
          (_, index) => `file-${String(index + 1).padStart(3, "0")}.ts`,
        ),
        "(Results truncated at the result limit.)",
      ])
      expect(result.content).toBe(successContent(result))
    })
  })

  it("returns partial timeout results but fails a zero-result timeout", async () => {
    await withWorkspace(async (workspace) => {
      const partial = await createGlobTool({}, async (_args, input) => {
        input.onRecord("z.ts")
        input.onRecord("a.ts")
        return { ok: true, stopReason: "timeout" }
      }).execute({ pattern: "*.ts" }, { workspaceRoot: workspace })

      expect(partial).toMatchObject({
        ok: true,
        output: {
          count: 2,
          truncated: true,
          truncationReason: "timeout",
          content:
            "Glob returned 2 files before timing out.\na.ts\nz.ts\n(Search timed out; partial results shown.)",
        },
      })
      if (partial.ok && isObject(partial.output)) {
        expect(partial.output).not.toHaveProperty("timedOut")
        expect(partial.output).not.toHaveProperty("limitReason")
      }
      expect(partial.content).toBe(
        "Glob returned 2 files before timing out.\na.ts\nz.ts\n(Search timed out; partial results shown.)",
      )

      const empty = await createGlobTool({}, async () => ({
        ok: true,
        stopReason: "timeout",
      })).execute({ pattern: "*.ts" }, { workspaceRoot: workspace })
      expect(empty).toMatchObject({
        ok: false,
        code: "search_timeout",
        content:
          "search_timeout: Glob search timed out after returning 0 files.",
      })
      expect(empty.content).not.toContain("No files found")
    })
  })

  it.each([
    "raw_byte_limit",
    "record_byte_limit",
  ] as const)("maps %s to the public output byte limit", async (stopReason) => {
    await withWorkspace(async (workspace) => {
      const result = await createGlobTool({}, async (_args, input) => {
        input.onRecord("partial.ts")
        return { ok: true, stopReason }
      }).execute({ pattern: "*.ts" }, { workspaceRoot: workspace })

      expect(result).toMatchObject({
        ok: true,
        output: {
          count: 1,
          truncated: true,
          truncationReason: "output_byte_limit",
          content: expect.stringContaining(
            "Search output exceeded the byte limit; partial results shown.",
          ),
        },
      })
    })
  })

  it("keeps abort and ripgrep failures as tool failures", async () => {
    await withWorkspace(async (workspace) => {
      const aborted = await createGlobTool({}, async () => ({
        ok: true,
        stopReason: "aborted",
      })).execute({ pattern: "*" }, { workspaceRoot: workspace })
      expect(aborted).toMatchObject({
        ok: false,
        code: "search_aborted",
      })

      const failed = await createGlobTool({}, async () => ({
        ok: false,
        message: "ripgrep failed",
      })).execute({ pattern: "*" }, { workspaceRoot: workspace })
      expect(failed).toMatchObject({
        ok: false,
        code: "search_failed",
        content: "search_failed: ripgrep failed",
      })
    })
  })

  it("respects .gitignore during glob discovery", async () => {
    await withWorkspace(async (workspace) => {
      await mkdir(join(workspace, "ignored"))
      await writeFile(join(workspace, "visible.ts"), "visible")
      await writeFile(join(workspace, "ignored", "generated.ts"), "ignored")
      await writeFile(join(workspace, ".gitignore"), "ignored/\n")

      const normal = await createGlobTool().execute(
        { pattern: "**/*.ts" },
        { workspaceRoot: workspace },
      )
      expect(normal).toMatchObject({
        ok: true,
        output: {
          count: 1,
          content: "Glob returned 1 file.\nvisible.ts",
        },
      })
    })
  })

  it("searches external directories and normalizes returned paths", async () => {
    await withWorkspace(async (workspace) => {
      await mkdir(join(workspace, "src"))
      await writeFile(join(workspace, "src", "main.ts"), "main")
      await writeFile(join(workspace, "not-a-directory.txt"), "file")

      const nested = await createGlobTool().execute(
        { pattern: "*.ts", path: "src" },
        { workspaceRoot: workspace },
      )
      expect(nested).toMatchObject({
        ok: true,
        output: {
          count: 1,
          content: "Glob returned 1 file.\nsrc/main.ts",
        },
      })

      const fileRoot = await createGlobTool().execute(
        { pattern: "*", path: "not-a-directory.txt" },
        { workspaceRoot: workspace },
      )
      expect(fileRoot).toMatchObject({
        ok: false,
        code: "path_not_directory",
      })

      const external = await mkdtemp(join(tmpdir(), "yakitori-search-outside-"))
      try {
        await writeFile(join(external, "outside.ts"), "external needle\n")
        const canonicalExternal = await realpath(external)
        const approvedGlob = await createGlobTool().execute(
          { pattern: "*.ts", path: external },
          { workspaceRoot: workspace },
        )
        expect(approvedGlob).toMatchObject({
          ok: true,
          output: {
            path: canonicalExternal,
            paths: [join(canonicalExternal, "outside.ts")],
          },
        })
        const approvedGrep = await createGrepTool().execute(
          { pattern: "needle", path: external, output_mode: "content" },
          { workspaceRoot: workspace },
        )
        expect(approvedGrep).toMatchObject({
          ok: true,
          output: {
            path: canonicalExternal,
            locations: [
              { path: join(canonicalExternal, "outside.ts"), line: 1 },
            ],
          },
        })
      } finally {
        await rm(external, { recursive: true, force: true })
      }

      const empty = await createGlobTool().execute(
        { pattern: "*.missing" },
        { workspaceRoot: workspace },
      )
      expect(empty).toMatchObject({
        ok: true,
        output: {
          count: 0,
          truncated: false,
          content: "No files found.",
        },
      })
      expect(empty.content).toBe("No files found.")

      // TODO(grok-glob): add a directory-result contract test if we later
      // adopt Grok's advertised file-and-directory behavior. Claude/Kimi and
      // this tool are currently files-only. Reference:
      // .references/public/grok-build/crates/codegen/xai-grok-tools/src/implementations/opencode/glob/mod.rs
    })
  })
})

async function withWorkspace(run: (workspace: string) => Promise<void>) {
  const temporary = await mkdtemp(join(tmpdir(), "yakitori-search-tools-"))
  const workspace = await resolveWorkspaceRoot(temporary)
  try {
    await run(workspace)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
}

function successContent(
  result: Awaited<ReturnType<ReturnType<typeof createGrepTool>["execute"]>>,
) {
  expect(result.ok).toBe(true)
  if (!result.ok || !isObject(result.output)) return ""
  return String(result.output.content)
}

function ripgrepMatch(path: string, line: number, text: string) {
  return JSON.stringify({
    type: "match",
    data: {
      path: { text: path },
      lines: { text },
      line_number: line,
      submatches: [{ start: 0, end: 6 }],
    },
  })
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
