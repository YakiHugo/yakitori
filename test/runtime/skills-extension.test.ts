import { expect, it } from "vitest"
import { createUserInput } from "../../src/core/user-input.ts"
import type { TurnInput } from "../../src/core/session-io.ts"
import { createSkillsExtension } from "../../src/runtime/extensions/skills-extension.ts"
import type { SkillsSource } from "../../src/runtime/extensions/skills.ts"

it("keeps a prepared skill input bound to its catalog reader after another source refresh", async () => {
  let generation = 0
  const source: SkillsSource = {
    async load() {
      const captured = ++generation
      return {
        skills: [
          {
            name: "demo",
            description: "Versioned source",
            path: "skills://package/demo/SKILL.md",
            scope: "user",
          },
        ],
        diagnostics: [],
        resources: {
          async resolve(path) {
            return path
          },
          async read() {
            return {
              text: `Package ${captured}`,
              truncated: false,
              byteCount: 9,
            }
          },
        },
      }
    },
  }
  const extension = createSkillsExtension({ source })
  const active = await extension.prepare({ workingDirectory: "/unused" })
  await source.load({ workingDirectory: "/unused" })
  await expect(
    active.skillTool?.execute({ name: "demo" }, { workspaceRoot: "/unused" }),
  ).resolves.toMatchObject({
    ok: true,
    output: { body: "Package 1", root: "skills://package/demo/" },
  })
  const submitted: TurnInput = {
    submissionId: "selected_skill",
    content: createUserInput("$demo"),
  }
  const expanded = await active.prepareInput?.(submitted, [], () => {})
  expect(expanded).toMatchObject([
    {
      role: "user",
      content: [{ type: "text", text: expect.stringContaining("Package 1") }],
    },
  ])
  expect(JSON.stringify(expanded)).not.toContain("Package 2")
})

it("only exposes model-invocable skills and keeps explicit selections available to the user", async () => {
  const entry = {
    name: "review",
    description: "review",
    scope: "user" as const,
    path: "/skills/review/SKILL.md",
    policy: { allowImplicitInvocation: false },
  }
  const resources = {
    resolve: async (path: string) => path,
    read: async () => ({ text: "selected", truncated: false, byteCount: 8 }),
  }
  const source = {
    load: async () => ({ skills: [entry], diagnostics: [], resources }),
  }
  const privateStep = await createSkillsExtension({ source }).prepare({
    workingDirectory: "/",
  })
  expect(privateStep.skillTool).toBeUndefined()
  expect(
    await privateStep.prepareInput?.(
      { submissionId: "explicit", content: createUserInput("$review") },
      [],
      () => {},
    ),
  ).toMatchObject([
    { content: [{ text: expect.stringContaining("selected") }] },
  ])
  const mixed = {
    load: async () => ({
      skills: [entry, { ...entry, name: "public", policy: {} }],
      diagnostics: [],
      resources,
    }),
  }
  const step = await createSkillsExtension({ source: mixed }).prepare({
    workingDirectory: "/",
  })
  await expect(
    step.skillTool?.execute({ name: "review" }, { workspaceRoot: "/" }),
  ).resolves.toMatchObject({ ok: false, code: "skill_unavailable" })
})

it("continues long skills through their captured resource reader", async () => {
  const body = Buffer.from(`${"语".repeat(90_000)}\nFinal instructions.`)
  const source: SkillsSource = {
    async load() {
      return {
        skills: [
          {
            name: "large",
            description: "Long instructions",
            path: "skills://package/large/SKILL.md",
            scope: "user",
          },
        ],
        diagnostics: [],
        resources: {
          async resolve(path) {
            return path
          },
          async read(_skill, maxBytes, start = 0) {
            let end = Math.min(body.length, start + maxBytes)
            while (end < body.length && (body.readUInt8(end) & 0xc0) === 0x80) end--
            return {
              text: body.toString("utf8", start, end),
              truncated: end < body.length,
              byteCount: end - start,
            }
          },
        },
      }
    },
  }
  const { skillTool } = await createSkillsExtension({ source }).prepare({
    workingDirectory: "/",
  })
  if (!skillTool) throw new Error("Expected a model-invocable skill")
  const first = await skillTool.execute(
    { name: "large" },
    { workspaceRoot: "/" },
  )
  expect(first).toMatchObject({
    ok: true,
    output: { truncated: true, nextByteOffset: 262143 },
  })
  const last = await skillTool.execute(
    { name: "large", byte_offset: 262143 },
    { workspaceRoot: "/" },
  )
  expect(last).toMatchObject({
    ok: true,
    output: { truncated: false, body: body.toString("utf8", 262143) },
  })
  expect(last.content).toContain("\nFinal instructions.")
})
