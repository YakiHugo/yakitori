// @vitest-environment happy-dom
import {
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import { userEvent } from "@testing-library/user-event"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { SessionItems } from "../../src/gui/components/sidebar-sessions.tsx"
import {
  initialEngineState,
  useEngineStore,
} from "../../src/gui/store/engine-store.ts"
import { useNoticeStore } from "../../src/gui/store/notice-store.ts"
import type {
  WorkbenchExternalSession,
  WorkbenchSession,
} from "../../src/protocol/workbench.ts"
import { setTestRendererState } from "../support/renderer-state-fixture.ts"

const nativeSession = {
  id: "session_native_1",
  conversationId: "session_native_1",
  rolloutId: "session_native_1",
  active: false,
  status: "idle",
  seq: 1,
  workingDirectory: "/workspace",
  createdAt: "2026-10-08T00:00:00Z",
  updatedAt: "2026-10-08T00:00:00Z",
  title: "Native conversation",
} satisfies WorkbenchSession

const acpSession = {
  id: "session_acp_1",
  engineId: "antigravity",
  workingDirectory: "/workspace",
  createdAt: "2026-10-08T00:00:00Z",
  updatedAt: "2026-10-08T00:00:00Z",
  title: "ACP conversation",
} satisfies WorkbenchExternalSession

beforeEach(() => {
  useEngineStore.setState(
    {
      ...initialEngineState,
      engines: [
        {
          id: "yakitori",
          label: "Yakitori",
          kind: "native",
          available: true,
          capabilities: {
            resume: true,
            load: true,
            list: true,
            fork: true,
            steer: true,
            queue: true,
            subagents: true,
          },
        },
        {
          id: "antigravity",
          label: "Antigravity",
          kind: "acp",
          available: true,
          capabilities: {
            resume: true,
            load: true,
            list: true,
            fork: false,
            steer: false,
            queue: false,
            subagents: false,
          },
        },
      ],
    },
    true,
  )
  useNoticeStore.getState().reset()
  setTestRendererState(
    {
      sessionsByProject: {
        "": { sessions: [nativeSession, acpSession] },
      },
    },
    true,
  )
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  useNoticeStore.getState().reset()
})

it("copies session_id and engine for both native and ACP sessions", async () => {
  const writeClipboardText = vi.fn(async () => {})
  vi.stubGlobal("yakitoriDesktop", { writeClipboardText })
  const user = userEvent.setup()

  render(<SessionItems />)

  expect(
    screen.queryByRole("button", { name: /^Session actions for / }),
  ).toBeNull()

  await user.pointer({
    target: screen.getByRole("button", { name: "Native conversation" }),
    keys: "[MouseRight]",
  })
  await user.click(
    within(
      screen.getByRole("menu", {
        name: "Session actions for Native conversation",
      }),
    ).getByRole("menuitem", { name: "Copy session ID and engine" }),
  )

  await waitFor(() => {
    expect(writeClipboardText).toHaveBeenCalledWith(
      "session_id: session_native_1\nengine: yakitori",
    )
    expect(useNoticeStore.getState().notices).toMatchObject([
      {
        tone: "neutral",
        message: "Copied session ID and engine",
      },
    ])
  })

  await user.pointer({
    target: screen.getByRole("button", { name: "ACP conversation" }),
    keys: "[MouseRight]",
  })
  await user.click(
    within(
      screen.getByRole("menu", {
        name: "Session actions for ACP conversation",
      }),
    ).getByRole("menuitem", { name: "Copy session ID and engine" }),
  )

  await waitFor(() => {
    expect(writeClipboardText).toHaveBeenLastCalledWith(
      "session_id: session_acp_1\nengine: antigravity",
    )
    expect(useNoticeStore.getState().notices).toMatchObject([
      {
        tone: "neutral",
        message: "Copied session ID and engine",
      },
    ])
  })
})

it("reports an error notice when copying session_id and engine fails", async () => {
  const writeClipboardText = vi.fn(async () => {
    throw new Error("clipboard denied")
  })
  vi.stubGlobal("yakitoriDesktop", { writeClipboardText })
  const user = userEvent.setup()

  render(<SessionItems />)

  await user.pointer({
    target: screen.getByRole("button", { name: "ACP conversation" }),
    keys: "[MouseRight]",
  })
  await user.click(
    within(
      screen.getByRole("menu", {
        name: "Session actions for ACP conversation",
      }),
    ).getByRole("menuitem", { name: "Copy session ID and engine" }),
  )

  await waitFor(() => {
    expect(useNoticeStore.getState().notices).toMatchObject([
      {
        tone: "error",
        message: "Could not copy session ID and engine.",
      },
    ])
  })
})
