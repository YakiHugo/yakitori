import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { onTestFinished } from "vitest"

export async function fixtureHome() {
  const home = await mkdtemp(join(tmpdir(), "yakitori-scanner-test-"))
  onTestFinished(() => rm(home, { recursive: true, force: true }))
  return home
}

export async function writeFixture(
  home: string,
  relative: string,
  contents: string,
) {
  const path = join(home, relative)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, contents)
  return path
}

export const jsonl = (...rows: unknown[]) =>
  `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`
