import { execFile } from "node:child_process"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { promisify } from "node:util"
import { describe, expect, it } from "vitest"
import type { StreamFn } from "../../src/runtime/index.ts"
import { createHttpServerHost } from "../../src/server/server-host.ts"
import { readPersistedServerState } from "../../src/server/server-state.ts"
import { createAppRpcClient } from "../../src/shared/rpc-client.ts"
import { inputFixture } from "../fixtures/user-input.ts"

const cliEntry = resolve("src/cli/main.ts")
const execFileAsync = promisify(execFile)

describe("non-interactive session/exec and yakitori exec", () => {
  it("streams JSONL in arrival order when the turn finishes before exec acknowledges it", async () => {
    const home = await mkdtemp(join(tmpdir(), "yakitori-exec-jsonl-"))
    const host = await createHttpServerHost({
      host: "127.0.0.1",
      port: 0,
      application: {
        rootDir: home,
        workspace: home,
        userConfigPath: join(home, "config.toml"),
        provider: "faux",
      },
    })
    try {
      const { handlers, threadManager } = host.application
      const execute = handlers.execSession
      if (!execute) throw new Error("Missing session/exec")
      handlers.execSession = async (input) => {
        const result = await execute(input)
        if (result.ok) {
          await expect
            .poll(() => threadManager.getThread(result.value.sessionId)?.status)
            .toBe("idle")
        }
        return result
      }
      const { stdout } = await execFileAsync(process.execPath, [
        cliEntry,
        "exec",
        "--home",
        home,
        "--cwd",
        home,
        "--jsonl",
        "hello",
      ])
      const lines = stdout
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
      const final = lines.pop()
      expect(final).toMatchObject({ ok: true, answer: "Hello from faux." })
      expect(lines[0]).toMatchObject({
        eventType: "turn.started",
        data: { turnId: final.turnId },
      })
      expect(lines.at(-1)).toMatchObject({ eventType: "turn.completed" })
      expect(
        lines
          .filter((line) => line.type === "delta")
          .map((line) => line.delta)
          .join(""),
      ).toBe(final.answer)
    } finally {
      await host.close()
      await rm(home, { recursive: true, force: true })
    }
  })

  it("enforces server-side noninteractive-deny even when the shared host defaults to always_approve", async () => {
    const home = await mkdtemp(join(tmpdir(), "yakitori-exec-deny-"))
    const workspace = await mkdtemp(join(tmpdir(), "yakitori-exec-deny-ws-"))
    const toolResults: string[] = []
    let callCount = 0
    const stream: StreamFn = async function* (request) {
      callCount += 1
      if (callCount === 1) {
        yield {
          type: "response",
          response: {
            content: [
              {
                type: "tool_call",
                id: "call_exec_1",
                name: "exec_command",
                input: { cmd: "echo forbidden" },
              },
            ],
            stopReason: "tool_use",
          },
        }
        return
      }
      for (const message of request.messages) {
        if (message.role !== "tool") continue
        for (const part of message.content) {
          if (part.type === "text") toolResults.push(part.text)
        }
      }
      yield {
        type: "response",
        response: {
          content: [
            {
              type: "text",
              text: "Handled denied shell command cleanly.",
            },
          ],
          stopReason: "end_turn",
        },
      }
    }

    const host = await createHttpServerHost({
      host: "127.0.0.1",
      port: 0,
      owner: "desktop",
      application: {
        rootDir: home,
        workspace,
        userConfigPath: join(home, "config.toml"),
        provider: "faux",
        approvalPolicy: "always_approve",
        stream,
      },
    })

    try {
      const result = await execFileAsync(process.execPath, [
        cliEntry,
        "exec",
        "--home",
        home,
        "--cwd",
        workspace,
        "--json",
        "try running a shell command",
      ])
      const payload = JSON.parse(result.stdout) as Record<string, unknown>
      expect(payload).toMatchObject({
        version: 1,
        ok: true,
        status: "completed",
        answer: "Handled denied shell command cleanly.",
      })
      expect(toolResults.join("\n")).toContain("Non-interactive deny mode")
    } finally {
      await host.close()
      await rm(home, { recursive: true, force: true })
      await rm(workspace, { recursive: true, force: true })
    }
  })

  it("isolates approval policy when an exec child outlives its parent and later takes an interactive follow-up", async () => {
    const home = await mkdtemp(join(tmpdir(), "yakitori-exec-child-"))
    const workspace = await mkdtemp(join(tmpdir(), "yakitori-exec-child-ws-"))
    const release = Promise.withResolvers<void>()
    const results: string[] = []
    let childStarted = false
    const stream: StreamFn = async function* (request) {
      const last = request.messages.findLast(
        (message) =>
          message.role === "tool" ||
          (message.role === "user" &&
            message.content.some(
              (part) => part.type === "text" && part.text.includes("[test]"),
            )),
      )
      if (last?.role === "tool") {
        if (last.toolCallId.startsWith("shell_")) {
          results.push(JSON.stringify(last.content))
        }
        yield {
          type: "response",
          response: {
            content: [{ type: "text", text: "done" }],
            stopReason: "end_turn",
          },
        }
        return
      }
      if (last?.role !== "user") throw new Error("Missing test prompt")
      const spawn = last.content.some(
        (part) => part.type === "text" && part.text === "[test] start worker",
      )
      const followup = last.content.some(
        (part) => part.type === "text" && part.text === "[test] ask again",
      )
      if (!spawn && !followup) {
        childStarted = true
        await release.promise
      }
      const call = spawn
        ? {
            id: "spawn",
            name: "spawn_agent",
            input: { task_name: "worker", message: "[test] check" },
          }
        : followup
          ? {
              id: "resume",
              name: "followup_task",
              input: { target: "worker", message: "[test] retry" },
            }
          : {
              id: `shell_${results.length}`,
              name: "exec_command",
              input: { cmd: "printf child-allowed" },
            }
      yield {
        type: "response",
        response: {
          content: [{ type: "tool_call", ...call }],
          stopReason: "tool_use",
        },
      }
    }
    const host = await createHttpServerHost({
      host: "127.0.0.1",
      port: 0,
      owner: "desktop",
      application: {
        rootDir: home,
        workspace,
        userConfigPath: join(home, "config.toml"),
        provider: "faux",
        approvalPolicy: "always_approve",
        stream,
      },
    })
    const client = createAppRpcClient({
      apiBase: host.url,
      clientName: "test-exec-child",
      reconnect: false,
      heartbeat: false,
    })
    try {
      const { session } = await client.request("session/create", {
        workingDirectory: workspace,
      })
      const manager = host.application.threadManager
      await client.request("session/exec", {
        sessionId: session.id,
        requestId: "exec_parent",
        content: inputFixture([{ type: "text", text: "[test] start worker" }]),
        approvalMode: "noninteractive-deny",
      })
      await expect
        .poll(() => childStarted && manager.runningTurnCount === 1)
        .toBe(true)
      release.resolve()
      await expect.poll(() => manager.runningTurnCount).toBe(0)
      expect(results[0]).toContain("Non-interactive deny mode")
      await client.request("session/input", {
        sessionId: session.id,
        requestId: "interactive_parent",
        content: inputFixture([{ type: "text", text: "[test] ask again" }]),
      })
      await expect.poll(() => results.length).toBe(2)
      expect(results[1]).toContain("child-allowed")
    } finally {
      release.resolve()
      client.close()
      await host.close()
      await rm(home, { recursive: true, force: true })
      await rm(workspace, { recursive: true, force: true })
    }
  })

  it("rejects session/exec on a busy session and blocks external human steer into an active non-interactive turn", async () => {
    const home = await mkdtemp(join(tmpdir(), "yakitori-exec-busy-"))
    const workspace = await mkdtemp(join(tmpdir(), "yakitori-exec-busy-ws-"))
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const stream: StreamFn = async function* (request) {
      started.resolve()
      const aborted = Promise.withResolvers<void>()
      const onAbort = () => aborted.resolve()
      request.signal?.addEventListener("abort", onAbort, { once: true })
      try {
        await Promise.race([release.promise, aborted.promise])
      } finally {
        request.signal?.removeEventListener("abort", onAbort)
      }
      if (request.signal?.aborted) {
        yield { type: "cancelled" }
        return
      }
      yield {
        type: "response",
        response: {
          content: [{ type: "text", text: "Completed exclusive turn." }],
          stopReason: "end_turn",
        },
      }
    }

    const host = await createHttpServerHost({
      host: "127.0.0.1",
      port: 0,
      owner: "desktop",
      application: {
        rootDir: home,
        workspace,
        userConfigPath: join(home, "config.toml"),
        provider: "faux",
        stream,
      },
    })

    const client = createAppRpcClient({
      apiBase: host.url,
      clientName: "test-exec-isolation",
      reconnect: false,
      heartbeat: false,
    })

    try {
      const created = await client.request("session/create", {
        workingDirectory: workspace,
      })
      const sessionId = created.session.id

      const execStarted = await client.request("session/exec", {
        sessionId,
        requestId: "req_exec_exclusive",
        content: {
          kind: "input",
          text: "exclusive work",
          elements: [],
          attachments: [],
        },
        approvalMode: "noninteractive-deny",
      })
      expect(execStarted.turnId).toBe("req_exec_exclusive")
      await started.promise

      // A second session/exec must fail with session_busy rather than steering.
      await expect(
        client.request("session/exec", {
          sessionId,
          requestId: "req_exec_second",
          content: {
            kind: "input",
            text: "second",
            elements: [],
            attachments: [],
          },
          approvalMode: "noninteractive-deny",
        }),
      ).rejects.toThrow("busy")

      // External Desktop human input must also be blocked from steering into the CLI turn.
      await expect(
        client.request("session/input", {
          sessionId,
          requestId: "req_human_steer",
          content: {
            kind: "input",
            text: "desktop steer",
            elements: [],
            attachments: [],
          },
        }),
      ).rejects.toThrow()

      release.resolve()
      while (host.application.threadManager.runningTurnCount > 0) {
        await new Promise((r) => setTimeout(r, 20))
      }
    } finally {
      release.resolve()
      client.close()
      await host.close()
      await rm(home, { recursive: true, force: true })
      await rm(workspace, { recursive: true, force: true })
    }
  })

  it("runs yakitori exec with a private transient host when no server is running and leaves no state file", async () => {
    const home = await mkdtemp(join(tmpdir(), "yakitori-exec-transient-"))
    const workspace = await mkdtemp(
      join(tmpdir(), "yakitori-exec-transient-ws-"),
    )
    try {
      const result = await execFileAsync(
        process.execPath,
        [
          cliEntry,
          "exec",
          "--home",
          home,
          "--cwd",
          workspace,
          "--json",
          "say hello",
        ],
        {
          env: { ...process.env, YAKITORI_PROVIDER: "faux" },
        },
      )
      const payload = JSON.parse(result.stdout) as Record<string, unknown>
      expect(payload).toMatchObject({
        version: 1,
        ok: true,
        status: "completed",
      })
      expect(typeof payload.answer).toBe("string")
      expect(
        await readPersistedServerState(join(home, "sessions")),
      ).toBeUndefined()
    } finally {
      await rm(home, { recursive: true, force: true })
      await rm(workspace, { recursive: true, force: true })
    }
  })

  it("returns exit code 1 when model refuses a request", async () => {
    const home = await mkdtemp(join(tmpdir(), "yakitori-exec-refused-"))
    const workspace = await mkdtemp(join(tmpdir(), "yakitori-exec-refused-ws-"))
    const stream: StreamFn = async function* () {
      yield {
        type: "response",
        response: {
          content: [{ type: "text", text: "I cannot do that." }],
          stopReason: "content_filter",
        },
      }
    }
    const host = await createHttpServerHost({
      host: "127.0.0.1",
      port: 0,
      owner: "serve",
      application: {
        rootDir: home,
        workspace,
        userConfigPath: join(home, "config.toml"),
        provider: "faux",
        stream,
      },
    })
    try {
      let failed: { code?: number; stdout?: string } | undefined
      try {
        await execFileAsync(process.execPath, [
          cliEntry,
          "exec",
          "--home",
          home,
          "--cwd",
          workspace,
          "--json",
          "forbidden task",
        ])
      } catch (error) {
        failed = error as { code?: number; stdout?: string }
      }
      expect(failed?.code).toBe(1)
      expect(JSON.parse(failed?.stdout ?? "")).toMatchObject({
        version: 1,
        ok: false,
        status: "refused",
        error: { code: "refused" },
      })
    } finally {
      await host.close()
      await rm(home, { recursive: true, force: true })
      await rm(workspace, { recursive: true, force: true })
    }
  })
})
