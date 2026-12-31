import {
  link,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { beforeEach, expect, it, vi } from "vitest"
import {
  listCodexMemoryFiles,
  publishCodexMemoryNote,
  readCodexMemoryFile,
} from "../../src/server/codex-memory-files.ts"
import { memoryTransferBytes } from "../../src/shared/memory-transfer.ts"

const filename =
  "2027-01-01T12-30-12-yakitori-3b02721e-a1f7-4714-b254-926771eb3756.md"
const notes = "extensions/ad_hoc/notes"
let home: string
beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), "yakitori-codex-")))
  vi.stubEnv("CODEX_HOME", home)
  return async () => {
    vi.unstubAllEnvs()
    await rm(home, { recursive: true, force: true })
  }
})

it("restricts reads to eligible files in the selected Codex layout", async () => {
  const first = join(home, "memories")
  const second = join(home, "memories_v2")
  await mkdir(first)
  await mkdir(join(second, notes), { recursive: true })
  await writeFile(join(first, "MEMORY.md"), "handbook")
  await writeFile(join(second, "MEMORY.md"), "unrelated")
  await writeFile(join(second, "memory_summary.md"), "v2")
  await writeFile(join(second, notes, "review.md"), "待核对")
  await writeFile(
    join(second, notes, "large.md"),
    "x".repeat(memoryTransferBytes + 1),
  )
  await symlink(join(first, "MEMORY.md"), join(second, notes, "alias.md"))
  await link(join(second, "MEMORY.md"), join(second, notes, "hard.md"))
  expect(await listCodexMemoryFiles()).toEqual([
    { layout: "memories", root: first, files: ["MEMORY.md"] },
    {
      layout: "memories_v2",
      root: second,
      files: ["memory_summary.md", `${notes}/review.md`],
    },
  ])
  await expect(
    readCodexMemoryFile("memories_v2", `${notes}/review.md`),
  ).resolves.toBe("待核对")
  for (const path of [
    "../memories/MEMORY.md",
    "MEMORY.md",
    `${notes}/large.md`,
    `${notes}/alias.md`,
  ])
    await expect(readCodexMemoryFile("memories_v2", path)).rejects.toThrow()
  await rm(join(second, notes, "review.md"))
  await symlink(join(first, "MEMORY.md"), join(second, notes, "review.md"))
  await expect(
    readCodexMemoryFile("memories_v2", `${notes}/review.md`),
  ).rejects.toThrow()
})

it("publishes one complete note without replacing a concurrent export or importing it back", async () => {
  const root = join(home, "memories")
  const path = join(root, notes, filename)
  await mkdir(join(root, "extensions/ad_hoc"), { recursive: true })
  await writeFile(join(root, "memory_summary.md"), "unchanged")
  const texts = ["- 第一条\n", "- second note\n"]
  const results = await Promise.allSettled(
    texts.map((text) => publishCodexMemoryNote("memories", filename, text)),
  )
  const winner = results.findIndex((result) => result.status === "fulfilled")
  expect(results[winner]).toEqual({ status: "fulfilled", value: path })
  expect(results[1 - winner]).toMatchObject({
    status: "rejected",
    reason: { code: "EEXIST" },
  })
  expect(await readFile(path, "utf8")).toBe(texts[winner])
  expect(await readdir(join(root, notes))).toEqual([filename])
  expect(await readFile(join(root, "memory_summary.md"), "utf8")).toBe(
    "unchanged",
  )
  await expect(
    readCodexMemoryFile("memories", `${notes}/${filename}`),
  ).rejects.toThrow()
})

it("never initializes a Codex workspace or publishes through redirected directories", async () => {
  const root = join(home, "memories")
  const other = join(home, "other")
  const publish = (name: string) =>
    publishCodexMemoryNote("memories", name, "note")
  await expect(publish(filename)).rejects.toThrow()
  expect(await readdir(home)).toEqual([])
  await mkdir(other)
  await mkdir(join(root, "extensions/ad_hoc"), { recursive: true })
  await expect(publish("../memory_summary.md")).rejects.toThrow()
  await symlink(other, join(root, notes))
  await expect(publish(filename)).rejects.toThrow()
  await rm(join(root, "extensions"), { recursive: true })
  await symlink(other, join(root, "extensions"))
  await mkdir(join(other, "ad_hoc"))
  await expect(publish(filename)).rejects.toThrow()
  expect(await readdir(join(other, "ad_hoc"))).toEqual([])
  expect(await readdir(other)).toEqual(["ad_hoc"])
})
