import {
  mkdir,
  mkdtemp,
  open,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it, vi } from "vitest"
import {
  createFakeHandlers,
  createTestProcessor,
  initializeConnection,
  openTestConnection,
} from "./testkit.ts"

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>()
  return { ...actual, open: vi.fn(actual.open) }
})

const roots: string[] = []
afterEach(async () => {
  const actual =
    await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
  vi.mocked(open).mockImplementation(actual.open)
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  )
})

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "yakitori-workspace-media-"))
  roots.push(root)
  const cwd = join(root, "project")
  await mkdir(cwd)
  const { processor } = createTestProcessor({ handlers: createFakeHandlers() })
  const connection = openTestConnection(processor)
  await initializeConnection(connection)
  return { root, cwd, connection }
}

it("reads complete UTF-8 HTML beyond the editor limit without following disguised or escaping files", async () => {
  const { root, cwd, connection } = await setup()
  const read = (path: string) =>
    connection.sendRequest("workspace/readHtml", { cwd, path })
  const content = `<style>/*${" ".repeat(1024 * 1024)}*/</style>\r\n<p>正文</p>\n`
  await writeFile(join(cwd, "page.HTM"), content)
  expect(await read("page.HTM")).toMatchObject({ result: { content } })

  await writeFile(join(root, "outside.html"), "outside")
  await symlink(join(root, "outside.html"), join(cwd, "escape.html"))
  await writeFile(join(cwd, "note.txt"), "not HTML")
  await symlink(join(cwd, "note.txt"), join(cwd, "alias.html"))
  await writeFile(join(cwd, "invalid.html"), Buffer.from([0xff]))
  await writeFile(join(cwd, "binary.html"), Buffer.from([0]))
  for (const path of [
    "escape.html",
    "alias.html",
    "invalid.html",
    "binary.html",
  ]) {
    expect(await read(path)).toMatchObject({
      error: { data: { code: "invalid_input" } },
    })
  }
})

it("only embeds declared HTML assets inside the document directory", async () => {
  const { cwd, connection } = await setup()
  const folder = join(cwd, "demo")
  await mkdir(folder)
  await writeFile(join(cwd, "outside.js"), "secret")
  await writeFile(join(folder, ".private.js"), "hidden")
  await writeFile(join(folder, "main.js"), "visible")
  await symlink(join(cwd, "outside.js"), join(folder, "alias.js"))
  const content = [
    "../outside.js",
    "%2E%2E/outside.js",
    ".private.js",
    "alias.js",
    "missing.js",
    "./main.js?v=1",
  ]
    .map((source) => `<script src="${source}"></script>`)
    .join("")
  await writeFile(join(folder, "index.html"), content)
  const response = await connection.sendRequest("workspace/readHtml", {
    cwd,
    path: "demo/index.html",
  })
  expect(response).toMatchObject({
    result: {
      content,
      withLocalAssets: expect.stringContaining(
        content.replace(
          "./main.js?v=1",
          "data:text/javascript;base64,dmlzaWJsZQ==",
        ),
      ),
    },
  })
})
