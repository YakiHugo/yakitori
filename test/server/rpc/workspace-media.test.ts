import { execFile } from "node:child_process"
import {
  mkdir,
  mkdtemp,
  open,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { promisify } from "node:util"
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

it("reads long UTF-8 notebook output without shortening the JSON and rejects binary data", async () => {
  const { cwd, connection } = await setup()
  const read = (path: string) =>
    connection.sendRequest("workspace/readNotebook", { cwd, path })
  const content = JSON.stringify({
    nbformat: 4,
    cells: [
      {
        cell_type: "code",
        source: ["print('文' * 5000)"],
        outputs: [
          { output_type: "stream", name: "stdout", text: "文".repeat(5000) },
        ],
      },
    ],
  })
  await writeFile(join(cwd, "output.IPYNB"), content)
  expect(await read("output.IPYNB")).toMatchObject({ result: { content } })
  await writeFile(join(cwd, "invalid.ipynb"), Buffer.from([0xff]))
  await writeFile(join(cwd, "binary.ipynb"), Buffer.from([0]))
  for (const path of ["invalid.ipynb", "binary.ipynb"]) {
    expect(await read(path)).toMatchObject({
      error: { data: { code: "invalid_input" } },
    })
  }
  expect(
    await connection.sendRequest("workspace/read", {
      cwd,
      path: "binary.ipynb",
    }),
  ).toMatchObject({ result: { binary: true, content: "" } })
})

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

it("allows internal notebook symlinks and rejects escape paths, .git, and disguised files", async () => {
  const { root, cwd, connection } = await setup()
  const read = (path: string) =>
    connection.sendRequest("workspace/readNotebook", { cwd, path })
  const content = '{"cells":[]}'
  await mkdir(join(cwd, ".git"))
  await writeFile(join(cwd, ".git", "config.ipynb"), "secret")
  await writeFile(join(cwd, "inside.ipynb"), content)
  await writeFile(join(root, "outside.ipynb"), "outside")
  await writeFile(join(cwd, "note.txt"), "text")
  await symlink(join(cwd, "inside.ipynb"), join(cwd, "alias.ipynb"))
  await symlink(join(cwd, "inside.ipynb"), join(cwd, "alias.txt"))
  await symlink(join(cwd, "note.txt"), join(cwd, "disguised.ipynb"))
  await symlink(join(root, "outside.ipynb"), join(cwd, "escape.ipynb"))
  await symlink(join(cwd, ".git"), join(cwd, "git-alias"))
  expect(await read("alias.ipynb")).toMatchObject({ result: { content } })
  for (const path of [
    "escape.ipynb",
    "../outside.ipynb",
    join(root, "outside.ipynb"),
    ".git/config.ipynb",
    "git-alias/config.ipynb",
    "alias.txt",
    "disguised.ipynb",
  ]) {
    expect(await read(path)).toMatchObject({
      error: { data: { code: "invalid_input" } },
    })
  }
  expect(await read("missing.ipynb")).toMatchObject({
    error: { data: { code: "not_found" } },
  })
  expect(
    await connection.sendRequest("workspace/readNotebook", { cwd, path: 1 }),
  ).toMatchObject({ error: { code: -32602 } })
})

it("rejects oversized and non-regular notebooks before allocating a preview buffer", async () => {
  const { cwd, connection } = await setup()
  await writeFile(
    join(cwd, "large.ipynb"),
    Buffer.alloc(16 * 1024 * 1024 + 1, " "),
  )
  await mkdir(join(cwd, "directory.ipynb"))
  for (const path of ["large.ipynb", "directory.ipynb"]) {
    expect(
      await connection.sendRequest("workspace/readNotebook", { cwd, path }),
    ).toMatchObject({ error: { data: { code: "invalid_input" } } })
  }
  if (process.platform !== "win32") {
    await promisify(execFile)("mkfifo", [join(cwd, "pipe.ipynb")])
    expect(
      await connection.sendRequest("workspace/readNotebook", {
        cwd,
        path: "pipe.ipynb",
      }),
    ).toMatchObject({ error: { data: { code: "invalid_input" } } })
  }
})

it("reports a conflict when a notebook is replaced after opening", async () => {
  const { cwd, connection } = await setup()
  const target = join(cwd, "sample.ipynb")
  await writeFile(target, '{"cells":[],"version":1}')
  const actual =
    await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
  vi.mocked(open).mockImplementation(async (path, flags, mode) => {
    const handle = await actual.open(path, flags, mode)
    if (typeof path === "string" && basename(path) === "sample.ipynb") {
      await rename(target, join(cwd, "previous.ipynb"))
      await writeFile(target, '{"cells":[],"version":2}')
    }
    return handle
  })
  expect(
    await connection.sendRequest("workspace/readNotebook", {
      cwd,
      path: "sample.ipynb",
    }),
  ).toMatchObject({ error: { data: { code: "conflict" } } })
})

it("rejects an internal symlink retargeted outside during a notebook read", async () => {
  const { root, cwd, connection } = await setup()
  const target = join(cwd, "inside.ipynb")
  const alias = join(cwd, "alias.ipynb")
  await writeFile(target, '{"cells":[]}')
  await writeFile(join(root, "outside.ipynb"), "outside")
  await symlink(target, alias)
  const actual =
    await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
  vi.mocked(open).mockImplementation(async (path, flags, mode) => {
    const handle = await actual.open(path, flags, mode)
    if (typeof path === "string" && basename(path) === "inside.ipynb") {
      await unlink(alias)
      await symlink(join(root, "outside.ipynb"), alias)
    }
    return handle
  })
  expect(
    await connection.sendRequest("workspace/readNotebook", {
      cwd,
      path: "alias.ipynb",
    }),
  ).toMatchObject({ error: { data: { code: "invalid_input" } } })
})
