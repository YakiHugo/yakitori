import { pngImageBase64 } from "../fixtures/images.ts"
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { SqliteThreadStore } from "../../src/core/sqlite-thread-store.ts"
import { describe, expect, it, vi } from "vitest"
import { requireStoredAssetSource } from "../support/asset-source.ts"
import { spawnServerProcess } from "../../src/desktop/server-process.ts"
import { createAppRpcClient } from "../../src/gui/lib/rpc-client.ts"
import { createUserInput } from "../../src/core/user-input.ts"
import type { DesktopActivity } from "../../src/protocol/desktop-activity.ts"
import { pdfFixture } from "../runtime/tools/pdf-fixture.ts"

const node = process.execPath

describe("spawnServerProcess", () => {
  it("reports running and blocked work over IPC and drains approvals without a renderer", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "yakitori-run-controls-"))
    const states: DesktopActivity[] = []
    const server = await spawnServerProcess({
      command: node,
      args: [join(process.cwd(), "src/server/start.ts")],
      cwd: workspace,
      env: {
        ...process.env,
        PORT: "0",
        YAKITORI_HOME: join(workspace, "home"),
        YAKITORI_WORKSPACE: workspace,
        YAKITORI_PROVIDER: "faux",
        YAKITORI_FAUX_SCENARIO: "command",
        YAKITORI_APPROVAL_POLICY: "auto_file_tools",
      },
      desktopBrowser: {
        request: async () => ({}),
        finishTurn: async () => {},
        closeSession: async () => {},
      },
      onActivity: (state) => states.push(state),
    })
    const client = createAppRpcClient({ apiBase: server.url })
    try {
      const { session } = await client.request("session/create", {})
      await client.request("session/input", {
        sessionId: session.id,
        requestId: "tool",
        content: createUserInput("test"),
      })
      await vi.waitFor(() =>
        expect(states.at(-1)?.tasks).toMatchObject([
          { sessionId: session.id, waiting: true, external: false },
        ]),
      )
      expect(states[0]?.tasks).toEqual([])
      expect(
        states.some((state) => state.tasks.some((task) => !task.waiting)),
      ).toBe(true)
      await client.request("config/write", {
        keyPath: ["preferences", "keep_awake"],
        value: false,
      })
      await vi.waitFor(() => expect(states.at(-1)?.keepAwake).toBe(false))
      expect(states.at(-1)?.developerTools).toBe(false)
      await client.request("config/write", {
        keyPath: ["preferences", "developer_tools"],
        value: true,
      })
      await vi.waitFor(() => expect(states.at(-1)?.developerTools).toBe(true))
      expect(
        await server.request({ type: "read_desktop_activity" }),
      ).toMatchObject({ ok: true, activity: states.at(-1) })
      client.close()
      await server.stop("drain")
      expect(server.child.exitCode).toBe(0)
    } finally {
      client.close()
      await server.forceStop()
      await rm(workspace, { recursive: true, force: true })
    }
  })

  it("parses the listening line out of surrounding log noise", async () => {
    const server = await spawnServerProcess({
      command: node,
      args: [
        "-e",
        `console.log("boot noise");
         console.log("yakitori-listening http://127.0.0.1:45678");
         console.log("trailing noise");
         setInterval(() => {}, 60000)`,
      ],
    })

    expect(server.url).toBe("http://127.0.0.1:45678")

    await server.stop()
  })

  it("round-trips privileged attachment control over child IPC", async () => {
    const server = await spawnServerProcess({
      command: node,
      args: [
        "-e",
        `process.on("message", (message) => {
           process.send({ requestId: message.requestId, ok: true });
         });
         console.log("yakitori-listening http://127.0.0.1:1");
         setInterval(() => {}, 60000)`,
      ],
    })

    await expect(
      server.request({ type: "discard_draft_attachments", attachments: [] }),
    ).resolves.toMatchObject({ ok: true })

    await server.stop()
  })

  it.each([
    "desktop-entry.ts",
    "start.ts",
  ])("provides control IPC from the directly managed %s sidecar", async (entry) => {
    const workspace = await mkdtemp(join(tmpdir(), "yakitori-sidecar-test-"))
    let server: Awaited<ReturnType<typeof spawnServerProcess>> | undefined
    try {
      server = await spawnServerProcess({
        command: node,
        args: [join(process.cwd(), "src", "server", entry)],
        cwd: workspace,
        env: {
          ...process.env,
          PORT: "0",
          YAKITORI_PROVIDER: "faux",
          YAKITORI_HOME: join(workspace, ".yakitori"),
          YAKITORI_WORKSPACE: workspace,
        },
        onStderr: () => {},
      })

      await expect(
        server.request({
          type: "import_attachment_paths",
          sessionId: "session_missing",
          ownerId: "draft_missing",
          paths: [],
        }),
      ).resolves.toEqual({
        requestId: expect.any(String),
        ok: false,
        error: "Session session_missing was not found.",
      })
    } finally {
      await server?.stop()
      await rm(workspace, { recursive: true, force: true })
    }
  })

  it("validates actual PDF snapshots and byte commands over the live sidecar", async () => {
    const workspace = await mkdtemp(
      join(tmpdir(), "yakitori-pdf-sidecar-test-"),
    )
    let server: Awaited<ReturnType<typeof spawnServerProcess>> | undefined
    const storage = join(workspace, ".yakitori")
    const pdf = pdfFixture(["First page", "Second page"])
    const png = Buffer.from(pngImageBase64, "base64")
    try {
      server = await spawnServerProcess({
        command: node,
        args: [join(process.cwd(), "src", "server", "desktop-entry.ts")],
        cwd: workspace,
        env: {
          ...process.env,
          PORT: "0",
          YAKITORI_PROVIDER: "faux",
          YAKITORI_HOME: storage,
          YAKITORI_WORKSPACE: workspace,
        },
        onStderr: () => {},
      })
      const pdfPath = join(workspace, "report.png")
      const pngPath = join(workspace, "shot.pdf")
      await writeFile(pdfPath, pdf)
      await writeFile(pngPath, png)
      const picked = await server.request({
        type: "import_attachment_paths",
        rolloutId: "draft_mixed",
        ownerId: "draft_paths",
        paths: [pdfPath, pngPath],
      })
      expect(picked).toMatchObject({
        ok: true,
        attachments: [
          {
            name: "report.png",
            mediaType: "application/pdf",
            sizeBytes: pdf.byteLength,
          },
          {
            name: "shot.pdf",
            mediaType: "image/png",
            sizeBytes: png.byteLength,
          },
        ],
      })
      if (!picked.ok || picked.attachments === undefined)
        throw new Error("Import failed")
      const storedPdf = picked.attachments[0]
      if (storedPdf === undefined) throw new Error("No PDF attachment")
      expect(storedPdf).not.toHaveProperty("pageCount")
      expect(storedPdf).not.toHaveProperty("detail")
      const pdfUrl = `${server.url}/rollouts/${requireStoredAssetSource(storedPdf.file).rolloutId}/assets/${requireStoredAssetSource(storedPdf.file).path}`
      await writeFile(pdfPath, "%PDF-1.4\ninvalid")
      const stored = await fetch(pdfUrl)
      expect(stored.status).toBe(200)
      expect(stored.headers.get("content-type")).toContain("application/pdf")
      expect(Buffer.from(await stored.arrayBuffer())).toEqual(pdf)

      const pasted = await server.request({
        type: "import_attachment_bytes",
        rolloutId: "draft_mixed",
        ownerId: "draft_bytes",
        items: [{ name: "pasted.pdf", data: new Uint8Array(pdf) }],
      })
      expect(pasted).toMatchObject({
        ok: true,
        attachments: [{ name: "pasted.pdf", mediaType: "application/pdf" }],
      })
      if (!pasted.ok || pasted.attachments === undefined)
        throw new Error("Byte import failed")

      const invalid = await server.request({
        type: "import_attachment_bytes",
        rolloutId: "draft_mixed",
        ownerId: "draft_invalid",
        items: [
          { name: "valid.pdf", data: new Uint8Array(pdf) },
          {
            name: "broken.pdf",
            data: new Uint8Array(Buffer.from("%PDF-1.4\ninvalid")),
          },
        ],
      })
      expect(invalid).toMatchObject({ ok: false })
      await expect(
        stat(
          join(
            storage,
            "files",
            "draft_mixed",
            "attachments",
            "staging",
            "draft_invalid",
          ),
        ),
      ).rejects.toMatchObject({ code: "ENOENT" })

      expect(
        await server.request({
          type: "discard_draft_attachments",
          attachments: [...picked.attachments, ...pasted.attachments],
        }),
      ).toMatchObject({ ok: true })
      expect((await fetch(pdfUrl)).status).toBe(404)
    } finally {
      await server?.stop()
      await rm(workspace, { recursive: true, force: true })
    }
  })

  it("allows a real sidecar to spend multiple startup intervals rebuilding session indexes", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "yakitori-sidecar-upgrade-"))
    const root = join(workspace, "sessions")
    let server: Awaited<ReturnType<typeof spawnServerProcess>> | undefined
    try {
      const store = await SqliteThreadStore.open(root)
      try {
        const now = new Date().toISOString()
        for (const id of ["first", "second", "third"]) {
          await store.createThread({
            id,
            conversationId: id,
            createdAt: now,
            updatedAt: now,
          })
          await store.persistThread(id, "turn_start")
          await store.shutdownThread(id)
        }
      } finally {
        await store.close()
      }
      {
        using db = new DatabaseSync(join(root, "sessions.sqlite"))
        db.exec("UPDATE projection_version SET version=1")
      }

      // Advance only the parent clock, in the order progress reaches the pipe.
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
      let elapsed = 0
      server = await spawnServerProcess({
        command: node,
        args: [join(process.cwd(), "src", "server", "desktop-entry.ts")],
        cwd: workspace,
        env: {
          ...process.env,
          PORT: "0",
          YAKITORI_PROVIDER: "faux",
          YAKITORI_HOME: workspace,
          YAKITORI_WORKSPACE: workspace,
        },
        timeoutMs: 300,
        onStdout(line) {
          if (line.startsWith("yakitori-projection-progress ")) {
            vi.advanceTimersByTime(210)
            elapsed += 210
          }
        },
      })
      expect(elapsed).toBeGreaterThan(600)
      vi.advanceTimersByTime(300)
      vi.useRealTimers()
      expect((await fetch(`${server.url}/health`)).status).toBe(200)
    } finally {
      vi.useRealTimers()
      await server?.forceStop()
      await rm(workspace, { recursive: true, force: true })
    }
  })

  it.each([
    "no progress",
    "repeated progress",
  ])("kills a stalled child with %s despite log noise", async (scenario) => {
    const childStarted = Promise.withResolvers<number>()
    let pid: number | undefined
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    try {
      const starting = spawnServerProcess({
        command: node,
        args: [
          "-e",
          `const repeat = ${scenario === "repeated progress"};
           if (repeat) console.log("yakitori-projection-progress 1");
           console.log("child-pid " + process.pid);
           if (repeat) console.log("yakitori-projection-progress 1");
           console.log("still waiting");
           setInterval(() => {}, 60000)`,
        ],
        timeoutMs: 300,
        onStdout: (line) => {
          if (line.startsWith("child-pid ")) {
            pid = Number(line.slice("child-pid ".length))
            vi.advanceTimersByTime(200)
          }
          if (line === "still waiting" && pid !== undefined)
            childStarted.resolve(pid)
        },
      })
      const rejected = expect(starting).rejects.toThrow(
        "did not report a listening URL",
      )
      const childPid = await childStarted.promise
      expect(isProcessRunning(childPid)).toBe(true)
      await vi.advanceTimersByTimeAsync(100)
      await rejected
      vi.useRealTimers()
      await expect.poll(() => isProcessRunning(childPid)).toBe(false)
    } finally {
      vi.useRealTimers()
      if (pid !== undefined && isProcessRunning(pid)) {
        process.kill(pid, "SIGKILL")
      }
    }
  })

  it("rejects when the child exits before listening", async () => {
    await expect(
      spawnServerProcess({
        command: node,
        args: ["-e", `console.error("boom"); process.exit(3)`],
        onStderr: () => {},
      }),
    ).rejects.toThrow("exited before listening (code 3")
  })

  it("leaves a draining child alive until forceStop is requested", async () => {
    const draining = Promise.withResolvers<void>()
    const server = await spawnServerProcess({
      command: node,
      args: [
        "-e",
        `process.on("SIGTERM", () => console.log("draining"));
         console.log("yakitori-listening http://127.0.0.1:1");
         setInterval(() => {}, 60000)`,
      ],
      onStdout: (line) => {
        if (line === "draining") draining.resolve()
      },
    })

    try {
      let stopped = false
      const stopping = server.stop().then(() => {
        stopped = true
      })
      await draining.promise

      expect(stopped).toBe(false)
      expect(server.child.exitCode).toBeNull()
      expect(server.child.signalCode).toBeNull()
      await server.forceStop()
      await stopping
      expect(stopped).toBe(true)
      expect(server.child.signalCode).toBe("SIGKILL")
    } finally {
      await server.forceStop()
    }
  })

  it("stops a well-behaved child with SIGTERM alone", async () => {
    const server = await spawnServerProcess({
      command: node,
      args: [
        "-e",
        `process.on("SIGTERM", () => process.exit(0));
         console.log("yakitori-listening http://127.0.0.1:1");
         setInterval(() => {}, 60000)`,
      ],
    })

    await server.stop()

    expect(server.child.exitCode).toBe(0)
  })
})

function isProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") {
      return false
    }
    throw error
  }
}
