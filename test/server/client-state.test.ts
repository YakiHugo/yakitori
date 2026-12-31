import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import { SessionDatabase } from "../../src/core/session-database.ts"
import { createAppRpcClient } from "../../src/gui/lib/rpc-client.ts"
import { createYakitoriApplication } from "../../src/server/application.ts"
import { createClientStateStore } from "../../src/server/client-state-store.ts"

describe("SQLite client state store", () => {
  it("persists workbench state across database reopen and applies monotonic watermarks", async () => {
    const root = await mkdtemp(join(tmpdir(), "yakitori-client-state-"))
    try {
      const db1 = await SessionDatabase.open(root)
      try {
        const store = createClientStateStore(db1.connection)
        expect(store.read()).toEqual({})

        const first = store.write({
          entries: {
            sidebarWidth: "340",
            sidebarOpen: "false",
            activeProject: "project_1",
          },
          monotonicMax: {
            'sessionReadSeq:["s1","r1"]': 4,
          },
        })
        expect(first.entries).toEqual({
          sidebarWidth: "340",
          sidebarOpen: "false",
          activeProject: "project_1",
          'sessionReadSeq:["s1","r1"]': "4",
        })
        expect(first.changed).toEqual(first.entries)

        // Lower monotonic values never regress; null deletes regular keys.
        const second = store.write({
          entries: {
            sidebarOpen: null,
          },
          monotonicMax: {
            'sessionReadSeq:["s1","r1"]': 2,
          },
        })
        expect(second.entries).toEqual({
          sidebarWidth: "340",
          activeProject: "project_1",
          'sessionReadSeq:["s1","r1"]': "4",
        })
        expect(second.changed).toEqual({ sidebarOpen: null })

        // Higher monotonic value advances.
        const third = store.write({
          monotonicMax: {
            'sessionReadSeq:["s1","r1"]': 9,
          },
        })
        expect(third.entries['sessionReadSeq:["s1","r1"]']).toBe("9")
        expect(third.changed).toEqual({ 'sessionReadSeq:["s1","r1"]': "9" })
      } finally {
        await db1.close()
      }

      // Reopen a fresh SQLite handle to verify real restart durability.
      const db2 = await SessionDatabase.open(root)
      try {
        const reopened = createClientStateStore(db2.connection)
        expect(reopened.read()).toEqual({
          sidebarWidth: "340",
          activeProject: "project_1",
          'sessionReadSeq:["s1","r1"]': "9",
        })
      } finally {
        await db2.close()
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("isolates config.toml under rootDir, injects initial preferences into index.html, and syncs clientState over RPC across restarts", async () => {
    const root = await mkdtemp(join(tmpdir(), "yakitori-e2e-state-"))
    const guiDir = join(root, "gui")
    const workspace = join(root, "workspace")
    await mkdir(guiDir, { recursive: true })
    await mkdir(workspace, { recursive: true })
    await writeFile(
      join(guiDir, "index.html"),
      "<!doctype html><html><head><title>Yakitori</title></head><body></body></html>",
    )

    const listen = async () => {
      const app = await createYakitoriApplication({
        rootDir: root,
        workspace,
        provider: "faux",
        guiStaticDir: guiDir,
      })
      const server = app.createHttpServer()
      await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", () => resolve())
      })
      const address = server.address() as AddressInfo
      return {
        app,
        server,
        url: `http://127.0.0.1:${address.port}`,
        async close() {
          await new Promise<void>((resolve) => server.close(() => resolve()))
          await app.close()
        },
      }
    }

    try {
      const first = await listen()
      const clientA = createAppRpcClient({ apiBase: first.url })
      const clientB = createAppRpcClient({ apiBase: first.url })
      try {
        const notifications: Array<Record<string, string | null>> = []
        clientB.subscribeToClientStateChanges((notification) => {
          if (notification) notifications.push(notification.changed)
        })
        await clientB.request("clientState/read", {})

        await clientA.request("config/write", {
          keyPath: ["preferences"],
          value: {
            language: "zh-CN",
            dictation_language: "en-US",
            appearance: "dark",
            send_shortcut: "mod-enter",
            notification_mode: "off",
            notification_previews: false,
            notification_sound: false,
            dock_badge: false,
            dock_bounce: false,
          },
        })
        await clientA.request("clientState/write", {
          entries: {
            sidebarWidth: "360",
            activeSession: JSON.stringify({
              kind: "native",
              sessionId: "session_abc",
            }),
          },
          monotonicMax: { 'sessionReadSeq:["s1","r1"]': 7 },
        })

        // Second client receives live clientState/changed broadcast.
        await vi.waitFor(() => {
          expect(notifications).toContainEqual({
            sidebarWidth: "360",
            activeSession: JSON.stringify({
              kind: "native",
              sessionId: "session_abc",
            }),
            'sessionReadSeq:["s1","r1"]': "7",
          })
        })

        // Served HTML carries synchronous initial preferences for zero-flash paint.
        const html = await (await fetch(`${first.url}/`)).text()
        expect(html).toContain("window.__YAKITORI_INITIAL_PREFERENCES__=")
        expect(html).toContain('"appearance":"dark"')
        expect(html).toContain('"language":"zh-CN"')
        expect(html).toContain('"notificationPreviews":false')
      } finally {
        clientA.close()
        clientB.close()
        await first.close()
      }

      // Restart on a NEW ephemeral port and verify both preferences and clientState survive.
      const second = await listen()
      const reopened = createAppRpcClient({ apiBase: second.url })
      try {
        expect(second.url).not.toBe(first.url)
        const config = await reopened.request("config/read", {})
        expect(config.configuration.preferences).toEqual({
          keepAwake: true,
          confirmQuit: "active",
          quitShortcut: "single",
          developerTools: false,
          confirmDelete: true,
          confirmArchive: false,
          computerPictureSize: "small",
          computerRecordingPointer: true,
          language: "zh-CN",
          dictationLanguage: "en-US",
          dictationBackend: "apple",
          dictationLocalModel: "qwen3-asr-0.6b",
          dictationProviderTarget: "",
          dictationCustomEndpoint: "",
          dictationCustomModel: "",
          dictationCleanup: false,
          dictationCleanupModel: "",
          dictationDictionary: "",
          appearance: "dark",
          sendShortcut: "mod-enter",
          notificationMode: "off",
          notificationReplies: true,
          notificationRequests: true,
          notificationFailures: true,
          notificationPreviews: false,
          notificationSound: false,
          dockBadge: false,
          dockBounce: false,
        })
        const state = await reopened.request("clientState/read", {})
        expect(state.entries).toEqual({
          sidebarWidth: "360",
          activeSession: JSON.stringify({
            kind: "native",
            sessionId: "session_abc",
          }),
          'sessionReadSeq:["s1","r1"]': "7",
        })
      } finally {
        reopened.close()
        await second.close()
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
