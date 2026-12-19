import {
  mkdir,
  mkdtemp,
  open,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { flock } from "fs-ext"
import { parse } from "smol-toml"
import { describe, expect, it, vi } from "vitest"
import { ConfigurationError } from "../../src/server/config-errors.ts"
import {
  ConfigVersionConflictError,
  createUserConfigStore,
} from "../../src/server/user-config.ts"

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>()
  return {
    ...actual,
    writeFile: vi.fn(actual.writeFile),
    rename: vi.fn(actual.rename),
  }
})

describe("user config", () => {
  it("can create and remove a project override without copying inherited connection details or losing comments", async () => {
    await withConfigPath(async (configPath) => {
      const root = dirname(configPath)
      const path = join(root, ".yakitori", "config.toml")
      const store = createUserConfigStore({ configPath, workspaceRoot: root })
      const source = `# Notes\n[projects."${root}"]\ntrust_level = "trusted"\n[mcp_servers.docs]\ncommand = "test" # retained\n`
      await writeFile(configPath, source)
      const read = () => store.readSnapshot({ cwd: root, includeMcp: true })
      const [user, project] = (await read()).layers
      if (!user || !project) throw new Error("Missing layers")
      const edit = {
        cwd: root,
        project: { expectedUserVersion: user.version },
        keyPath: ["mcp_servers", "docs"],
        expectedVersion: project.version,
      }
      const saved = await store.writeValue({
        ...edit,
        value: { disabled_tools: ["write"] },
      })
      expect(saved.configuration.mcpServers?.docs).toMatchObject({
        command: "test",
        disabledTools: ["write"],
      })
      expect(parse(await readFile(path, "utf8"))).toEqual({
        mcp_servers: { docs: { disabled_tools: ["write"] } },
      })
      expect(await readFile(configPath, "utf8")).toBe(source)
      await expect(
        store.writeValue({ ...edit, remove: true }),
      ).rejects.toBeInstanceOf(ConfigVersionConflictError)
      const current = `# keep this\ninstructions = "one" # local\n${await readFile(path, "utf8")}`
      await writeFile(path, current)
      const version = (await read()).layers[1]?.version
      if (!version) throw new Error("Missing project layer")
      const restored = await store.writeValue({
        ...edit,
        expectedVersion: version,
        remove: true,
      })
      expect(restored.configuration.mcpServers?.docs).toEqual({
        command: "test",
      })
      expect(await readFile(path, "utf8")).toContain(
        '# keep this\ninstructions = "one" # local',
      )
      await store.writeValue({
        keyPath: ["mcp_servers", "docs", "enabled"],
        value: false,
      })
      expect(await readFile(configPath, "utf8")).toContain(
        'command = "test" # retained',
      )
      await expect(
        store.writeValue({
          ...edit,
          expectedVersion: restored.layers[1]?.version ?? "",
          value: { enabled: true },
        }),
      ).rejects.toBeInstanceOf(ConfigVersionConflictError)
    })
  })

  it("refuses untrusted, invalid and redirected project writes before replacing files", async () => {
    await withConfigPath(async (configPath) => {
      const root = dirname(configPath),
        dir = join(root, ".yakitori")
      const store = createUserConfigStore({ configPath, workspaceRoot: root })
      const write = async (value: unknown) => {
        const { layers } = await store.readSnapshot({
          cwd: root,
          includeMcp: true,
        })
        return store.writeValue({
          keyPath: ["mcp_servers", "docs"],
          value,
          cwd: root,
          expectedVersion: layers[1]?.version ?? "",
          project: { expectedUserVersion: layers[0]?.version ?? "" },
        })
      }
      await writeFile(configPath, "# untrusted\n")
      await expect(write({ command: "unsafe" })).rejects.toThrow(/not trusted/)
      await writeFile(
        configPath,
        `[projects."${root}"]\ntrust_level = "trusted"\n`,
      )
      await expect(write({ url: "file:///invalid" })).rejects.toThrow(/HTTP/)
      await mkdir(join(root, "other"))
      await symlink(join(root, "other"), dir)
      await expect(write({ command: "unsafe" })).rejects.toThrow(/symbolic/)
      await expect(
        readFile(join(root, "other", "config.toml")),
      ).rejects.toMatchObject({ code: "ENOENT" })
    })
  })
  it("persists disabled usage sources and rejects unknown source IDs before writing", async () => {
    await withConfigPath(async (configPath) => {
      const store = createUserConfigStore({ configPath })
      const keyPath = ["usage", "disabled_sources"]
      await store.writeValue({
        keyPath,
        value: ["codex", "acp:local", "codex"],
      })
      await expect(
        store.writeValue({ keyPath, value: ["unsupported"] }),
      ).rejects.toBeInstanceOf(ConfigurationError)
      expect(
        (await createUserConfigStore({ configPath }).readConfiguration()).usage,
      ).toEqual({
        disabledSources: ["codex", "acp:local"],
      })
    })
  })

  it("round-trips subagent model exposure and rejects invalid settings before writing", async () => {
    await withConfigPath(async (configPath) => {
      const store = createUserConfigStore({ configPath })
      expect(
        (await store.readConfiguration()).agents?.exposeModelOverrides ?? false,
      ).toBe(false)
      const enabled = await store.writeValue({
        keyPath: ["agents", "expose_model_overrides"],
        value: true,
      })
      expect(enabled.configuration.agents).toEqual({
        exposeModelOverrides: true,
      })
      expect((await store.readConfiguration()).agents).toEqual({
        exposeModelOverrides: true,
      })
      const content = await readFile(configPath, "utf8")
      for (const value of [
        "true",
        1,
        { expose_model_overrides: true, model: "unknown" },
      ]) {
        await expect(
          store.writeValue({ keyPath: ["agents"], value }),
        ).rejects.toBeInstanceOf(ConfigurationError)
        expect(await readFile(configPath, "utf8")).toBe(content)
      }
      await expect(
        store.writeValue({
          keyPath: ["agents", "expose_model_overrides"],
          value: "true",
        }),
      ).rejects.toBeInstanceOf(ConfigurationError)
      const disabled = await store.writeValue({
        keyPath: ["agents", "expose_model_overrides"],
        value: false,
      })
      expect(disabled.configuration.agents).toEqual({
        exposeModelOverrides: false,
      })
    })
  })

  it("requires an explicit account to enable X search and validates the integration before writing", async () => {
    await withConfigPath(async (configPath) => {
      const store = createUserConfigStore({ configPath })
      const keyPath = ["plugins", "x_search"]
      const account = { account_id: "account_grok" }
      const configured = await store.writeValue({ keyPath, value: account })
      expect(configured.configuration.plugins?.xSearch).toEqual({
        enabled: false,
        accountId: "account_grok",
      })
      const enabled = { ...account, enabled: true }
      await store.writeValue({ keyPath, value: enabled })
      const content = await readFile(configPath, "utf8")
      for (const value of [
        true,
        { enabled: true },
        { enabled: "true", ...account },
        { enabled: true, account_id: "" },
        { ...enabled, model: "another-model" },
        { ...enabled, api_key: "invalid" },
      ]) {
        await expect(
          store.writeValue({ keyPath, value }),
        ).rejects.toBeInstanceOf(ConfigurationError)
      }
      expect(await readFile(configPath, "utf8")).toBe(content)
      for (const model of ["grok-4.7", "grok-4.6"]) {
        await store.writeValue({ keyPath, value: { ...enabled, model } })
        const reloaded = await createUserConfigStore({
          configPath,
        }).readConfiguration()
        expect(reloaded.plugins?.xSearch).toEqual({
          enabled: true,
          accountId: "account_grok",
          model,
        })
      }
    })
  })

  it("prevents even trusted projects from enabling X search or changing the selected account", async () => {
    await withConfigPath(async (configPath) => {
      const workspace = join(dirname(configPath), "workspace")
      const projectConfig = join(workspace, ".yakitori", "config.toml")
      await mkdir(dirname(projectConfig), { recursive: true })
      await writeFile(
        configPath,
        `[projects."${workspace}"]\ntrust_level = "trusted"\n[plugins.x_search]\naccount_id = "mine"\n`,
      )
      const store = createUserConfigStore({
        configPath,
        workspaceRoot: workspace,
      })
      for (const change of ["enabled = true", 'account_id = "other"']) {
        await writeFile(projectConfig, `[plugins.x_search]\n${change}\n`)
        await expect(
          store.readConfiguration({ cwd: workspace }),
        ).rejects.toMatchObject({
          path: await realpath(projectConfig),
          keyPath: "plugins",
        })
      }
      await expect(
        store.writeValue({
          cwd: workspace,
          keyPath: ["plugins", "x_search", "enabled"],
          value: true,
        }),
      ).rejects.toThrow("user configuration")
      expect((await store.readConfiguration()).plugins?.xSearch).toEqual({
        enabled: false,
        accountId: "mine",
      })
    })
  })

  it("validates HTTP MCP configuration before committing it", async () => {
    await withConfigPath(async (configPath) => {
      const store = createUserConfigStore({ configPath })
      await writeFile(configPath, 'instructions = "keep"\n')
      const value = {
        url: "https://example.com/mcp",
        http_headers: { "X-Client": "yakitori" },
        env_http_headers: { Authorization: "MCP_AUTH" },
        enabled_tools: ["search"],
        disabled_tools: ["delete"],
        startup_timeout_ms: 1000,
        tool_timeout_ms: 2000,
        oauth: {
          client_id: "yakitori-client",
          client_secret_env_var: "MCP_CLIENT_SECRET",
          scopes: ["read", "write"],
        },
      }
      const saved = await store.writeValue({
        keyPath: ["mcp_servers", "remote"],
        value,
      })
      expect(saved.configuration.mcpServers?.remote).toEqual({
        url: "https://example.com/mcp",
        httpHeaders: { "X-Client": "yakitori" },
        envHttpHeaders: { Authorization: "MCP_AUTH" },
        enabledTools: ["search"],
        disabledTools: ["delete"],
        startupTimeoutMs: 1000,
        toolTimeoutMs: 2000,
        oauth: {
          clientId: "yakitori-client",
          clientSecretEnvVar: "MCP_CLIENT_SECRET",
          scopes: ["read", "write"],
        },
      })
      const content = await readFile(configPath, "utf8")
      for (const invalid of [
        { ...value, command: "node" },
        { ...value, http_headers: { "bad header": "value" } },
        { ...value, tool_timeout_ms: 0 },
        { ...value, tool_timeout_ms: 2_147_483_648 },
        { ...value, startup_timeout_ms: 2_147_483_648 },
        { ...value, startup_timeout_ms: 4_294_967_296 },
        { ...value, url: "file:///tmp/server" },
        { ...value, oauth: { client_secret_env_var: "SECRET" } },
        { ...value, oauth: { scopes: ["read write"] } },
        { ...value, oauth: { client_id: "" } },
        { ...value, oauth: { client_secret: "must not be stored here" } },
      ]) {
        await expect(
          store.writeValue({
            keyPath: ["mcp_servers", "remote"],
            value: invalid,
          }),
        ).rejects.toBeInstanceOf(ConfigurationError)
        expect(await readFile(configPath, "utf8")).toBe(content)
      }
    })
  })

  it("omits the preference when the injected file is missing", async () => {
    await withConfigPath(async (configPath) => {
      const store = createUserConfigStore({ configPath })

      await expect(store.read()).resolves.toBeUndefined()
      await expect(store.readConfiguration()).resolves.toEqual({})
    })
  })

  it("reads the model context window alongside the model preference", async () => {
    await withConfigPath(async (configPath) => {
      await writeFile(
        configPath,
        [
          'provider = "codex"',
          'model = "gpt-5.6-sol"',
          "model_context_window = 600000",
          "",
        ].join("\n"),
      )
      const store = createUserConfigStore({ configPath })

      await expect(store.readConfiguration()).resolves.toEqual({
        preference: { provider: "codex", model: "gpt-5.6-sol" },
        modelContextWindowTokens: 600_000,
      })
    })
  })

  it("reads the auto-compaction token limit and scope", async () => {
    await withConfigPath(async (configPath) => {
      await writeFile(
        configPath,
        [
          "model_auto_compact_token_limit = 120000",
          'model_auto_compact_token_limit_scope = "body_after_prefix"',
          "",
        ].join("\n"),
      )

      await expect(
        createUserConfigStore({ configPath }).readConfiguration(),
      ).resolves.toEqual({
        modelAutoCompactTokenLimit: 120_000,
        modelAutoCompactTokenLimitScope: "body_after_prefix",
      })
    })
  })

  it.each([
    "model_auto_compact_token_limit = 0",
    'model_auto_compact_token_limit_scope = "prefix"',
  ])("rejects invalid auto-compaction configuration: %s", async (line) => {
    await withConfigPath(async (configPath) => {
      await writeFile(configPath, `${line}\n`)
      await expect(
        createUserConfigStore({ configPath }).readConfiguration(),
      ).rejects.toThrow("model_auto_compact_token_limit")
    })
  })

  it("loads an explicitly enabled shared rollout budget", async () => {
    await withConfigPath(async (configPath) => {
      await writeFile(
        configPath,
        `[features.rollout_budget]\nenabled = true\nlimit_tokens = 1000\nreminder_at_remaining_tokens = [500, 100]\nprefill_token_weight = 0.5\n`,
      )
      expect(
        (await createUserConfigStore({ configPath }).readConfiguration())
          .rolloutBudget,
      ).toEqual({
        limitTokens: 1000,
        reminderAtRemainingTokens: [500, 100],
        samplingTokenWeight: 1,
        prefillTokenWeight: 0.5,
      })
    })
  })

  it("loads MCP servers and Codex-style command hooks", async () => {
    await withConfigPath(async (configPath) => {
      await writeFile(
        configPath,
        [
          "[mcp_servers.local]",
          'command = "node"',
          'args = ["server.mjs"]',
          'cwd = "tools"',
          "startup_timeout_ms = 2500",
          "",
          "[mcp_servers.local.env]",
          'MCP_MODE = "test"',
          "",
          "[[hooks.PreToolUse]]",
          'matcher = "exec_.*"',
          "",
          "[[hooks.PreToolUse.hooks]]",
          'type = "command"',
          'command = "./check-tool.sh"',
          "timeout_ms = 1200",
          "async = false",
          'trusted_hash = "sha256"',
          "",
        ].join("\n"),
      )

      await expect(
        createUserConfigStore({ configPath }).readConfiguration(),
      ).resolves.toMatchObject({
        mcpServers: {
          local: {
            command: "node",
            args: ["server.mjs"],
            cwd: "tools",
            env: { MCP_MODE: "test" },
            startupTimeoutMs: 2500,
          },
        },
        hooks: {
          PreToolUse: [
            {
              matcher: "exec_.*",
              hooks: [
                {
                  type: "command",
                  command: "./check-tool.sh",
                  timeoutMs: 1200,
                  async: false,
                  trustedHash: "sha256",
                },
              ],
            },
          ],
        },
      })
    })
  })

  it.each([
    "limit_tokens = 0\nreminder_at_remaining_tokens = []",
    "limit_tokens = 10\nreminder_at_remaining_tokens = [10]",
    "limit_tokens = 10",
    "limit_tokens = 10\nreminder_at_remaining_tokens = []\nsampling_token_weight = -1",
  ])("rejects an invalid enabled budget instead of silently disabling it: %s", async (settings) => {
    await withConfigPath(async (configPath) => {
      await writeFile(
        configPath,
        `[features.rollout_budget]\nenabled = true\n${settings}\n`,
      )
      await expect(
        createUserConfigStore({ configPath }).readConfiguration(),
      ).rejects.toThrow()
    })
  })

  it("resolves model_instructions_file relative to the config file directory", async () => {
    await withConfigPath(async (configPath) => {
      const configDirectory = dirname(configPath)
      await writeFile(
        join(configDirectory, "model-instructions.md"),
        "\nUse the custom harness instructions.\n",
      )
      await writeFile(
        configPath,
        [
          'model_instructions_file = "model-instructions.md"',
          'instructions = "legacy fallback"',
          "",
        ].join("\n"),
      )
      const store = createUserConfigStore({ configPath })

      await expect(store.readConfiguration()).resolves.toEqual({
        baseInstructions: "Use the custom harness instructions.",
      })
    })
  })

  it("loads the Codex-style shell environment policy", async () => {
    await withConfigPath(async (configPath) => {
      await writeFile(
        configPath,
        [
          "[shell_environment_policy]",
          'inherit = "core"',
          "ignore_default_excludes = false",
          'exclude = ["ACME_*", "CI_?"]',
          'include_only = ["PATH", "HOME", "MY_FLAG"]',
          "",
          "[shell_environment_policy.set]",
          'MY_FLAG = "1"',
          "",
        ].join("\n"),
      )
      const store = createUserConfigStore({ configPath })

      await expect(store.readConfiguration()).resolves.toEqual({
        shellEnvironmentPolicy: {
          inherit: "core",
          ignoreDefaultExcludes: false,
          exclude: ["ACME_*", "CI_?"],
          includeOnly: ["PATH", "HOME", "MY_FLAG"],
          set: { MY_FLAG: "1" },
        },
      })
    })
  })

  it.each([
    ['inherit = "nonee"', 'inherit must be "all", "core", or "none"'],
    ['exlcude = ["API_KEY"]', "Unknown shell_environment_policy field"],
  ])("fails closed for an invalid shell environment policy: %s", async (line, message) => {
    await withConfigPath(async (configPath) => {
      await writeFile(
        configPath,
        ["[shell_environment_policy]", line, ""].join("\n"),
      )
      const store = createUserConfigStore({ configPath })

      await expect(store.readConfiguration()).rejects.toThrow(message)
    })
  })

  it("does not silently replace an unreadable custom instruction file", async () => {
    await withConfigPath(async (configPath) => {
      await writeFile(
        configPath,
        'model_instructions_file = "missing-instructions.md"\n',
      )
      const store = createUserConfigStore({ configPath })

      await expect(store.readConfiguration()).rejects.toThrow(
        "Failed to read model instructions file",
      )
    })
  })

  it("round-trips a preference and preserves unknown TOML keys", async () => {
    await withConfigPath(async (configPath) => {
      await writeFile(
        configPath,
        [
          'provider = "faux"',
          'model = "scripted"',
          "model_context_window = 600000",
          'ui.theme = "dark"',
          "",
          "[[catalog]]",
          'name = "custom"',
          "models = [",
          '  "first",',
          '  "second",',
          "]",
          "",
        ].join("\n"),
      )
      const store = createUserConfigStore({ configPath })
      const preference = {
        provider: "codex",
        model: "gpt-5.6-sol",
        effort: "low",
        speed: "priority",
      }

      await expect(store.write(preference)).resolves.toEqual(preference)
      await expect(store.read()).resolves.toEqual(preference)
      expect(parse(await readFile(configPath, "utf8"))).toEqual({
        provider: "codex",
        model: "gpt-5.6-sol",
        effort: "low",
        speed: "priority",
        model_context_window: 600_000,
        ui: { theme: "dark" },
        catalog: [{ name: "custom", models: ["first", "second"] }],
      })
    })
  })

  it("keeps external executable settings in the user configuration", async () => {
    await withConfigPath(async (configPath) => {
      const workspace = join(dirname(configPath), "workspace")
      const projectConfig = join(workspace, ".yakitori", "config.toml")
      await mkdir(dirname(projectConfig), { recursive: true })
      await writeFile(
        configPath,
        `[projects."${workspace}"]\ntrust_level = "trusted"\n`,
      )
      await writeFile(
        projectConfig,
        '[engines.local]\ncommand = "project-tool"\nlabel = "Local"\n',
      )
      const store = createUserConfigStore({
        configPath,
        workspaceRoot: workspace,
      })
      await expect(
        store.readSnapshot({ cwd: workspace }),
      ).rejects.toMatchObject({
        path: await realpath(projectConfig),
        keyPath: "engines",
      })
      await expect(
        store.writeValue({ cwd: workspace, keyPath: ["engines"], value: {} }),
      ).rejects.toThrow("user configuration")
      expect((await store.readConfiguration()).engines).toBeUndefined()
    })
  })

  it("merges trusted project layers root-to-cwd and reports leaf provenance", async () => {
    await withConfigPath(async (configPath) => {
      const workspace = join(dirname(configPath), "workspace")
      const nested = join(workspace, "packages", "app")
      await mkdir(join(workspace, ".yakitori"), { recursive: true })
      await mkdir(join(nested, ".yakitori"), { recursive: true })
      await writeFile(
        configPath,
        [
          'provider = "codex"',
          'model = "user-model"',
          `[projects."${workspace}"]`,
          'trust_level = "trusted"',
          "",
        ].join("\n"),
      )
      await writeFile(
        join(workspace, ".yakitori", "config.toml"),
        'model = "root-model"\n',
      )
      await writeFile(
        join(nested, ".yakitori", "config.toml"),
        'effort = "high"\n',
      )
      const snapshot = await createUserConfigStore({
        configPath,
        workspaceRoot: workspace,
      }).readSnapshot({ cwd: nested })

      expect(snapshot.configuration.preference).toEqual({
        provider: "codex",
        model: "root-model",
        effort: "high",
      })
      expect(snapshot.layers).toHaveLength(3)
      expect(snapshot.origins.model).toMatchObject({
        source: "project",
        path: await realpath(join(workspace, ".yakitori", "config.toml")),
      })
      expect(snapshot.origins.effort).toMatchObject({
        source: "project",
        path: await realpath(join(nested, ".yakitori", "config.toml")),
      })
    })
  })

  it("lets trusted project config override model retry and timeout policy", async () => {
    await withConfigPath(async (configPath) => {
      const workspace = join(dirname(configPath), "workspace")
      await mkdir(join(workspace, ".yakitori"), { recursive: true })
      await writeFile(
        configPath,
        [
          "[model_transport]",
          "max_attempts = 4",
          "stream_idle_timeout_ms = 300000",
          "[model_transport.providers.kimi-code]",
          "max_attempts = 6",
          `[projects."${workspace}"]`,
          'trust_level = "trusted"',
          "",
        ].join("\n"),
      )
      await writeFile(
        join(workspace, ".yakitori", "config.toml"),
        "[model_transport]\nmax_attempts = 2\n",
      )

      const snapshot = await createUserConfigStore({
        configPath,
        workspaceRoot: workspace,
      }).readSnapshot({ cwd: workspace })

      expect(snapshot.configuration.modelTransport).toEqual({
        maxAttempts: 2,
        streamIdleTimeoutMs: 300_000,
        providers: { "kimi-code": { maxAttempts: 6 } },
      })
      expect(snapshot.origins["model_transport.max_attempts"]?.source).toBe(
        "project",
      )
    })
  })

  it("rejects unknown model request policy fields", async () => {
    await withConfigPath(async (configPath) => {
      await writeFile(configPath, "[model_transport]\nmax_retries = 3\n")

      await expect(
        createUserConfigStore({ configPath }).readConfiguration(),
      ).rejects.toMatchObject({
        name: "ConfigurationError",
        code: "unknown_field",
        path: configPath,
        range: {
          start: { line: 2, column: 1 },
          end: { line: 2, column: 12 },
        },
      })
    })
  })

  it("locates a provider override instead of the same-named default", async () => {
    await withConfigPath(async (configPath) => {
      await writeFile(
        configPath,
        [
          "[model_transport]",
          "max_attempts = 4",
          '[model_transport.providers."kimi-code"]',
          "max_attempts = 0",
          "",
        ].join("\n"),
      )

      await expect(
        createUserConfigStore({ configPath }).readConfiguration(),
      ).rejects.toMatchObject({
        name: "ConfigurationError",
        path: configPath,
        range: {
          start: { line: 4, column: 1 },
          end: { line: 4, column: 13 },
        },
      })
    })
  })

  it("locates an invalid empty table in its lower configuration layer", async () => {
    await withConfigPath(async (configPath) => {
      const workspace = join(dirname(configPath), "workspace")
      const projectPath = join(workspace, ".yakitori", "config.toml")
      await mkdir(dirname(projectPath), { recursive: true })
      await writeFile(
        configPath,
        [
          "[features.rollout_budget]",
          "",
          `[projects."${workspace}"]`,
          'trust_level = "trusted"',
          "",
        ].join("\n"),
      )
      await writeFile(projectPath, 'instructions = "project"\n')

      await expect(
        createUserConfigStore({
          configPath,
          workspaceRoot: workspace,
        }).readConfiguration({ cwd: workspace }),
      ).rejects.toMatchObject({
        name: "ConfigurationError",
        path: configPath,
        range: {
          start: { line: 1, column: 2 },
          end: { line: 1, column: 25 },
        },
      })
    })
  })

  it("rejects stream timeouts above the Node timer boundary", async () => {
    await withConfigPath(async (configPath) => {
      await writeFile(
        configPath,
        "[model_transport]\nstream_idle_timeout_ms = 2147483648\n",
      )

      await expect(
        createUserConfigStore({ configPath }).readConfiguration(),
      ).rejects.toMatchObject({
        name: "ConfigurationError",
        path: configPath,
        range: {
          start: { line: 2, column: 1 },
          end: { line: 2, column: 23 },
        },
      })
    })
  })

  it("loads untrusted project config as disabled without applying it", async () => {
    await withConfigPath(async (configPath) => {
      const workspace = join(dirname(configPath), "workspace")
      await mkdir(join(workspace, ".yakitori"), { recursive: true })
      await writeFile(configPath, 'provider = "codex"\nmodel = "user-model"\n')
      await writeFile(
        join(workspace, ".yakitori", "config.toml"),
        'model = "project-model"\n',
      )
      const snapshot = await createUserConfigStore({
        configPath,
        workspaceRoot: workspace,
      }).readSnapshot({ cwd: workspace })

      expect(snapshot.configuration.preference?.model).toBe("user-model")
      expect(snapshot.layers[1]).toMatchObject({
        source: "project",
        disabledReason: "project is not trusted",
      })
    })
  })

  it("lets an explicit untrusted child override a trusted parent", async () => {
    await withConfigPath(async (configPath) => {
      const workspace = join(dirname(configPath), "workspace")
      const child = join(workspace, "vendor", "untrusted")
      await mkdir(join(child, ".yakitori"), { recursive: true })
      await writeFile(
        configPath,
        [
          `[projects."${workspace}"]`,
          'trust_level = "trusted"',
          "",
          `[projects."${child}"]`,
          'trust_level = "untrusted"',
          "",
        ].join("\n"),
      )
      await writeFile(
        join(child, ".yakitori", "config.toml"),
        'model = "untrusted-model"\n',
      )

      const snapshot = await createUserConfigStore({
        configPath,
        workspaceRoot: workspace,
      }).readSnapshot({ cwd: child })

      expect(snapshot.configuration.preference).toBeUndefined()
      expect(snapshot.layers.at(-1)?.disabledReason).toBe(
        "project is explicitly untrusted",
      )
    })
  })

  it("rejects relative project trust paths", async () => {
    await withConfigPath(async (configPath) => {
      const workspace = join(dirname(configPath), "workspace")
      await mkdir(workspace, { recursive: true })
      await writeFile(configPath, '[projects."."]\ntrust_level = "trusted"\n')

      await expect(
        createUserConfigStore({
          configPath,
          workspaceRoot: workspace,
        }).readSnapshot({ cwd: workspace }),
      ).rejects.toThrow("Project trust path must be absolute")
    })
  })

  it("does not parse malformed project config before trust is established", async () => {
    await withConfigPath(async (configPath) => {
      const workspace = join(dirname(configPath), "workspace")
      await mkdir(join(workspace, ".yakitori"), { recursive: true })
      await writeFile(configPath, 'provider = "codex"\nmodel = "user-model"\n')
      await writeFile(
        join(workspace, ".yakitori", "config.toml"),
        "this is not valid = [toml",
      )

      const snapshot = await createUserConfigStore({
        configPath,
        workspaceRoot: workspace,
      }).readSnapshot({ cwd: workspace })

      expect(snapshot.configuration.preference?.model).toBe("user-model")
      expect(snapshot.layers[1]?.disabledReason).toBe("project is not trusted")
    })
  })

  it("rejects a stale user-layer fingerprint instead of overwriting it", async () => {
    await withConfigPath(async (configPath) => {
      await writeFile(configPath, 'provider = "codex"\nmodel = "one"\n')
      const store = createUserConfigStore({ configPath })
      const version = (await store.readSnapshot()).layers[0]?.version
      expect(version).toBeTypeOf("string")
      await writeFile(configPath, 'provider = "codex"\nmodel = "external"\n')

      await expect(
        store.writeValue({
          keyPath: ["model"],
          value: "ours",
          ...(version === undefined ? {} : { expectedVersion: version }),
        }),
      ).rejects.toThrow("modified since last read")
      expect(await readFile(configPath, "utf8")).toContain('model = "external"')
    })
  })

  it("holds the OS config lock across the complete write", async () => {
    await withConfigPath(async (configPath) => {
      const actual =
        await vi.importActual<typeof import("node:fs/promises")>(
          "node:fs/promises",
        )
      await writeFile(configPath, 'provider = "codex"\nmodel = "one"\n')
      const externalLock = await open(
        `${configPath}.yakitori.lock`,
        "a+",
        0o600,
      )
      const expectLocked = async () => {
        await expect(flockAsync(externalLock.fd, "exnb")).rejects.toMatchObject(
          {
            code: expect.stringMatching(/EAGAIN|EWOULDBLOCK/),
          },
        )
      }
      let staged = false
      let committed = false
      vi.mocked(writeFile).mockImplementation(async (path, ...args) => {
        await actual.writeFile(path, ...args)
        if (
          typeof path === "string" &&
          path.startsWith(`${configPath}.`) &&
          path.endsWith(".tmp")
        ) {
          staged = true
          await expectLocked()
        }
      })
      vi.mocked(rename).mockImplementation(async (...args) => {
        await expectLocked()
        await actual.rename(...args)
        await expectLocked()
        committed = true
      })
      try {
        await expect(
          createUserConfigStore({ configPath }).writeValue({
            keyPath: ["model"],
            value: "two",
          }),
        ).resolves.toMatchObject({
          effective: { model: "two" },
        })
        expect(staged && committed).toBe(true)
        await flockAsync(externalLock.fd, "exnb")
      } finally {
        vi.mocked(writeFile).mockImplementation(actual.writeFile)
        vi.mocked(rename).mockImplementation(actual.rename)
        await flockAsync(externalLock.fd, "un")
        await externalLock.close()
      }
    })
  })

  it.each([
    "preference",
    "value",
  ] as const)("preserves external edits made while staging a %s write", async (kind) => {
    await withConfigPath(async (configPath) => {
      const actual =
        await vi.importActual<typeof import("node:fs/promises")>(
          "node:fs/promises",
        )
      await writeFile(configPath, 'provider = "codex"\nmodel = "one"\n')
      const external = 'provider = "codex"\nmodel = "external"\n'
      let edited = false
      vi.mocked(writeFile).mockImplementation(async (path, ...args) => {
        await actual.writeFile(path, ...args)
        if (
          !edited &&
          typeof path === "string" &&
          path.startsWith(`${configPath}.`) &&
          path.endsWith(".tmp")
        ) {
          edited = true
          await actual.writeFile(configPath, external)
        }
      })
      try {
        const store = createUserConfigStore({ configPath })
        await expect(
          kind === "preference"
            ? store.write({ provider: "codex", model: "ours" })
            : store.writeValue({ keyPath: ["model"], value: "ours" }),
        ).rejects.toBeInstanceOf(ConfigVersionConflictError)
        expect(await readFile(configPath, "utf8")).toBe(external)
      } finally {
        vi.mocked(writeFile).mockImplementation(actual.writeFile)
      }
    })
  })

  it("rejects prototype-bearing key paths without changing Object.prototype", async () => {
    await withConfigPath(async (configPath) => {
      const store = createUserConfigStore({ configPath })

      await expect(
        store.writeValue({
          keyPath: ["__proto__", "yakitoriPolluted"],
          value: true,
        }),
      ).rejects.toThrow("invalid segment")
      expect(Object.hasOwn(Object.prototype, "yakitoriPolluted")).toBe(false)
    })
  })

  it("does not traverse inherited properties while writing a config path", async () => {
    await withConfigPath(async (configPath) => {
      await createUserConfigStore({ configPath }).writeValue({
        keyPath: ["toString", "enabled"],
        value: true,
      })

      expect(parse(await readFile(configPath, "utf8"))).toEqual({
        toString: { enabled: true },
      })
    })
  })

  it("represents large TOML integers exactly on the JSON wire", async () => {
    await withConfigPath(async (configPath) => {
      await writeFile(configPath, "extension_counter = 9007199254740993\n")

      const snapshot = await createUserConfigStore({
        configPath,
      }).readSnapshot()

      expect(snapshot.effective.extension_counter).toBe("9007199254740993")
      expect(() => JSON.stringify(snapshot)).not.toThrow()
    })
  })

  it("returns the requested project scope after a user config write", async () => {
    await withConfigPath(async (configPath) => {
      const workspace = join(dirname(configPath), "workspace")
      await mkdir(join(workspace, ".yakitori"), { recursive: true })
      await writeFile(
        configPath,
        [
          'provider = "codex"',
          'model = "user-model"',
          `[projects."${workspace}"]`,
          'trust_level = "trusted"',
          "",
        ].join("\n"),
      )
      await writeFile(
        join(workspace, ".yakitori", "config.toml"),
        'model = "project-model"\n',
      )

      const snapshot = await createUserConfigStore({
        configPath,
        workspaceRoot: workspace,
      }).writeValue({
        keyPath: ["ui", "theme"],
        value: "dark",
        cwd: workspace,
      })

      expect(snapshot.layers).toHaveLength(2)
      expect(snapshot.configuration.preference).toEqual({
        provider: "codex",
        model: "project-model",
      })
      expect(snapshot.origins.model?.source).toBe("project")
    })
  })

  it("preserves malformed TOML when reading or changing preferences", async () => {
    await withConfigPath(async (configPath) => {
      const content = 'provider = "unterminated\nmodel = "x"\n'
      await writeFile(configPath, content)
      const store = createUserConfigStore({ configPath })
      await expect(store.read()).rejects.toMatchObject({
        name: "ConfigurationError",
        code: "syntax",
        path: configPath,
      })
      await expect(
        store.write({ provider: "codex", model: "new" }),
      ).rejects.toBeInstanceOf(ConfigurationError)
      expect(await readFile(configPath, "utf8")).toBe(content)
    })
  })

  it("reports invalid model metadata instead of returning default configuration", async () => {
    await withConfigPath(async (configPath) => {
      await writeFile(configPath, "model_context_window = 0\n")
      await expect(
        createUserConfigStore({ configPath }).readConfiguration(),
      ).rejects.toMatchObject({
        name: "ConfigurationError",
        code: "invalid_value",
      })
    })
  })

  it("rejects invalid candidate values before committing and permits repair of invalid existing values", async () => {
    await withConfigPath(async (configPath) => {
      const content = 'provider = "codex"\nmodel = "original"\n'
      await writeFile(configPath, content)
      const store = createUserConfigStore({ configPath })
      await expect(
        store.writeValue({
          keyPath: ["mcp_servers", "demo"],
          value: { command: 42 },
        }),
      ).rejects.toBeInstanceOf(ConfigurationError)
      expect(await readFile(configPath, "utf8")).toBe(content)
      await writeFile(
        configPath,
        `${content}[mcp_servers.demo]\ncommand = 42\n`,
      )
      await expect(
        store.writeValue({
          keyPath: ["mcp_servers", "demo", "command"],
          value: "node",
        }),
      ).resolves.toMatchObject({
        configuration: { mcpServers: { demo: { command: "node" } } },
      })
    })
  })

  it("locates semantic errors in a candidate write", async () => {
    await withConfigPath(async (configPath) => {
      const store = createUserConfigStore({ configPath })

      await expect(
        store.writeValue({
          keyPath: ["model_transport", "max_attempts"],
          value: 0,
        }),
      ).rejects.toMatchObject({
        name: "ConfigurationError",
        path: configPath,
        range: {
          start: { line: 2, column: 1 },
          end: { line: 2, column: 13 },
        },
      })
    })
  })

  it("validates the requested project scope before committing a user write", async () => {
    await withConfigPath(async (configPath) => {
      const root = join(dirname(configPath), "root")
      const other = join(dirname(configPath), "other")
      await mkdir(root)
      await mkdir(other)
      const content = 'provider = "codex"\nmodel = "original"\n'
      await writeFile(configPath, content)
      await expect(
        createUserConfigStore({ configPath, workspaceRoot: root }).writeValue({
          keyPath: ["model"],
          value: "changed",
          cwd: other,
        }),
      ).rejects.toThrow("outside the workspace")
      expect(await readFile(configPath, "utf8")).toBe(content)
    })
  })
})

async function withConfigPath(
  run: (configPath: string) => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "yakitori-user-config-"))
  try {
    await run(join(directory, "config.toml"))
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

function flockAsync(
  fileDescriptor: number,
  operation: "ex" | "exnb" | "un",
): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    flock(fileDescriptor, operation, (error) => {
      if (error === null) resolvePromise()
      else rejectPromise(error)
    })
  })
}

it("reloads skill selectors, additional paths, and project instruction discovery settings", async () => {
  await withConfigPath(async (configPath) => {
    const store = createUserConfigStore({ configPath })
    await writeFile(
      configPath,
      'project_root_markers = [".project-root"]\nproject_doc_fallback_filenames = ["RULES.md"]\n[skills]\npaths = ["workflows"]\n[[skills.config]]\nname = "review"\nenabled = false\n',
    )
    const configuration = await store.readConfiguration()
    expect(configuration.projectRootMarkers).toEqual([".project-root"])
    expect(configuration.projectInstructionFilenames).toEqual(["RULES.md"])
    expect(configuration.skills).toEqual({
      paths: [join(dirname(configPath), "workflows")],
      config: [{ name: "review", enabled: false }],
    })
    await writeFile(
      configPath,
      '[skills]\n[[skills.config]]\nname = "review"\nenabled = true\n',
    )
    expect((await store.readConfiguration()).skills?.config).toEqual([
      { name: "review", enabled: true },
    ])
  })
})

it.each([
  'name = "   "',
  'path = ""',
  'name = "review"\npath = "workflows/review/SKILL.md"',
  "path = 42",
  "",
])("rejects invalid skill selectors without coercion: %s", async (selector) => {
  await withConfigPath(async (configPath) => {
    await writeFile(
      configPath,
      `[skills]\n[[skills.config]]\nenabled = true\n${selector}\n`,
    )
    const store = createUserConfigStore({ configPath })
    await expect(store.readConfiguration()).rejects.toThrow("skills.config")
  })
})

it("persists user preferences in config.toml and rejects project-level overrides", async () => {
  await withConfigPath(async (configPath) => {
    const workspace = join(dirname(configPath), "project")
    const projectConfig = join(workspace, ".yakitori", "config.toml")
    await mkdir(dirname(projectConfig), { recursive: true })
    const store = createUserConfigStore({
      configPath,
      workspaceRoot: workspace,
    })

    const written = await store.writeValue({
      keyPath: ["preferences"],
      value: {
        language: "zh-CN",
        dictation_language: "en-US",
        appearance: "dark",
        send_shortcut: "mod-enter",
        developer_tools: true,
        notification_mode: "always",
        notification_sound: false,
        dock_badge: false,
        dock_bounce: false,
        keep_awake: false,
        confirm_quit: "always",
        quit_shortcut: "hold",
        confirm_delete: false,
        confirm_archive: true,
      },
    })
    expect(written.configuration.preferences).toEqual({
      keepAwake: false,
      confirmQuit: "always",
      quitShortcut: "hold",
      confirmDelete: false,
      confirmArchive: true,
      language: "zh-CN",
      dictationLanguage: "en-US",
      appearance: "dark",
      sendShortcut: "mod-enter",
      developerTools: true,
      notificationMode: "always",
      notificationSound: false,
      dockBadge: false,
      dockBounce: false,
    })

    const reopened = createUserConfigStore({
      configPath,
      workspaceRoot: workspace,
    })
    expect((await reopened.readConfiguration()).preferences).toEqual(
      written.configuration.preferences,
    )
    for (const [name, value] of Object.entries({
      developer_tools: "yes",
      keep_awake: "yes",
      confirm_quit: true,
      quit_shortcut: "twice",
      confirm_delete: 1,
      confirm_archive: "no",
    })) {
      await expect(
        store.writeValue({ keyPath: ["preferences", name], value }),
      ).rejects.toThrow(`preferences.${name}`)
    }

    await expect(
      store.writeValue({
        cwd: workspace,
        keyPath: ["preferences", "appearance"],
        value: "light",
      }),
    ).rejects.toThrow(
      "Preferences must be configured in the user configuration.",
    )

    await store.writeValue({
      keyPath: ["projects", workspace, "trust_level"],
      value: "trusted",
    })
    await writeFile(projectConfig, '[preferences]\nappearance = "light"\n')
    await expect(store.readConfiguration({ cwd: workspace })).rejects.toThrow(
      "Preferences must be configured in the user configuration.",
    )
  })
})

it("merges thread_defaults from user and trusted project configs and rejects invalid entries", async () => {
  await withConfigPath(async (configPath) => {
    const root = dirname(configPath)
    const projectDir = join(root, ".yakitori")
    const projectPath = join(projectDir, "config.toml")
    await mkdir(projectDir, { recursive: true })
    const store = createUserConfigStore({ configPath, workspaceRoot: root })

    await writeFile(
      configPath,
      [
        '[thread_defaults.yakitori."openai/gpt-6.3-astra"]',
        'reasoning_effort = "high"',
        '[thread_defaults.antigravity."gemini-4-neon"]',
        'reasoning_effort = "medium"',
        "",
      ].join("\n"),
    )
    await writeFile(
      projectPath,
      [
        '[thread_defaults.yakitori."openai/gpt-6.3-astra"]',
        'reasoning_effort = "xhigh"',
        "",
      ].join("\n"),
    )

    // Untrusted project layer is ignored; global defaults still apply.
    expect(
      (await store.readConfiguration({ cwd: root })).threadDefaults,
    ).toEqual({
      yakitori: { "openai/gpt-6.3-astra": { reasoningEffort: "high" } },
      antigravity: { "gemini-4-neon": { reasoningEffort: "medium" } },
    })

    // Trusting the project overrides the configured model while inheriting others.
    await writeFile(
      configPath,
      [
        `[projects."${root}"]`,
        'trust_level = "trusted"',
        '[thread_defaults.yakitori."openai/gpt-6.3-astra"]',
        'reasoning_effort = "high"',
        '[thread_defaults.antigravity."gemini-4-neon"]',
        'reasoning_effort = "medium"',
        "",
      ].join("\n"),
    )
    expect(
      (await store.readConfiguration({ cwd: root })).threadDefaults,
    ).toEqual({
      yakitori: { "openai/gpt-6.3-astra": { reasoningEffort: "xhigh" } },
      antigravity: { "gemini-4-neon": { reasoningEffort: "medium" } },
    })

    await writeFile(
      projectPath,
      '[thread_defaults.yakitori."openai/gpt-6.3-astra"]\nreasoning_effort = ""\n',
    )
    await expect(store.readConfiguration({ cwd: root })).rejects.toThrow(
      ConfigurationError,
    )

    await writeFile(
      projectPath,
      '[thread_defaults.yakitori."openai/gpt-6.3-astra"]\nunknown_field = "xhigh"\n',
    )
    await expect(store.readConfiguration({ cwd: root })).rejects.toThrow(
      /Unknown thread_defaults field/,
    )
  })
})
