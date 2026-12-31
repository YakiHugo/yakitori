import {
  chmod,
  mkdir,
  readdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { createVisibleFileObservations } from "../../../src/runtime/tools/visible-file-observations.ts"
import { createApplyPatchTool } from "../../../src/runtime/tools/apply-patch.ts"

const temporaryDirectories: string[] = []

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true })),
  )
})

describe("apply_patch", () => {
  it("exposes Codex freeform grammar with a function fallback", () => {
    const tool = createApplyPatchTool()

    expect(tool).toMatchObject({
      toolName: { name: "apply_patch" },
      effect: "mutate",
      customInputFormat: { type: "grammar", syntax: "lark" },
      inputSchema: { required: ["patch"] },
    })
  })

  it("projects inexact deltas into the durable file-change descriptor", () => {
    const tool = createApplyPatchTool()
    const completed = tool.completeExecution?.(
      {
        type: "file_change",
        request: { operation: "apply_patch", paths: ["destination.txt"] },
        changes: [],
      },
      {
        changes: [
          {
            path: "destination.txt",
            kind: "move",
            sha256: "a".repeat(64),
          },
        ],
        fileObservations: [
          {
            path: "destination.txt",
            kind: "invalidate",
            complete: true,
          },
        ],
        deltaExact: false,
      },
      false,
    )

    expect(completed).toMatchObject({
      type: "file_change",
      exact: false,
      changes: [{ path: "destination.txt", kind: "update" }],
    })
  })

  it("adds, updates, moves, and deletes files from one patch", async () => {
    const root = await temporaryDirectory()
    await writeFile(join(root, "update.txt"), "alpha\nbeta\ngamma\n")
    await writeFile(join(root, "move.txt"), "before\n")
    await writeFile(join(root, "delete.txt"), "gone\n")
    const tool = createApplyPatchTool()

    const result = await tool.execute(
      `*** Begin Patch
*** Add File: added.txt
+new
*** Update File: update.txt
@@
 alpha
-beta
+changed
 gamma
*** Update File: move.txt
*** Move to: moved.txt
@@
-before
+after
*** Delete File: delete.txt
*** End Patch`,
      { workspaceRoot: root },
    )

    expect(result.ok).toBe(true)
    await expect(readFile(join(root, "added.txt"), "utf8")).resolves.toBe(
      "new\n",
    )
    await expect(readFile(join(root, "update.txt"), "utf8")).resolves.toBe(
      "alpha\nchanged\ngamma\n",
    )
    await expect(readFile(join(root, "moved.txt"), "utf8")).resolves.toBe(
      "after\n",
    )
    await expect(readFile(join(root, "move.txt"), "utf8")).rejects.toThrow()
    await expect(readFile(join(root, "delete.txt"), "utf8")).rejects.toThrow()
  })

  it("treats patch directives in context as file contents, never as actions", async () => {
    const root = await temporaryDirectory()
    const example = join(root, "example.patch")
    const other = join(root, "other.txt")
    await writeFile(example, "before\n*** Delete File: other.txt\n")
    await writeFile(other, "keep\n")
    const result = await createApplyPatchTool().execute(
      `*** Begin Patch
*** Update File: example.patch
@@
-before
+after
 *** Delete File: other.txt
*** End Patch`,
      { workspaceRoot: root },
    )

    expect(result.ok).toBe(true)
    expect(await readFile(example, "utf8")).toBe(
      "after\n*** Delete File: other.txt\n",
    )
    expect(await readFile(other, "utf8")).toBe("keep\n")
  })

  it("accepts the function fallback and preserves CRLF", async () => {
    const root = await temporaryDirectory()
    await writeFile(join(root, "crlf.txt"), "one\r\ntwo\r\n")
    const tool = createApplyPatchTool()

    const result = await tool.execute(
      {
        patch: `*** Begin Patch
*** Update File: crlf.txt
@@
 one
-two
+second
*** End of File
*** End Patch`,
      },
      { workspaceRoot: root },
    )

    expect(result.ok).toBe(true)
    await expect(readFile(join(root, "crlf.txt"), "utf8")).resolves.toBe(
      "one\r\nsecond\r\n",
    )
  })

  it("fails without changing a file when context does not match", async () => {
    const root = await temporaryDirectory()
    await writeFile(join(root, "file.txt"), "current\n")
    const tool = createApplyPatchTool()

    const result = await tool.execute(
      `*** Begin Patch
*** Update File: file.txt
@@
-stale
+changed
*** End Patch`,
      { workspaceRoot: root },
    )

    expect(result).toMatchObject({
      ok: false,
      code: "patch_context_mismatch",
    })
    await expect(readFile(join(root, "file.txt"), "utf8")).resolves.toBe(
      "current\n",
    )
  })

  it("rejects malformed framing and duplicate path mutations", async () => {
    const root = await temporaryDirectory()
    const tool = createApplyPatchTool()

    await expect(
      tool.execute("*** Add File: x.txt\n+x", { workspaceRoot: root }),
    ).resolves.toMatchObject({ ok: false, code: "invalid_tool_input" })
    await expect(
      tool.execute(
        {
          command: [
            "apply_patch",
            "*** Begin Patch\n*** Add File: x.txt\n+one\n*** End Patch",
          ],
        },
        { workspaceRoot: root },
      ),
    ).resolves.toMatchObject({ ok: false, code: "invalid_tool_input" })
    await expect(
      tool.execute(
        `*** Begin Patch
*** Add File: x.txt
+one
*** Delete File: x.txt
*** End Patch`,
        { workspaceRoot: root },
      ),
    ).resolves.toMatchObject({ ok: false, code: "duplicate_patch_path" })
  })

  it("leaves files and directories untouched when a later hunk fails preflight", async () => {
    const root = await temporaryDirectory()
    await writeFile(join(root, "later.txt"), "actual\n")
    const tool = createApplyPatchTool()
    const result = await tool.execute(
      `*** Begin Patch
*** Add File: nested/created.txt
+hello
*** Update File: later.txt
@@
-stale
+new
*** End Patch`,
      { workspaceRoot: root },
    )
    expect(result).toMatchObject({ ok: false, code: "patch_context_mismatch" })
    expect(await readdir(root)).toEqual(["later.txt"])
    expect(await readFile(join(root, "later.txt"), "utf8")).toBe("actual\n")
  })

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "records earlier committed changes when a later write fails",
    async () => {
      const root = await temporaryDirectory()
      const blocked = join(root, "blocked")
      await mkdir(blocked)
      await writeFile(join(blocked, "later.txt"), "actual\n")
      await chmod(blocked, 0o500)
      const tool = createApplyPatchTool()
      try {
        const result = await tool.execute(
          `*** Begin Patch
*** Add File: created.txt
+hello
*** Update File: blocked/later.txt
@@
-actual
+new
*** End Patch`,
          { workspaceRoot: root },
        )
        expect(result).toMatchObject({
          ok: false,
          code: "write_failed",
          output: {
            changes: [{ path: "created.txt", kind: "add" }],
            fileObservations: [{ path: "created.txt", kind: "write" }],
          },
        })
        expect(await readFile(join(root, "created.txt"), "utf8")).toBe(
          "hello\n",
        )
        expect(await readFile(join(blocked, "later.txt"), "utf8")).toBe(
          "actual\n",
        )
      } finally {
        await chmod(blocked, 0o700)
      }
    },
  )

  it.each([
    ["CRLF", "\r\n"],
    ["none", ""],
  ])("matches the BOM first line and Unicode punctuation through an EOF sentinel (%s)", async (_endingType, ending) => {
    const root = await temporaryDirectory()
    await writeFile(join(root, "file.txt"), `\uFEFFone–two\u00a0three${ending}`)
    const result = await createApplyPatchTool().execute(
      `<<'EOF'
*** Begin Patch
*** Update File: file.txt
@@
-one-two three
+changed
 ${""}
*** End of File
*** End Patch
EOF`,
      { workspaceRoot: root },
    )
    expect(result).toMatchObject({ ok: true })
    expect(await readFile(join(root, "file.txt"), "utf8")).toBe(
      `\uFEFFchanged${ending}`,
    )
  })

  it("retains exactly the requested filename after a case-only move with edits", async () => {
    const root = await temporaryDirectory()
    await writeFile(join(root, "file.txt"), "before\n")
    const result = await createApplyPatchTool().execute(
      `*** Begin Patch
*** Update File: file.txt
*** Move to: File.txt
@@
-before
+after
*** End Patch`,
      { workspaceRoot: root },
    )
    expect(result).toMatchObject({
      ok: true,
      output: {
        changes: [
          { path: "File.txt", kind: "move" },
          { path: "file.txt", kind: "delete" },
        ],
      },
    })
    expect(await readdir(root)).toEqual(["File.txt"])
    expect(await readFile(join(root, "File.txt"), "utf8")).toBe("after\n")
  })

  it("shows complete diffs for long additions and deletions that fit the byte budget", async () => {
    const root = await temporaryDirectory()
    const tool = createApplyPatchTool()
    const addedLines = Array.from(
      { length: 1_500 },
      (_, index) => `+x${index}`,
    ).join("\n")
    const add = await tool.execute(
      `*** Begin Patch\n*** Add File: many.txt\n${addedLines}\n*** End Patch`,
      { workspaceRoot: root },
    )
    expect(add).toMatchObject({
      ok: true,
      output: {
        changes: [
          {
            diff: {
              text: expect.stringContaining("\n+x1499"),
              truncated: false,
            },
          },
        ],
      },
    })
    const remove = await tool.execute(
      "*** Begin Patch\n*** Delete File: many.txt\n*** End Patch",
      { workspaceRoot: root },
    )
    expect(remove).toMatchObject({
      ok: true,
      output: {
        changes: [
          {
            diff: {
              text: expect.stringContaining("\n-x1499"),
              truncated: false,
            },
          },
        ],
      },
    })
  })

  it("preflights a move destination against its observed revision before committing siblings", async () => {
    const root = await temporaryDirectory()
    await writeFile(join(root, "src"), "source")
    await writeFile(join(root, "dst"), "external change")
    const visibleFileObservations = createVisibleFileObservations()
    visibleFileObservations.apply({
      path: "dst",
      kind: "whole_file_read",
      sha256: "a".repeat(64),
      complete: true,
    })
    const result = await createApplyPatchTool().execute(
      `*** Begin Patch
*** Add File: sibling
+new
*** Update File: src
*** Move to: dst
*** End Patch`,
      { workspaceRoot: root, visibleFileObservations },
    )
    expect(result).toMatchObject({
      ok: false,
      code: "file_changed_since_observation",
    })
    expect((await readdir(root)).sort()).toEqual(["dst", "src"])
    expect(await readFile(join(root, "dst"), "utf8")).toBe("external change")
  })

  it("leaves repeated hunk matches intact and identifies both candidates", async () => {
    const root = await temporaryDirectory()
    await writeFile(join(root, "repeated"), "old\nunchanged\nold\n")
    const result = await createApplyPatchTool().execute(
      `*** Begin Patch
*** Update File: repeated
@@
-old
+new
*** End Patch`,
      { workspaceRoot: root },
    )
    expect(result).toMatchObject({
      ok: false,
      code: "patch_context_mismatch",
      content: expect.stringContaining("lines 1 and 3"),
    })
    expect(await readFile(join(root, "repeated"), "utf8")).toBe(
      "old\nunchanged\nold\n",
    )
  })

  it("appends pure additions and starts named-context chunks after the marker", async () => {
    const root = await temporaryDirectory()
    await writeFile(join(root, "file.txt"), "section\nold\nsection\nlater\n")
    const tool = createApplyPatchTool()

    const result = await tool.execute(
      `*** Begin Patch
*** Update File: file.txt
@@ section
-later
+changed
@@
+tail
*** End Patch`,
      { workspaceRoot: root },
    )

    expect(result.ok).toBe(true)
    await expect(readFile(join(root, "file.txt"), "utf8")).resolves.toBe(
      "section\nold\nsection\nchanged\ntail\n",
    )
  })

  it.each([
    "\n",
    "\r\n",
  ])("separates additions from unterminated context with %j", async (ending) => {
    const workspaceRoot = await temporaryDirectory()
    const file = join(workspaceRoot, "demo.js")
    await writeFile(file, `start()${ending}// comment`)
    const result = await createApplyPatchTool().execute(
      `*** Begin Patch
*** Update File: demo.js
@@
 // comment
+run()
*** End Patch`,
      { workspaceRoot },
    )
    expect(result.ok).toBe(true)
    expect(await readFile(file, "utf8")).toBe(
      `start()${ending}// comment${ending}run()`,
    )
  })

  it("preserves mixed line endings and accepts padded markers", async () => {
    const root = await temporaryDirectory()
    await writeFile(join(root, "mixed.txt"), "one\r\ntwo\rthree\nfour\r\n")
    const tool = createApplyPatchTool()

    const result = await tool.execute(
      ` *** Begin Patch 
  *** Update File: mixed.txt
@@
 one
 two
-three
+THREE
 four
 *** End Patch `,
      { workspaceRoot: root },
    )

    expect(result.ok).toBe(true)
    await expect(readFile(join(root, "mixed.txt"), "utf8")).resolves.toBe(
      "one\r\ntwo\rTHREE\r\nfour\r\n",
    )
  })

  it("reports an Add over an existing file as an update and recognizes identical content", async () => {
    const workspaceRoot = await temporaryDirectory()
    await writeFile(join(workspaceRoot, "a.txt"), "before\n")
    const tool = createApplyPatchTool()
    const patch = "*** Begin Patch\n*** Add File: a.txt\n+after\n*** End Patch"
    const updated = await tool.execute(patch, { workspaceRoot })
    expect(updated).toMatchObject({
      ok: true,
      output: {
        changes: [{ path: "a.txt", kind: "update" }],
        fileObservations: [{ path: "a.txt", kind: "write", complete: true }],
      },
    })
    const unchanged = await tool.execute(patch, { workspaceRoot })
    expect(unchanged).toMatchObject({ ok: true, output: { changes: [] } })
    expect(await readFile(join(workspaceRoot, "a.txt"), "utf8")).toBe("after\n")
  })

  it("overwrites Add and Move destinations and creates move parents", async () => {
    const root = await temporaryDirectory()
    await writeFile(join(root, "duplicate.txt"), "old\n")
    await writeFile(join(root, "source.txt"), "from\n")
    await writeFile(join(root, "overwrite-source.txt"), "overwrite\n")
    await writeFile(join(root, "existing.txt"), "existing destination\n")
    const tool = createApplyPatchTool()

    const result = await tool.execute(
      `*** Begin Patch
*** Add File: duplicate.txt
+new
*** Update File: source.txt
*** Move to: nested/destination.txt
@@
-from
+moved
*** Update File: overwrite-source.txt
*** Move to: existing.txt
@@
-overwrite
+replacement
*** End Patch`,
      { workspaceRoot: root },
    )

    expect(result.ok).toBe(true)
    await expect(readFile(join(root, "duplicate.txt"), "utf8")).resolves.toBe(
      "new\n",
    )
    await expect(
      readFile(join(root, "nested/destination.txt"), "utf8"),
    ).resolves.toBe("moved\n")
    await expect(readFile(join(root, "existing.txt"), "utf8")).resolves.toBe(
      "replacement\n",
    )
  })

  it("rejects lexical path aliases as duplicate mutations", async () => {
    const root = await temporaryDirectory()
    const tool = createApplyPatchTool()

    await expect(
      tool.execute(
        `*** Begin Patch
*** Add File: aliases.txt
+value
*** Delete File: ./aliases.txt
*** End Patch`,
        { workspaceRoot: root },
      ),
    ).resolves.toMatchObject({ ok: false, code: "duplicate_patch_path" })
  })

  it("rejects missing child aliases through a symlink parent", async () => {
    const root = await temporaryDirectory()
    await mkdir(join(root, "real"))
    await symlink(join(root, "real"), join(root, "link"), "dir")
    const tool = createApplyPatchTool()

    await expect(
      tool.execute(
        `*** Begin Patch
*** Add File: link/new.txt
+value
*** Delete File: real/new.txt
*** End Patch`,
        { workspaceRoot: root },
      ),
    ).resolves.toMatchObject({ ok: false, code: "duplicate_patch_path" })
  })
})

async function temporaryDirectory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "yakitori-apply-patch-"))
  temporaryDirectories.push(path)
  return path
}
