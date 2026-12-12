import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it, onTestFinished, vi } from "vitest"
import { createCodexClientVersions } from "../../src/runtime/providers/codex-client-version.ts"
import bundled from "../../src/runtime/providers/codex-client-version.json" with {
  type: "json",
}

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "yakitori-codex-versions-"))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  let time = 1_000_000
  const fetchFn = vi.fn<typeof fetch>()
  const create = () =>
    createCodexClientVersions({ directory, fetchFn, now: () => time })
  return {
    create,
    fetchFn,
    advance: (ms: number) => {
      time += ms
    },
  }
}

it("shares the registry lookup, persists its freshness and rejects older releases", async () => {
  const { create, fetchFn, advance } = await fixture()
  const versions = create()
  expect(versions.current()).toBe(bundled.clientVersion)
  fetchFn.mockResolvedValueOnce(
    Response.json({ name: "@openai/codex", version: "9.10.0" }),
  )
  await Promise.all([versions.refresh(), versions.refresh(true)])
  expect(fetchFn).toHaveBeenCalledTimes(1)
  expect(versions.current()).toBe("9.10.0")
  await versions.close()
  const restarted = create()
  advance(3_599_999)
  await restarted.refresh()
  expect(restarted.current()).toBe("9.10.0")
  expect(fetchFn).toHaveBeenCalledTimes(1)
  advance(1)
  fetchFn.mockResolvedValueOnce(
    Response.json({ name: "@openai/codex", version: "9.9.0" }),
  )
  await restarted.refresh()
  expect(fetchFn).toHaveBeenCalledTimes(2)
  expect(restarted.current()).toBe("9.10.0")
  expect(restarted.current("10.0.0")).toBe("10.0.0")
})

it.each([
  "offline",
  "unavailable",
  "invalid JSON",
  "prerelease",
])("backs off after %s and lets a manual check bypass the delay", async (mode) => {
  const { create, fetchFn, advance } = await fixture()
  const versions = create()
  if (mode === "offline")
    fetchFn.mockRejectedValueOnce(new TypeError("offline"))
  else if (mode === "unavailable")
    fetchFn.mockResolvedValueOnce(new Response(null, { status: 503 }))
  else if (mode === "invalid JSON")
    fetchFn.mockResolvedValueOnce(new Response("bad"))
  else
    fetchFn.mockResolvedValueOnce(
      Response.json({ name: "@openai/codex", version: "9.1.0-beta.1" }),
    )
  await versions.refresh()
  expect(versions.current()).toBe(bundled.clientVersion)
  advance(299_999)
  await versions.refresh()
  expect(fetchFn).toHaveBeenCalledTimes(1)
  advance(1)
  fetchFn.mockRejectedValueOnce(new TypeError("offline"))
  await versions.refresh()
  expect(fetchFn).toHaveBeenCalledTimes(2)
  fetchFn.mockResolvedValueOnce(
    Response.json({ name: "@openai/codex", version: "9.1.0" }),
  )
  await versions.refresh(true)
  expect(versions.current()).toBe("9.1.0")
})
