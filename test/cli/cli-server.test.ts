import { execFile, spawn } from "node:child_process"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { PassThrough } from "node:stream"
import { promisify } from "node:util"
import { describe, expect, it } from "vitest"
import { MessageProcessor } from "../../src/server/rpc/message-processor.ts"
import { attachStdioRpcTransport } from "../../src/server/rpc/stdio-transport.ts"
import { createHttpServerHost } from "../../src/server/server-host.ts"
import { createFakeHandlers } from "../server/rpc/testkit.ts"

const cliEntry = resolve("src/cli/main.ts")
const execFileAsync = promisify(execFile)

describe("stdio RPC transport", () => {
  it("handles chunked UTF-8 frames, CRLF, malformed frames, and closes cleanly on EOF", async () => {
    const processor = new MessageProcessor({
      handlers: createFakeHandlers(),
      userAgent: "yakitori/test",
      instanceId: "inst_stdio_1",
    })
    const input = new PassThrough()
    const output = new PassThrough()
    const chunks: string[] = []
    output.on("data", (chunk: Buffer | string) => {
      chunks.push(typeof chunk === "string" ? chunk : chunk.toString("utf8"))
    })
    const transport = attachStdioRpcTransport({
      processor,
      input,
      output,
    })

    const initLine = `${JSON.stringify({
      id: 1,
      method: "initialize",
      params: { clientInfo: { name: "stdio-test-你好", version: "1.0.0" } },
    })}\r\n`
    const initBytes = Buffer.from(initLine, "utf8")
    // Split mid-UTF-8 character to verify StringDecoder handling.
    const splitAt = initBytes.indexOf(Buffer.from("你", "utf8")) + 1
    input.write(initBytes.subarray(0, splitAt))
    input.write(initBytes.subarray(splitAt))
    input.write("{ bad json\n")
    input.write(
      `${JSON.stringify({ id: 2, method: "server/ping", params: {} })}`,
    )
    input.end()

    await transport.closed
    const lines = chunks
      .join("")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>)

    expect(lines).toHaveLength(3)
    expect(lines[0]).toMatchObject({
      id: 1,
      result: { userAgent: "yakitori/test", instanceId: "inst_stdio_1" },
    })
    expect(lines[1]).toMatchObject({ id: null, error: { code: -32700 } })
    expect(lines[2]).toMatchObject({ id: 2, result: {} })
  })
})

describe("CLI commands", () => {
  it("reports stopped status and fails rpc stats with exit code 3 when no server is running", async () => {
    const home = await mkdtemp(join(tmpdir(), "yakitori-cli-stopped-"))
    try {
      const status = await execFileAsync(process.execPath, [
        cliEntry,
        "status",
        "--home",
        home,
        "--json",
      ])
      expect(JSON.parse(status.stdout)).toMatchObject({
        status: "stopped",
        home,
      })

      await expect(
        execFileAsync(process.execPath, [
          cliEntry,
          "rpc",
          "stats",
          "--home",
          home,
          "--json",
        ]),
      ).rejects.toMatchObject({ code: 3 })
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it("attaches status, rpc stats, and session commands to a live server and falls back to read-only SQLite when stopped", async () => {
    const home = await mkdtemp(join(tmpdir(), "yakitori-cli-live-"))
    const workspace = await mkdtemp(join(tmpdir(), "yakitori-cli-ws-"))
    let sessionId: string
    const host = await createHttpServerHost({
      host: "127.0.0.1",
      port: 0,
      owner: "desktop",
      application: {
        rootDir: home,
        workspace,
        userConfigPath: join(home, "config.toml"),
        provider: "faux",
      },
    })
    try {
      const created = await host.application.handlers.createSession({
        title: "CLI inspectable session",
      })
      if (!created.ok) throw new Error(created.error.message)
      sessionId = created.value.session.id
      // Admit one turn so the staged session is durably published in SQLite.
      const submitted = await host.application.handlers.admitInput({
        sessionId,
        requestId: "req_cli_seed",
        content: {
          kind: "input",
          text: "hello",
          elements: [],
          attachments: [],
        },
      })
      if (!submitted.ok) throw new Error(submitted.error.message)
      while (host.application.threadManager.runningTurnCount > 0) {
        await new Promise((r) => setTimeout(r, 20))
      }

      const status = await execFileAsync(process.execPath, [
        cliEntry,
        "status",
        "--home",
        home,
        "--json",
      ])
      expect(JSON.parse(status.stdout)).toMatchObject({
        status: "running",
        owner: "desktop",
        endpoint: host.url,
        instanceId: host.instanceId,
      })

      const listLive = await execFileAsync(process.execPath, [
        cliEntry,
        "session",
        "list",
        "--home",
        home,
        "--json",
      ])
      expect(JSON.parse(listLive.stdout)).toMatchObject({
        source: "rpc",
        sessions: [
          expect.objectContaining({
            id: sessionId,
            title: "CLI inspectable session",
          }),
        ],
      })

      const stats = await execFileAsync(process.execPath, [
        cliEntry,
        "rpc",
        "stats",
        "--home",
        home,
        "--json",
      ])
      expect(JSON.parse(stats.stdout)).toMatchObject({
        gauges: expect.any(Object),
        rpc: expect.any(Object),
      })

      // Export reads SQLite directly even while the writer host holds runtime.lock.
      const exported = await execFileAsync(process.execPath, [
        cliEntry,
        "session",
        "export",
        sessionId,
        "--home",
        home,
        "--format",
        "jsonl",
      ])
      const firstLine = JSON.parse(exported.stdout.trim().split("\n")[0] ?? "")
      expect(firstLine).toMatchObject({
        seq: 0,
        item: { type: "session_meta", metadata: { id: sessionId } },
      })
    } finally {
      await host.close()
    }

    try {
      // With the server stopped, list and read use read-only SQLite without starting a host.
      const listOffline = await execFileAsync(process.execPath, [
        cliEntry,
        "session",
        "list",
        "--home",
        home,
        "--json",
      ])
      expect(JSON.parse(listOffline.stdout)).toMatchObject({
        source: "sqlite",
        sessions: [expect.objectContaining({ id: sessionId })],
      })

      const readOffline = await execFileAsync(process.execPath, [
        cliEntry,
        "session",
        "read",
        sessionId,
        "--home",
        home,
        "--json",
      ])
      expect(JSON.parse(readOffline.stdout)).toMatchObject({
        source: "sqlite",
        session: expect.objectContaining({
          id: sessionId,
          title: "CLI inspectable session",
        }),
      })
    } finally {
      await rm(home, { recursive: true, force: true })
      await rm(workspace, { recursive: true, force: true })
    }
  })

  it("runs yakitori serve --listen stdio:// with clean stdout and bounded EOF exit", async () => {
    const home = await mkdtemp(join(tmpdir(), "yakitori-cli-stdio-"))
    const workspace = await mkdtemp(join(tmpdir(), "yakitori-cli-stdio-ws-"))
    try {
      const child = spawn(
        process.execPath,
        [
          cliEntry,
          "serve",
          "--listen",
          "stdio://",
          "--home",
          home,
          "--workspace",
          workspace,
        ],
        {
          stdio: ["pipe", "pipe", "pipe"],
          env: { ...process.env, YAKITORI_PROVIDER: "faux" },
        },
      )
      const stdoutChunks: string[] = []
      child.stdout.on("data", (chunk: Buffer) => {
        stdoutChunks.push(chunk.toString("utf8"))
      })
      const exitCode = new Promise<number | null>((resolveExit, rejectExit) => {
        child.once("error", rejectExit)
        child.once("exit", (code) => resolveExit(code))
      })

      child.stdin.write(
        `${JSON.stringify({
          id: 1,
          method: "initialize",
          params: { clientInfo: { name: "stdio-e2e", version: "1.0.0" } },
        })}\n`,
      )
      child.stdin.write(
        `${JSON.stringify({ id: 2, method: "server/ping", params: {} })}\n`,
      )
      child.stdin.end()

      const code = await exitCode
      expect(code).toBe(0)
      const frames = stdoutChunks
        .join("")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>)
      expect(frames).toHaveLength(2)
      expect(frames[0]).toMatchObject({
        id: 1,
        result: { protocolVersion: 1 },
      })
      expect(frames[1]).toMatchObject({ id: 2, result: {} })
    } finally {
      await rm(home, { recursive: true, force: true })
      await rm(workspace, { recursive: true, force: true })
    }
  })
})
