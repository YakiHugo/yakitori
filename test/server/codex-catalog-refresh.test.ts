import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it, onTestFinished, vi } from "vitest"
import { resolveCodexAccountIdentity } from "../../src/runtime/providers/codex-credentials.ts"
import bundled from "../../src/runtime/providers/codex-client-version.json" with {
  type: "json",
}
import { createProviderRegistry } from "../../src/runtime/models/provider-registry.ts"
import { createProviderService } from "../../src/server/provider-service.ts"
import { createUserConfigStore } from "../../src/server/user-config.ts"

it("revalidates each Codex account without blocking cached reads or replacing active Turn metadata", async () => {
  const root = await mkdtemp(join(tmpdir(), "yakitori-codex-refresh-"))
  const userConfig = createUserConfigStore({
    configPath: join(root, "config.toml"),
  })
  const registry = createProviderRegistry({})
  const registration = registry.register("configured", {})
  const create = () =>
    createProviderService({
      userConfig,
      credentialDirectory: join(root, "keys"),
      registry: () => registry,
      apply: (providers) => registration.replace(providers),
    })
  let service = create()
  const client = registry.createClient()
  onTestFinished(async () => {
    await client.close()
    await service.close()
    await registry.close()
    vi.unstubAllGlobals()
    await rm(root, { recursive: true, force: true })
  })
  const checks = vi.fn<typeof fetch>()
  const requests: string[] = []
  vi.stubGlobal(
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      const headers = new Headers(init?.headers)
      if (url.href === "https://registry.npmjs.org/@openai%2Fcodex/latest") {
        expect(headers.has("authorization")).toBe(false)
        expect(headers.has("chatgpt-account-id")).toBe(false)
        return checks(input, init)
      }
      const account = headers.get("chatgpt-account-id")
      const version = url.searchParams.get("client_version")
      requests.push(`${account}:${version}`)
      if (version === "9.0.0" && account === "b")
        return Response.json({ models: [] })
      return Response.json({
        models: [
          {
            slug: `model-${account}`,
            context_window: version === bundled.clientVersion ? 100000 : 200000,
          },
          ...(version === bundled.clientVersion
            ? []
            : [
                {
                  slug: "gpt-6.3-astra",
                  default_reasoning_level: "medium",
                  supported_reasoning_levels: [
                    { effort: "medium" },
                    { effort: "max" },
                    { effort: "ultra" },
                    { effort: "persistent" },
                  ],
                },
              ]),
        ],
      })
    },
  )
  await service.checkCodexVersion()
  expect(checks).not.toHaveBeenCalled()
  for (const id of ["a", "b"]) {
    const path = join(root, `${id}.json`)
    await writeFile(
      path,
      JSON.stringify({
        last_refresh: new Date().toISOString(),
        tokens: {
          access_token: `access-${id}`,
          refresh_token: "refresh",
          account_id: id,
        },
      }),
    )
    const owner = await resolveCodexAccountIdentity({ path })
    if (!owner) throw new Error("Missing fixture account")
    await service.write({
      id,
      configuration: {
        name: id,
        service: "codex",
        authentication: "codex_cli",
        credentialPath: path,
        credentialOwner: owner,
        baseURL: "https://chatgpt.com/backend-api/codex",
        wireApi: "openai_responses",
        models: [],
      },
    })
  }
  const pending = Promise.withResolvers<Response>()
  checks.mockReturnValueOnce(pending.promise)
  const checking = service.checkCodexVersion()
  const ids = async (id: string) =>
    (await service.readModels(id)).models.map((model) => model.id)
  expect(await ids("a")).toEqual(["model-a"])
  expect(await ids("b")).toEqual(["model-b"])
  const turn = client.startTurn("a")
  await turn.models.refresh()
  const target = { provider: "a", model: "model-a" }
  pending.resolve(Response.json({ name: "@openai/codex", version: "9.0.0" }))
  await checking
  await expect.poll(() => ids("a")).toEqual(["model-a", "gpt-6.3-astra"])
  await expect
    .poll(() => registry.models("b").status?.().error)
    .toContain("no usable models")
  expect(await ids("b")).toEqual(["model-b"])
  expect(turn.models.capacity(target)?.contextWindowTokens).toBe(100000)
  expect(registry.models("a").capacity(target)?.contextWindowTokens).toBe(
    200000,
  )
  expect(
    registry.models("a").resolve({ provider: "a", model: "gpt-6.3-astra" }),
  ).toMatchObject({
    defaultEffort: "medium",
    efforts: ["medium", "max", "ultra"],
  })
  expect(checks).toHaveBeenCalledTimes(1)
  await turn.close()
  checks.mockResolvedValueOnce(
    Response.json({ name: "@openai/codex", version: "9.0.1" }),
  )
  const refreshed = await service.refreshCatalog("b")
  expect(refreshed.models.map((model) => model.id)).toEqual([
    "model-b",
    "gpt-6.3-astra",
  ])
  expect(requests).toContain("b:9.0.1")
  await service.close()
  service = create()
  await service.reload()
  await service.checkCodexVersion()
  const previous = requests.length
  expect(await ids("b")).toEqual(["model-b", "gpt-6.3-astra"])
  expect(requests).toHaveLength(previous)
  expect(checks).toHaveBeenCalledTimes(2)
})
