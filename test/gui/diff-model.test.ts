import { expect, it } from "vitest"
import { parseDiff } from "../../src/gui/components/cells/diff-model.ts"

it.each([
  "@@ -1,2 +1,2 @@\n-old\n+new",
  "--- a/file.txt\n+++ b/file.txt",
])("uses raw fallback when hunk ranges cannot be trusted: %s", (text) => {
  expect(parseDiff(text)).toEqual({ kind: "raw", reason: "incomplete" })
})

it.each([
  [String.raw`\346\226\207\344\273\266.ts`, "文件.ts"],
  [String.raw`hello\t\"world\"\\next.ts`, 'hello\t"world"\\next.ts'],
])("decodes Git's quoted filename %s without inventing a rename", (encoded, path) => {
  const model = parseDiff(
    `--- "a/${encoded}"\n+++ "b/${encoded}"\n@@ -1 +1 @@\n-old\n+new`,
  )
  expect(model.kind).toBe("unified")
  if (model.kind !== "unified") throw new Error("Expected a unified diff")
  expect(model.files[0]).toMatchObject({ oldPath: path, newPath: path })
})

it("does not omit a metadata-only file after a text change", () => {
  expect(
    parseDiff(
      "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-old\n+new\ndiff --git a/b.sh b/b.sh\nold mode 100644\nnew mode 100755\n",
    ),
  ).toEqual({ kind: "raw", reason: "unsupported" })
})
