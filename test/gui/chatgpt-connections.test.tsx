// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react"
import { userEvent } from "@testing-library/user-event"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import {
  ChatGPTAccountActions,
  ChatGPTAccountDialogs,
  ChatGPTAccountRows,
} from "../../src/gui/components/chatgpt-connections.tsx"
import { ChatGPTUsageLink } from "../../src/gui/components/chatgpt-usage-link.tsx"
import { useChatGPTConnections } from "../../src/gui/components/use-chatgpt-connections.ts"
import { useSessionStore } from "../../src/gui/store/renderer-stores.ts"
import { createInitialSessionState } from "../../src/gui/store/session-state.ts"
import type { ChatGPTConnectionState } from "../../src/server/chatgpt-connections.ts"
import { setTestRendererState } from "../support/renderer-state-fixture.ts"

const { request, changes, loadProviders } = vi.hoisted(() => ({
  request:
    vi.fn<
      (method: string, params: Record<string, unknown>) => Promise<unknown>
    >(),
  changes: new Set<() => void>(),
  loadProviders: vi.fn<() => Promise<void>>(),
}))
vi.mock("../../src/gui/lib/rpc-client.ts", () => ({
  getAppRpcClient: () => ({
    request,
    subscribeToProviderChanges: (listener: () => void) => {
      changes.add(listener)
      return () => changes.delete(listener)
    },
  }),
}))
// Isolate the auth controller/dialog lifecycle from account catalog navigation.
// The production account rows are shared with the unified account list.
function ChatGPTAuthHarness({
  apiBase,
  active,
}: Readonly<{ apiBase: string; active: boolean }>) {
  const connection = useChatGPTConnections(apiBase, active)
  const blocked =
    connection.pending || connection.state?.attempt?.state === "waiting"
  return (
    <>
      {connection.state?.accounts.length === 0 ? (
        <button
          type="button"
          disabled={blocked}
          onClick={() => void connection.signIn({})}
        >
          Continue with ChatGPT
        </button>
      ) : connection.state ? (
        <button
          type="button"
          disabled={blocked}
          onClick={() => connection.open()}
        >
          Add account
        </button>
      ) : null}
      <ChatGPTAccountRows connection={connection} onOpen={() => {}} />
      {connection.state?.accounts.map((account) => (
        <ChatGPTAccountActions
          key={account.id}
          connection={connection}
          accountId={account.id}
        />
      ))}
      <ChatGPTAccountDialogs connection={connection} active={active} />
      <ChatGPTUsageLink />
    </>
  )
}
const empty: ChatGPTConnectionState = { accounts: [], welcomeRequired: false }
const account = {
  id: "profile-personal",
  providerId: "chatgpt-profile-personal",
  label: "Personal",
  email: "same@example.test",
  state: "connected" as const,
}
const waiting: ChatGPTConnectionState = {
  ...empty,
  attempt: { id: "attempt-one", state: "waiting" },
}
let state: ChatGPTConnectionState
beforeEach(() => {
  state = empty
  request.mockReset().mockImplementation(async (method) => {
    if (method === "chatgpt/read") return state
    if (method === "chatgpt/signIn") {
      state = waiting
      return state
    }
    if (method === "chatgpt/cancel") {
      state = { ...empty, attempt: { id: "attempt-one", state: "cancelled" } }
      return state
    }
    throw new Error(`Unexpected RPC ${method}`)
  })
  loadProviders.mockReset().mockResolvedValue()
  setTestRendererState({ ...createInitialSessionState(), loadProviders })
})
afterEach(() => {
  cleanup()
  changes.clear()
  vi.useRealTimers()
})
async function notify() {
  await act(async () => {
    for (const listener of changes) listener()
  })
}

it("starts sign-in once and cancels the exact attempt on dismissal without rendering auth data", async () => {
  const user = userEvent.setup()
  render(<ChatGPTAuthHarness apiBase="http://localhost:4100" active />)
  const button = await screen.findByRole("button", {
    name: "Continue with ChatGPT",
  })
  fireEvent.click(button)
  fireEvent.click(button)
  await screen.findByText("Waiting for sign-in in your system browser…")
  expect(
    request.mock.calls.filter(([method]) => method === "chatgpt/signIn"),
  ).toHaveLength(1)
  expect(request).toHaveBeenCalledWith("chatgpt/signIn", {})
  expect(screen.queryByRole("link", { name: /sign.in/i })).toBeNull()
  await user.click(screen.getByRole("button", { name: "Close" }))
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith("chatgpt/cancel", {
      attemptId: "attempt-one",
    }),
  )
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
})

it("returns to the desktop once after its own sign-in completes and does not focus saved sessions", async () => {
  const focusWindow = vi.fn().mockResolvedValue(undefined)
  Object.defineProperty(window, "yakitoriDesktop", {
    configurable: true,
    value: { focusWindow },
  })
  state = { ...empty, attempt: { id: "saved", state: "succeeded" } }
  try {
    const user = userEvent.setup()
    render(<ChatGPTAuthHarness apiBase="http://localhost:4100" active />)
    await screen.findByRole("button", { name: "Continue with ChatGPT" })
    expect(focusWindow).not.toHaveBeenCalled()
    await user.click(
      screen.getByRole("button", { name: "Continue with ChatGPT" }),
    )
    await screen.findByText("Waiting for sign-in in your system browser…")
    state = {
      accounts: [account],
      welcomeRequired: false,
      attempt: { id: "attempt-one", state: "succeeded" },
    }
    await notify()
    await waitFor(() => expect(focusWindow).toHaveBeenCalledOnce())
    await notify()
    expect(focusWindow).toHaveBeenCalledOnce()
  } finally {
    Object.defineProperty(window, "yakitoriDesktop", {
      configurable: true,
      value: undefined,
    })
  }
})

it("cancels a browser launch that resolves after its panel was closed", async () => {
  let finish: ((value: ChatGPTConnectionState) => void) | undefined
  request.mockImplementation(async (method) => {
    if (method === "chatgpt/read") return empty
    if (method === "chatgpt/signIn")
      return new Promise<ChatGPTConnectionState>((resolve) => {
        finish = resolve
      })
    if (method === "chatgpt/cancel") return empty
    throw new Error(method)
  })
  const user = userEvent.setup()
  render(<ChatGPTAuthHarness apiBase="http://localhost:4100" active />)
  await user.click(
    await screen.findByRole("button", { name: "Continue with ChatGPT" }),
  )
  await user.click(screen.getByRole("button", { name: "Cancel sign-in" }))
  expect(screen.queryByRole("dialog")).toBeNull()
  await act(async () => finish?.(waiting))
  expect(request).toHaveBeenCalledWith("chatgpt/cancel", {
    attemptId: "attempt-one",
  })
  expect(screen.queryByRole("dialog")).toBeNull()
  expect(
    screen.queryByText("Waiting for sign-in in your system browser…"),
  ).toBeNull()
})

it("keeps saved accounts with matching emails distinct and reconnects the chosen registration", async () => {
  state = {
    accounts: [
      account,
      {
        ...account,
        id: "profile-work",
        providerId: "chatgpt-profile-work",
        label: "Work",
        state: "identity_only",
      },
    ],
    welcomeRequired: false,
  }
  const user = userEvent.setup()
  render(<ChatGPTAuthHarness apiBase="http://localhost:4100" active />)
  await screen.findByText("Personal")
  expect(screen.getByText("Work")).toBeDefined()
  expect(screen.getAllByText("same@example.test")).toHaveLength(2)
  expect(screen.getByText("Plan usage off")).toBeDefined()
  await user.click(
    screen.getByRole("button", { name: "Enable plan usage for Work" }),
  )
  expect(request).toHaveBeenCalledWith("chatgpt/signIn", {
    accountId: "profile-work",
  })
})

it("keeps declined plan permission as identity-only and never shows the plan welcome", async () => {
  const user = userEvent.setup()
  render(<ChatGPTAuthHarness apiBase="http://localhost:4100" active />)
  await user.click(
    await screen.findByRole("button", { name: "Continue with ChatGPT" }),
  )
  state = {
    accounts: [{ ...account, state: "identity_only" }],
    attempt: { id: "attempt-one", state: "identity_only" },
    welcomeRequired: false,
  }
  await notify()
  expect(
    await screen.findByText("Signed in. ChatGPT plan usage wasn’t enabled."),
  ).toBeDefined()
  expect(
    screen.queryByRole("dialog", { name: "You’re using your ChatGPT plan" }),
  ).toBeNull()
  await waitFor(() => expect(loadProviders).toHaveBeenCalledOnce())
})

it("discloses unconfirmed remote revocation after local signout with a usage-settings link", async () => {
  state = { accounts: [account], welcomeRequired: false }
  request.mockImplementation(async (method) => {
    if (method === "chatgpt/read") return state
    if (method === "chatgpt/signOut")
      return {
        accounts: [
          { ...account, state: "signed_out", remoteRevocation: "unconfirmed" },
        ],
        welcomeRequired: false,
      }
    throw new Error(method)
  })
  const user = userEvent.setup()
  render(<ChatGPTAuthHarness apiBase="http://localhost:4100" active />)
  await user.click(
    await screen.findByRole("button", { name: "Sign out Personal" }),
  )
  expect(request).toHaveBeenCalledWith("chatgpt/signOut", {
    accountId: "profile-personal",
  })
  expect(
    await screen.findByText(/Remote revocation wasn’t confirmed/),
  ).toBeDefined()
  expect(
    screen.getByRole("link", { name: "Manage usage ↗" }).getAttribute("href"),
  ).toBe("https://chatgpt.com/settings/usage")
  expect(screen.queryByRole("button", { name: "Sign out Personal" })).toBeNull()
})

it("ignores an older read after a newer sign-out action", async () => {
  state = { accounts: [account], welcomeRequired: false }
  const user = userEvent.setup()
  render(<ChatGPTAuthHarness apiBase="http://localhost:4100" active />)
  await screen.findByText("Personal")
  let staleRead: ((value: ChatGPTConnectionState) => void) | undefined
  request.mockImplementation(async (method) => {
    if (method === "chatgpt/read")
      return new Promise<ChatGPTConnectionState>((resolve) => {
        staleRead = resolve
      })
    if (method === "chatgpt/signOut")
      return {
        accounts: [{ ...account, state: "signed_out" }],
        welcomeRequired: false,
      }
    throw new Error(method)
  })
  await notify()
  await user.click(screen.getByRole("button", { name: "Sign out Personal" }))
  await screen.findByText("Signed out")
  await act(async () => staleRead?.(state))
  expect(screen.getByText("Signed out")).toBeDefined()
})

it("attempts cancellation after an unresolved launch unmounts and reports failure visibly", async () => {
  let finish: ((value: ChatGPTConnectionState) => void) | undefined
  request.mockImplementation(async (method) => {
    if (method === "chatgpt/read") return empty
    if (method === "chatgpt/signIn")
      return new Promise<ChatGPTConnectionState>((resolve) => {
        finish = resolve
      })
    if (method === "chatgpt/cancel")
      throw new Error("fake connection interrupted")
    throw new Error(method)
  })
  const user = userEvent.setup()
  const view = render(
    <ChatGPTAuthHarness apiBase="http://localhost:4100" active />,
  )
  await user.click(
    await screen.findByRole("button", { name: "Continue with ChatGPT" }),
  )
  view.unmount()
  await act(async () => finish?.(waiting))
  expect(request).toHaveBeenCalledWith("chatgpt/cancel", {
    attemptId: "attempt-one",
  })
  expect(useSessionStore.getState().message).toBe(
    "Could not confirm ChatGPT sign-in cancellation. Reopen Providers settings to cancel it.",
  )
})

it("allows cancelling again after a failed cancellation and blocks another sign-in", async () => {
  const user = userEvent.setup()
  render(<ChatGPTAuthHarness apiBase="http://localhost:4100" active />)
  await user.click(
    await screen.findByRole("button", { name: "Continue with ChatGPT" }),
  )
  await screen.findByText("Waiting for sign-in in your system browser…")
  request.mockImplementation(async (method) => {
    if (method === "chatgpt/cancel") throw new Error("interrupted")
    if (method === "chatgpt/read") return waiting
    throw new Error(method)
  })
  await user.click(screen.getByRole("button", { name: "Cancel sign-in" }))
  expect(await screen.findByRole("alert")).toHaveProperty(
    "textContent",
    "Could not confirm sign-in cancellation. Cancel again before starting another sign-in.",
  )
  expect(
    screen.getByRole("button", { name: "Continue with ChatGPT" }),
  ).toHaveProperty("disabled", true)
  request.mockImplementation(async () => empty)
  await user.click(screen.getByRole("button", { name: "Cancel sign-in" }))
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: "Cancel sign-in" })).toBeNull(),
  )
  expect(
    request.mock.calls.filter(([method]) => method === "chatgpt/cancel"),
  ).toHaveLength(2)
  expect(screen.queryByRole("alert")).toBeNull()
})

it("polls waiting attempts without overlapping slow reads", async () => {
  vi.useFakeTimers()
  const view = render(
    <ChatGPTAuthHarness apiBase="http://localhost:4100" active />,
  )
  await act(async () => {})
  await act(async () => {
    fireEvent.click(
      screen.getByRole("button", { name: "Continue with ChatGPT" }),
    )
  })
  let finish: ((value: ChatGPTConnectionState) => void) | undefined
  request.mockImplementation(async (method) => {
    if (method === "chatgpt/read")
      return new Promise<ChatGPTConnectionState>((resolve) => {
        finish = resolve
      })
    if (method === "chatgpt/cancel") return empty
    throw new Error(method)
  })
  await act(async () => {
    await vi.advanceTimersByTimeAsync(5_000)
  })
  expect(
    request.mock.calls.filter(([method]) => method === "chatgpt/read"),
  ).toHaveLength(2)
  await act(async () =>
    finish?.({
      accounts: [account],
      welcomeRequired: true,
      attempt: { id: "attempt-one", state: "succeeded" },
    }),
  )
  expect(
    screen.getByRole("dialog", { name: "You’re using your ChatGPT plan" }),
  ).toBeDefined()
  view.unmount()
})

it("retries a failed reconnect against the same saved registration", async () => {
  state = { accounts: [account], welcomeRequired: false }
  request.mockImplementation(async (method) => {
    if (method === "chatgpt/read") return state
    if (method === "chatgpt/signIn") throw new Error("browser could not open")
    throw new Error(method)
  })
  const user = userEvent.setup()
  render(<ChatGPTAuthHarness apiBase="http://localhost:4100" active />)
  await user.click(
    await screen.findByRole("button", { name: "Reconnect Personal" }),
  )
  await screen.findByRole("alert")
  expect(screen.queryByRole("textbox", { name: "Account label" })).toBeNull()
  await user.click(
    screen.getByRole("button", { name: "Continue with ChatGPT" }),
  )
  expect(
    request.mock.calls.filter(([method]) => method === "chatgpt/signIn"),
  ).toEqual([
    ["chatgpt/signIn", { accountId: "profile-personal" }],
    ["chatgpt/signIn", { accountId: "profile-personal" }],
  ])
})

it("resynchronizes signout and its revocation warning after navigating away during the request", async () => {
  state = { accounts: [account], welcomeRequired: false }
  let finish: ((value: ChatGPTConnectionState) => void) | undefined
  request.mockImplementation(async (method) => {
    if (method === "chatgpt/read") return state
    if (method === "chatgpt/signOut")
      return new Promise<ChatGPTConnectionState>((resolve) => {
        finish = resolve
      })
    throw new Error(method)
  })
  const user = userEvent.setup()
  const view = render(
    <ChatGPTAuthHarness apiBase="http://localhost:4100" active />,
  )
  await user.click(
    await screen.findByRole("button", { name: "Sign out Personal" }),
  )
  view.rerender(
    <ChatGPTAuthHarness apiBase="http://localhost:4100" active={false} />,
  )
  state = {
    accounts: [
      { ...account, state: "signed_out", remoteRevocation: "unconfirmed" },
    ],
    welcomeRequired: false,
  }
  await notify()
  await act(async () => finish?.(state))
  view.rerender(<ChatGPTAuthHarness apiBase="http://localhost:4100" active />)
  expect(
    await screen.findByText(/Remote revocation wasn’t confirmed/),
  ).toBeDefined()
  expect(screen.queryByRole("button", { name: "Sign out Personal" })).toBeNull()
})

it("retries a newly named failed attempt against its persisted registration", async () => {
  state = { accounts: [account], welcomeRequired: false }
  request.mockImplementation(async (method) => {
    if (method === "chatgpt/read") return state
    if (method === "chatgpt/signIn") {
      state = {
        accounts: [
          account,
          {
            ...account,
            id: "profile-research",
            providerId: "chatgpt-research",
            label: "Research",
            state: "signed_out",
          },
        ],
        welcomeRequired: false,
        attempt: {
          id: "research-attempt",
          accountId: "profile-research",
          state: "failed",
        },
      }
      return state
    }
    throw new Error(method)
  })
  const user = userEvent.setup()
  render(<ChatGPTAuthHarness apiBase="http://localhost:4100" active />)
  await user.click(await screen.findByRole("button", { name: "Add account" }))
  await user.type(
    screen.getByRole("textbox", { name: "Account label" }),
    "Research",
  )
  await user.click(
    screen.getByRole("button", { name: "Continue with ChatGPT" }),
  )
  await screen.findByText("ChatGPT sign-in did not finish. Try again.")
  await user.click(
    screen.getByRole("button", { name: "Continue with ChatGPT" }),
  )
  expect(
    request.mock.calls.filter(([method]) => method === "chatgpt/signIn"),
  ).toEqual([
    ["chatgpt/signIn", { label: "Research" }],
    ["chatgpt/signIn", { accountId: "profile-research" }],
  ])
})

it("reconciles a terminal sign-in after early dismissal without reopening the dialog", async () => {
  state = {
    accounts: [{ ...account, state: "signed_out" }],
    welcomeRequired: false,
  }
  let finish: ((value: ChatGPTConnectionState) => void) | undefined
  request.mockImplementation(async (method) => {
    if (method === "chatgpt/read") return state
    if (method === "chatgpt/signIn")
      return new Promise<ChatGPTConnectionState>((resolve) => {
        finish = resolve
      })
    throw new Error(method)
  })
  const user = userEvent.setup()
  render(<ChatGPTAuthHarness apiBase="http://localhost:4100" active />)
  await user.click(
    await screen.findByRole("button", { name: "Reconnect Personal" }),
  )
  await user.click(screen.getByRole("button", { name: "Cancel sign-in" }))
  state = {
    accounts: [account],
    welcomeRequired: false,
    attempt: { id: "finished", accountId: account.id, state: "succeeded" },
  }
  await notify()
  await act(async () => finish?.(state))
  expect(await screen.findByText("Personal")).toBeDefined()
  expect(screen.queryByText("Signed out")).toBeNull()
  expect(screen.queryByText("Plan usage off")).toBeNull()
  expect(screen.queryByRole("dialog")).toBeNull()
})
