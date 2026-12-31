import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it } from "vitest"
import type {
  ExtensionHooksListResponse,
  ExtensionSkillsListResponse,
} from "../../../src/protocol/extensions.ts"
import { hookHandlerHash } from "../../../src/runtime/extensions/hooks.ts"
import { createSqliteProjectStore } from "../../../src/server/sqlite-project-store.ts"
import { createUserConfigStore } from "../../../src/server/user-config.ts"
import {
  createFakeHandlers,
  createTestProcessor,
  initializeConnection,
  openTestConnection,
} from "./testkit.ts"

const roots: string[] = []
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  )
})

it("lists, toggles, and reads disabled skills while reporting MCP dependency status", async () => {
  const dir = await mkdtemp(join(tmpdir(), "yakitori-ext-skills-"))
  roots.push(dir)
  const workspace = await realpath(
    await mkdir(join(dir, "repo"), { recursive: true }).then(() =>
      join(dir, "repo"),
    ),
  )
  const skillDir = join(workspace, ".agents", "skills", "figma-handoff")
  await mkdir(join(skillDir, "agents"), { recursive: true })
  const skillPath = await realpath(skillDir).then((p) => join(p, "SKILL.md"))
  await writeFile(
    skillPath,
    "---\nname: figma-handoff\ndescription: Inspect Figma frames\n---\nBody line 1\nBody line 2\n",
  )
  await writeFile(
    join(skillDir, "agents", "openai.yaml"),
    'policy:\n  allow_implicit_invocation: false\ndependencies:\n  tools:\n    - type: mcp\n      value: figma\n      url: https://mcp.figma.com/mcp\n',
  )
  const userConfigPath = join(dir, "home", "config.toml")
  await mkdir(join(dir, "home"), { recursive: true })
  await writeFile(
    userConfigPath,
    '[mcp_servers.linear]\nurl = "https://mcp.linear.app/mcp"\n',
  )

  const projectStore = createSqliteProjectStore(join(dir, "projects.sqlite"))
  const { project } = await projectStore.createProject({
    name: "repo",
    roots: [workspace],
  })
  const userConfig = createUserConfigStore({
    configPath: userConfigPath,
    workspaceRoot: workspace,
  })
  const { processor } = createTestProcessor({
    handlers: createFakeHandlers(),
    projectStore,
    userConfig,
  })
  const connection = openTestConnection(processor)
  await initializeConnection(connection)

  const listed = (await connection.sendRequest("extensions/skills/list", {
    projectId: project.id,
    root: workspace,
  })) as { result: ExtensionSkillsListResponse }
  const found = listed.result.skills.find((s) => s.path === skillPath)
  expect(found).toMatchObject({
    name: "figma-handoff",
    scope: "repo",
    enabled: true,
    allowImplicitInvocation: false,
    mcpDependencies: [
      {
        name: "figma",
        url: "https://mcp.figma.com/mcp",
        status: "missing",
      },
    ],
  })

  // Toggle skill off: remains visible in list and readable via extensions/skills/read.
  const toggled = (await connection.sendRequest("extensions/skills/toggle", {
    projectId: project.id,
    root: workspace,
    path: skillPath,
    enabled: false,
    expectedUserVersion: listed.result.userConfigVersion,
  })) as { result: ExtensionSkillsListResponse }
  expect(
    toggled.result.skills.find((s) => s.path === skillPath)?.enabled,
  ).toBe(false)

  const read = await connection.sendRequest("extensions/skills/read", {
    projectId: project.id,
    root: workspace,
    path: skillPath,
  })
  expect(read).toHaveProperty("result.content", expect.stringContaining("Body line 1"))

  projectStore.close()
})

it("guards hook trust approval against hash drift and manages user hook lifecycle", async () => {
  const dir = await mkdtemp(join(tmpdir(), "yakitori-ext-hooks-"))
  roots.push(dir)
  const workspace = await realpath(
    await mkdir(join(dir, "repo"), { recursive: true }).then(() =>
      join(dir, "repo"),
    ),
  )
  await mkdir(join(workspace, ".yakitori"), { recursive: true })
  const projectConfigPath = join(workspace, ".yakitori", "config.toml")
  const projectSource =
    '[[hooks.PreToolUse]]\nmatcher = "shell"\nhooks = [{ type = "command", command = "echo check" }]\n'
  await writeFile(projectConfigPath, projectSource)

  const userConfigPath = join(dir, "home", "config.toml")
  await mkdir(join(dir, "home"), { recursive: true })
  await writeFile(
    userConfigPath,
    `[projects."${workspace}"]\ntrust_level = "trusted"\n`,
  )

  const projectStore = createSqliteProjectStore(join(dir, "projects.sqlite"))
  const { project } = await projectStore.createProject({
    name: "repo",
    roots: [workspace],
  })
  const userConfig = createUserConfigStore({
    configPath: userConfigPath,
    workspaceRoot: workspace,
  })
  const { processor } = createTestProcessor({
    handlers: createFakeHandlers(),
    projectStore,
    userConfig,
  })
  const connection = openTestConnection(processor)
  await initializeConnection(connection)

  const listed = (await connection.sendRequest("extensions/hooks/list", {
    projectId: project.id,
    root: workspace,
  })) as { result: ExtensionHooksListResponse }
  expect(listed.result.hooks).toHaveLength(1)
  const projectHook = listed.result.hooks[0]
  expect(projectHook?.trustStatus).toBe("untrusted")

  // Reject stale/mismatched hash approval (TOCTOU guard).
  const badTrust = await connection.sendRequest("extensions/hooks/state/write", {
    projectId: project.id,
    root: workspace,
    key: projectHook?.key,
    expectedHash: "wrong-hash",
    trusted: true,
    expectedUserVersion: listed.result.userConfigVersion,
  })
  expect(badTrust).toHaveProperty("error.data.code", "conflict")

  // Approve with matching hash: writes to user config only, repo file stays untouched.
  const approved = (await connection.sendRequest("extensions/hooks/state/write", {
    projectId: project.id,
    root: workspace,
    key: projectHook?.key,
    expectedHash: projectHook?.currentHash,
    trusted: true,
    expectedUserVersion: listed.result.userConfigVersion,
  })) as { result: ExtensionHooksListResponse }
  expect(approved.result.hooks[0]?.trustStatus).toBe("trusted")
  expect(await readFile(projectConfigPath, "utf8")).toBe(projectSource)

  // Cannot remove project hook via user hook delete endpoint.
  const removeProject = await connection.sendRequest("extensions/hooks/remove", {
    projectId: project.id,
    root: workspace,
    key: projectHook?.key,
    expectedUserVersion: approved.result.userConfigVersion,
  })
  expect(removeProject).toHaveProperty("error")

  // Add and remove a user hook cleanly.
  const saved = (await connection.sendRequest("extensions/hooks/save", {
    projectId: project.id,
    root: workspace,
    hook: {
      event: "Stop",
      command: "echo done",
      async: true,
      timeoutMs: 5000,
    },
    expectedUserVersion: approved.result.userConfigVersion,
  })) as { result: ExtensionHooksListResponse }
  const userHook = saved.result.hooks.find((h) => h.source === "user")
  expect(userHook).toMatchObject({
    event: "Stop",
    command: "echo done",
    async: true,
    timeoutMs: 5000,
    trustStatus: "trusted",
    enabled: true,
  })

  const removed = (await connection.sendRequest("extensions/hooks/remove", {
    projectId: project.id,
    root: workspace,
    key: userHook?.key,
    expectedUserVersion: saved.result.userConfigVersion,
  })) as { result: ExtensionHooksListResponse }
  expect(removed.result.hooks.some((h) => h.source === "user")).toBe(false)

  projectStore.close()
})

it("keeps trust and disabled state with individual hooks when groups and handlers shift", async () => {
  const dir = await mkdtemp(join(tmpdir(), "yakitori-ext-shift-"))
  roots.push(dir)
  const configPath = join(dir, "config.toml")
  const hash = hookHandlerHash({ type: "command", command: "echo same" })
  const key = `${configPath}:PreToolUse`
  await writeFile(
    configPath,
    `# User settings

[[hooks.PreToolUse]]
hooks = [{ type = "command", command = "echo first" }]
[[hooks.PreToolUse]]
matcher = "shell"
custom_id = 9007199254740993
hooks = [
  { type = "command", command = "echo same" },
  { type = "command", command = "echo same" },
]
[[hooks.PreToolUse]]
hooks = [{ type = "command", command = "echo changed" }]
[hooks.state."${key}:0:0"]
trusted_hash = "${hookHandlerHash({ type: "command", command: "echo first" })}"
[hooks.state."${key}:1:0"]
trusted_hash = "${hash}"
enabled = false
[hooks.state."${key}:2:0"]
trusted_hash = "previous"
[hooks.state."other-project:PreToolUse:0:0"]
enabled = false
`,
  )
  const userConfig = createUserConfigStore({ configPath })
  const { processor } = createTestProcessor({
    handlers: createFakeHandlers(),
    userConfig,
  })
  const connection = openTestConnection(processor)
  await initializeConnection(connection)
  const initial = await userConfig.inspectHooks()
  const removed = await connection.sendRequest("extensions/hooks/remove", {
    key: `${key}:0:0`,
    expectedUserVersion: initial.userConfigVersion,
  })
  expect(removed).toHaveProperty("result")
  const shifted = await userConfig.inspectHooks()
  expect(shifted.hooks).toMatchObject([
    { command: "echo same", trustStatus: "trusted", enabled: false },
    { command: "echo same", trustStatus: "untrusted", enabled: true },
    { command: "echo changed", trustStatus: "modified" },
  ])
  // The old key now identifies a different command.
  const stale = await connection.sendRequest("extensions/hooks/remove", {
    key: `${key}:0:0`,
    expectedUserVersion: initial.userConfigVersion,
  })
  expect(stale).toHaveProperty("error.data.code", "conflict")

  const moved = await connection.sendRequest("extensions/hooks/save", {
    previousKey: `${key}:0:0`,
    hook: { event: "Stop", command: "echo same" },
    expectedUserVersion: shifted.userConfigVersion,
  })
  expect(moved).toHaveProperty("result")
  const reloaded = createUserConfigStore({ configPath })
  expect((await reloaded.readConfiguration()).hooks).toEqual({
    PreToolUse: [
      { matcher: "shell", hooks: [{ type: "command", command: "echo same" }] },
      {
        hooks: [
          { type: "command", command: "echo changed", trustedHash: "previous" },
        ],
      },
    ],
    Stop: [],
  })
  expect((await reloaded.readSnapshot()).effective.hooks).toHaveProperty(
    "state",
    {
      [`${key}:1:0`]: { trusted_hash: "previous" },
      [`${configPath}:Stop:0:0`]: { enabled: false, trusted_hash: hash },
      "other-project:PreToolUse:0:0": { enabled: false },
    },
  )
  const content = await readFile(configPath, "utf8")
  expect(content).toContain("# User settings")
  expect(content).toContain("custom_id = 9007199254740993")
})
