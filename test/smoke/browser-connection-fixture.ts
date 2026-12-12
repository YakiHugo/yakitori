import { EventEmitter } from "node:events"
import { test as base } from "@playwright/test"
import type { WebContents } from "electron"
import { BrowserDocumentConnection } from "../../src/desktop/browser-observation.ts"

export const test = base.extend<{ connection: BrowserDocumentConnection }>({
  connection: async ({ page }, use) => {
    const session = await page.context().newCDPSession(page)
    const events = new EventEmitter()
    let attached = false
    const connection = new BrowserDocumentConnection(
      {
        isDestroyed: () => page.isClosed(),
        isLoadingMainFrame: () => false,
        getZoomFactor: () => 1,
        isDevToolsOpened: () => false,
        getURL: () => page.url(),
        debugger: {
          on: events.on.bind(events),
          off: events.off.bind(events),
          isAttached: () => attached,
          attach() {
            attached = true
          },
          detach() {
            attached = false
            events.emit("detach")
          },
          sendCommand: session.send.bind(session),
        },
      } as unknown as WebContents,
      undefined,
      { waitForContent: true },
    )
    try {
      await use(connection)
    } finally {
      await connection.close()
      await session.detach()
    }
  },
})
