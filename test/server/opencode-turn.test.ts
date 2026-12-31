import { setImmediate } from "node:timers/promises"
import { expect, it } from "vitest"
import { DirectTurn } from "../../src/server/engines/direct.ts"
import { OpenCodeTurn } from "../../src/server/engines/opencode/turn.ts"

it.each([
  [true, "cancelled"],
  [false, "disconnected"],
] as const)("waits for abort acknowledgement (%s) when OpenCode closes the event stream first", async (accepted, status) => {
  const events = new TransformStream<Uint8Array, Uint8Array>()
  const dispatched = Promise.withResolvers<void>()
  const outcomes: string[] = []
  const turn = new DirectTurn(
    (event) => {
      if (event.type === "turn.status") outcomes.push(event.status)
    },
    () => {},
  )
  let aborts = 0
  const active = new OpenCodeTurn(
    {
      connected: true,
      async request(_cwd, path, signal) {
        if (path === "/event")
          return new Response(events.readable, {
            headers: { "content-type": "text/event-stream" },
          })
        dispatched.resolve()
        return new Promise<Response>((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason))
        })
      },
      async json(_cwd, path) {
        if (path !== "/session/session/abort") throw new Error(path)
        if (++aborts > 1) return true
        await events.writable.close()
        // Deliver the HTTP acknowledgement on the next event-loop turn.
        await setImmediate()
        if (!accepted) throw new Error("Abort failed")
        return true
      },
    },
    "/tmp",
    "session",
    turn,
  )
  const done = active.run("run", undefined)
  await dispatched.promise
  if (accepted) await active.cancel()
  else await expect(active.cancel()).rejects.toThrow("Abort failed")
  await done
  expect(outcomes).toEqual([status])
  expect(aborts).toBe(1)
})
