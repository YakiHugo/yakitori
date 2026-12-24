import { mkdtemp, rm } from "node:fs/promises"
import { get } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import {
  readRuntimeLock,
  RuntimeLockHeldError,
} from "../../src/kernel/runtime-lock.ts"
import type { YakitoriApplication } from "../../src/server/application.ts"
import {
  createHttpServerHost,
  createInProcessServerHost,
} from "../../src/server/server-host.ts"
import { runYakitoriServerProcess } from "../../src/server/server-process.ts"
import {
  clearPersistedServerState,
  readPersistedServerState,
} from "../../src/server/server-state.ts"
import { createAppRpcClient } from "../../src/shared/rpc-client.ts"

describe("runYakitoriServerProcess", () => {
  it("does not acquire browser IPC from an embedding host's environment", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "yakitori-web-host-"))
    const listening = Promise.withResolvers<YakitoriApplication>()
    const originalSend = process.send
    const send = vi.fn(() => true)
    process.send = send
    vi.stubEnv("YAKITORI_DESKTOP_BROWSER", "1")
    const exit = vi
      .spyOn(process, "exit")
      .mockImplementation(() => undefined as never)
    let signalled = false
    let run: Promise<void> | undefined
    try {
      run = runYakitoriServerProcess({
        host: "127.0.0.1",
        port: 0,
        application: {
          rootDir,
          workspace: rootDir,
          userConfigPath: join(rootDir, "config.toml"),
          provider: "faux",
        },
        onListening: (_url, app) => listening.resolve(app),
      })
      void run.catch(listening.reject)
      const app = await listening.promise
      const created = await app.handlers.createSession({})
      expect(created.ok).toBe(true)
      process.emit("SIGINT")
      signalled = true
      await run
      expect(exit).toHaveBeenCalledWith(0)
      expect(send).not.toHaveBeenCalled()
    } finally {
      if (!signalled && run !== undefined) process.emit("SIGINT")
      await run
      exit.mockRestore()
      if (originalSend === undefined) delete process.send
      else process.send = originalSend
      vi.unstubAllEnvs()
      await rm(rootDir, { recursive: true, force: true })
    }
  })

  it("refuses to bind a non-loopback host because the server has no auth", async () => {
    await expect(
      runYakitoriServerProcess({
        host: "0.0.0.0",
        port: 0,
        application: {},
        onListening: () => {},
      }),
    ).rejects.toThrow(
      'Refusing to bind the Yakitori server to non-loopback host "0.0.0.0": ' +
        "the server has no authentication mechanism and must bind a loopback address.",
    )
  })

  it.each([
    "127.0.0.1",
    "localhost",
    "::1",
    "[::1]",
  ])("binds on %s, reports a usable URL, and shuts down cleanly", async (host) => {
    const rootDir = await mkdtemp(join(tmpdir(), "yakitori-server-"))
    const workspace = await mkdtemp(join(tmpdir(), "yakitori-workspace-"))
    const exitSpy = vi
      .spyOn(process, "exit")
      .mockImplementation(() => undefined as never)
    let resolveListening: ((url: string) => void) | undefined
    let rejectListening: ((error: unknown) => void) | undefined
    const listening = new Promise<string>((resolve, reject) => {
      resolveListening = resolve
      rejectListening = reject
    })
    try {
      const run = runYakitoriServerProcess({
        host,
        port: 0,
        application: {
          rootDir,
          workspace,
          userConfigPath: join(rootDir, "config.toml"),
        },
        onListening: (url) => resolveListening?.(url),
      })
      void run.catch((error: unknown) => rejectListening?.(error))
      const url = await listening
      const parsed = new URL(url)
      expect(["127.0.0.1", "[::1]"]).toContain(parsed.hostname)
      expect(Number(parsed.port)).toBeGreaterThan(0)
      // This request targets the test-owned loopback listener, never an HTTP proxy.
      const status = await new Promise<number | undefined>(
        (resolve, reject) => {
          get(`${url}/health`, (response) => {
            response.resume()
            response.once("end", () => resolve(response.statusCode))
            response.once("error", reject)
          }).once("error", reject)
        },
      )
      expect(status).toBe(200)

      process.emit("SIGINT")
      await run
      expect(exitSpy).toHaveBeenCalledWith(0)
    } finally {
      exitSpy.mockRestore()
      await rm(rootDir, { recursive: true, force: true })
      await rm(workspace, { recursive: true, force: true })
    }
  })

  it("publishes server-state.json while listening, revokes it on beginShutdown, and exposes instanceId on initialize", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "yakitori-host-"))
    const workspace = await mkdtemp(join(tmpdir(), "yakitori-host-ws-"))
    const host = await createHttpServerHost({
      host: "127.0.0.1",
      port: 0,
      owner: "serve",
      application: {
        rootDir,
        workspace,
        userConfigPath: join(rootDir, "config.toml"),
        provider: "faux",
      },
    })
    try {
      const state = await readPersistedServerState(
        host.application.sessionStoreRoot,
      )
      expect(state).toMatchObject({
        schemaVersion: 1,
        instanceId: host.instanceId,
        pid: process.pid,
        endpoint: host.url,
        protocolVersion: 1,
        owner: "serve",
      })
      const lock = await readRuntimeLock(host.application.sessionStoreRoot)
      expect(lock?.mode).toBe("listening")

      const client = createAppRpcClient({
        apiBase: host.url,
        clientName: "test-host-client",
        reconnect: false,
        heartbeat: false,
      })
      try {
        const info = await client.connect()
        expect(info.instanceId).toBe(host.instanceId)
        expect(info.protocolVersion).toBe(1)
        expect(info.capabilities?.desktopBrowser).toBe(false)
      } finally {
        client.close()
      }

      // A stale clear with a mismatched instanceId must not delete live state.
      await clearPersistedServerState(
        host.application.sessionStoreRoot,
        "other-instance",
      )
      expect(
        await readPersistedServerState(host.application.sessionStoreRoot),
      ).toBeDefined()

      // Concurrent start on the same home reports RuntimeLockHeldError with mode.
      await expect(
        createHttpServerHost({
          host: "127.0.0.1",
          port: 0,
          application: {
            rootDir,
            workspace,
            userConfigPath: join(rootDir, "config.toml"),
            provider: "faux",
          },
        }),
      ).rejects.toThrow(RuntimeLockHeldError)

      await host.beginShutdown()
      expect(
        await readPersistedServerState(host.application.sessionStoreRoot),
      ).toBeUndefined()
      expect(
        (await readRuntimeLock(host.application.sessionStoreRoot))?.mode,
      ).toBe("draining")
    } finally {
      await host.close()
      await rm(rootDir, { recursive: true, force: true })
      await rm(workspace, { recursive: true, force: true })
    }
  })

  it("keeps in-process transient hosts private without publishing state or registering workspace projects", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "yakitori-private-"))
    const workspace = await mkdtemp(join(tmpdir(), "yakitori-private-ws-"))
    const host = await createInProcessServerHost({
      application: {
        rootDir,
        workspace,
        userConfigPath: join(rootDir, "config.toml"),
        provider: "faux",
      },
    })
    try {
      expect(
        await readPersistedServerState(host.application.sessionStoreRoot),
      ).toBeUndefined()
      expect(
        (await readRuntimeLock(host.application.sessionStoreRoot))?.mode,
      ).toBe("private")
      const projects = await host.application.projectStore.listProjects({
        limit: 100,
      })
      expect(projects.projects).toHaveLength(0)

      const client = createAppRpcClient({
        openTransport: () => host.openTransport(),
        clientName: "test-in-process",
        reconnect: false,
        heartbeat: false,
      })
      try {
        const info = await client.connect()
        expect(info.instanceId).toBe(host.instanceId)
        await expect(client.request("server/ping", {})).resolves.toEqual({})
      } finally {
        client.close()
      }
    } finally {
      await host.close()
      await rm(rootDir, { recursive: true, force: true })
      await rm(workspace, { recursive: true, force: true })
    }
  })
})
