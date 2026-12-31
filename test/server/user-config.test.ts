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
  it("preserves the on-disk file when editor text is invalid or based on a stale revision", async () => {
    await withConfigPath(async (configPath) => {
      const store = createUserConfigStore({ configPath })
      const original = "# unfinished\n[preferences"
      await writeFile(configPath, original)
      const file = await store.readFile()
      expect(file.content).toBe(original)
      const save = (content: string) =>
        store.writeFile({ content, expectedVersion: file.version })
      await expect(save("invalid = [")).rejects.toMatchObject({
        code: "syntax",
      })
      await expect(
        save('[preferences]\nappearance = "neon"'),
      ).rejects.toBeInstanceOf(ConfigurationError)
      expect(await readFile(configPath, "utf8")).toBe(original)
      const repaired = '# notes\r\n[preferences]\r\nappearance = "dark"\r\n'
      await save(repaired)
      await expect(save("")).rejects.toBeInstanceOf(ConfigVersionConflictError)
      expect(await readFile(configPath, "utf8")).toBe(repaired)
    })
  })

  it("checks project trust and both file versions when saving TOML from settings", async () => {
    await withConfigPath(async (configPath) => {
      const root = dirname(configPath)
      const store = createUserConfigStore({ configPath, workspaceRoot: root })
      await writeFile(configPath, "# no trust\n")
      const save = (file: Awaited<ReturnType<typeof store.readFile>>) =>
        store.writeFile({
          cwd: root,
          project: { expectedUserVersion: file.userVersion ?? "" },
          expectedVersion: file.version,
          content: "# project\n",
        })
      const untrusted = await store.readFile(root)
      expect(untrusted.readOnly).toBe(true)
      await expect(save(untrusted)).rejects.toThrow("not trusted")
      const trust = `[projects."${root}"]\ntrust_level = "trusted"\n`
      await writeFile(configPath, trust)
      const before = await store.readFile(root)
      await writeFile(configPath, `# newer\n${trust}`)
      await expect(save(before)).rejects.toBeInstanceOf(
        ConfigVersionConflictError,
      )
      const current = await store.readFile(root)
      await save(current)
      await expect(save(current)).rejects.toBeInstanceOf(
        ConfigVersionConflictError,
      )
      expect(
        await readFile(join(root, ".yakitori", "config.toml"), "utf8"),
      ).toBe("# project\n")
      expect(await readFile(configPath, "utf8")).toBe(`# newer\n${trust}`)
    })
  })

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

  it("persists only the selected search destinations in order and requires explicit key use", async () => {
    await withConfigPath(async (configPath) => {
      const store = createUserConfigStore({ configPath })
      const keyPath = ["plugins", "web_search"]
      const providers = ["tavily", "parallel", "claude"]
      await store.writeValue({ keyPath, value: { providers } })
      for (const value of [
        { providers: [] },
        { providers: ["exa", "exa"] },
        { providers: ["unknown"] },
        { providers, use_environment_keys: "false" },
        { providers, api_key: "invalid" },
      ]) {
        await expect(
          store.writeValue({ keyPath, value }),
        ).rejects.toBeInstanceOf(ConfigurationError)
      }
      const config = await createUserConfigStore({
        configPath,
      }).readConfiguration()
      expect(config.plugins?.webSearch).toEqual({
        providers,
        useEnvironmentKeys: false,
      })
    })
  })

  it("prevents even trusted projects from changing search destinations or accounts", async () => {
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
      for (const change of [
        "[plugins.x_search]\nenabled = true",
        '[plugins.x_search]\naccount_id = "other"',
        '[plugins.web_search]\nproviders = ["claude"]',
      ]) {
        await writeFile(projectConfig, `${change}\n`)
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
      const value = {
        url: "https://example.com/mcp",
        env_http_headers: { Authorization: "MCP_AUTH" },
        oauth: {
          client_id: "yakitori-client",
          client_secret_env_var: "MCP_CLIENT_SECRET",
        },
      }
      await store.writeValue({
        keyPath: ["mcp_servers", "remote"],
        value,
      })
      const content = await readFile(configPath, "utf8")
      for (const invalid of [
        { ...value, command: "node" },
        { ...value, http_headers: { "bad header": "value" } },
        { ...value, tool_timeout_ms: 0 },
        { ...value, tool_timeout_ms: 2_147_483_648 },
        { ...value, url: "file:///tmp/server" },
        { ...value, oauth: { client_secret_env_var: "SECRET" } },
        { ...value, oauth: { scopes: ["read write"] } },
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

  it("preserves unknown TOML keys when updating the model", async () => {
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
      await store.write({ provider: "codex", model: "gpt-5.6-sol" })
      expect(parse(await readFile(configPath, "utf8"))).toMatchObject({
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

it.each([
  'name = "   "',
  'name = "review"\npath = "workflows/review/SKILL.md"',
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
        dictation_backend: "custom",
        dictation_local_model: "sensevoice-small",
        dictation_provider_target: "fixture/asr",
        dictation_custom_endpoint: "http://127.0.0.1:8080/v1",
        dictation_custom_model: "fixture-asr",
        dictation_cleanup: true,
        dictation_cleanup_model: "fixture-cleanup",
        dictation_dictionary: "Yakitori\n听写",
        appearance: "dark",
        send_shortcut: "mod-enter",
        developer_tools: true,
        notification_mode: "always",
        notification_replies: false,
        notification_requests: false,
        notification_failures: false,
        notification_previews: false,
        notification_sound: false,
        dock_badge: false,
        dock_bounce: false,
        keep_awake: false,
        confirm_quit: "always",
        quit_shortcut: "hold",
        confirm_delete: false,
        confirm_archive: true,
        computer_picture_size: "large",
        computer_recording_pointer: false,
      },
    })
    expect(written.configuration.preferences).toEqual({
      keepAwake: false,
      confirmQuit: "always",
      quitShortcut: "hold",
      confirmDelete: false,
      confirmArchive: true,
      computerPictureSize: "large",
      computerRecordingPointer: false,
      language: "zh-CN",
      dictationLanguage: "en-US",
      dictationBackend: "custom",
      dictationLocalModel: "sensevoice-small",
      dictationProviderTarget: "fixture/asr",
      dictationCustomEndpoint: "http://127.0.0.1:8080/v1",
      dictationCustomModel: "fixture-asr",
      dictationCleanup: true,
      dictationCleanupModel: "fixture-cleanup",
      dictationDictionary: "Yakitori\n听写",
      appearance: "dark",
      sendShortcut: "mod-enter",
      developerTools: true,
      notificationMode: "always",
      notificationReplies: false,
      notificationRequests: false,
      notificationFailures: false,
      notificationPreviews: false,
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
      dictation_backend: "unknown",
      dictation_cleanup: "false",
      dictation_dictionary: 42,
      developer_tools: "yes",
      notification_previews: "false",
      keep_awake: "yes",
      confirm_quit: true,
      quit_shortcut: "twice",
      confirm_delete: 1,
      confirm_archive: "no",
      computer_picture_size: "medium",
      computer_recording_pointer: "false",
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

it("accumulates hooks across user and project layers and isolates hook trust state in user config", async () => {
  await withConfigPath(async (configPath) => {
    const workspacePath = join(dirname(configPath), "repo")
    await mkdir(join(workspacePath, ".yakitori"), { recursive: true })
    const workspace = await realpath(workspacePath)
    const projectConfig = join(workspace, ".yakitori", "config.toml")
    const { hookDeclarationKey, hookHandlerHash } = await import(
      "../../src/runtime/extensions/hooks.ts"
    )
    const userCommand = "echo user-hook"
    const projectCommand = "echo project-hook"
    const userHash = hookHandlerHash({ type: "command", command: userCommand })
    const projectHash = hookHandlerHash({
      type: "command",
      command: projectCommand,
    })

    // Project file tries to self-attest trust with inline trusted_hash.
    await writeFile(
      projectConfig,
      `[[hooks.PreToolUse]]\nmatcher = "shell"\nhooks = [{ type = "command", command = "${projectCommand}", trusted_hash = "${projectHash}" }]\n`,
    )
    await writeFile(
      configPath,
      `# User header\n[[hooks.PreToolUse]]\nhooks = [{ type = "command", command = "${userCommand}", trusted_hash = "${userHash}" }]\n`,
    )
    const store = createUserConfigStore({ configPath, workspaceRoot: workspace })

    // Before trusting project, inspectHooks still surfaces project hook as untrusted + projectUntrusted.
    const beforeTrust = await store.inspectHooks({ cwd: workspace })
    expect(beforeTrust.hooks).toHaveLength(2)
    const projectHookBefore = beforeTrust.hooks.find(
      (h) => h.source === "project",
    )
    expect(projectHookBefore).toMatchObject({
      command: projectCommand,
      matcher: "shell",
      trustStatus: "untrusted",
      projectUntrusted: true,
      enabled: true,
    })

    // Trust the project: both user and project PreToolUse hooks accumulate,
    // and project's inline trusted_hash is stripped (must remain untrusted).
    await store.writeValue({
      keyPath: ["projects", workspace, "trust_level"],
      value: "trusted",
    })
    const effectiveBeforeApproval = await store.readConfiguration({
      cwd: workspace,
    })
    expect(effectiveBeforeApproval.hooks?.PreToolUse).toEqual([
      {
        hooks: [
          { type: "command", command: userCommand, trustedHash: userHash },
        ],
      },
      {
        matcher: "shell",
        hooks: [{ type: "command", command: projectCommand }],
      },
    ])

    // Approve the project hook in user-layer hooks.state (preserving user comments).
    const projectKey = hookDeclarationKey(projectConfig, "PreToolUse", 0, 0)
    await store.writeValue({
      keyPath: ["hooks", "state", projectKey],
      value: { enabled: true, trusted_hash: projectHash },
    })
    expect(await readFile(configPath, "utf8")).toContain("# User header")
    const effectiveAfterApproval = await store.readConfiguration({
      cwd: workspace,
    })
    expect(effectiveAfterApproval.hooks?.PreToolUse).toEqual([
      {
        hooks: [
          { type: "command", command: userCommand, trustedHash: userHash },
        ],
      },
      {
        matcher: "shell",
        hooks: [
          {
            type: "command",
            command: projectCommand,
            trustedHash: projectHash,
          },
        ],
      },
    ])
    const inspectedTrusted = await store.inspectHooks({ cwd: workspace })
    expect(
      inspectedTrusted.hooks.find((h) => h.key === projectKey)?.trustStatus,
    ).toBe("trusted")

    // Disabling via user hooks.state omits the hook from runtime config without editing repo file.
    await store.writeValue({
      keyPath: ["hooks", "state", projectKey],
      value: { enabled: false, trusted_hash: projectHash },
    })
    const effectiveDisabled = await store.readConfiguration({ cwd: workspace })
    expect(effectiveDisabled.hooks?.PreToolUse).toHaveLength(1)
    expect(effectiveDisabled.hooks?.PreToolUse?.[0]?.hooks[0]?.command).toBe(
      userCommand,
    )

    // Modifying the project command invalidates trust -> trustStatus becomes "modified".
    await writeFile(
      projectConfig,
      '[[hooks.PreToolUse]]\nmatcher = "shell"\nhooks = [{ type = "command", command = "echo altered" }]\n',
    )
    const inspectedModified = await store.inspectHooks({ cwd: workspace })
    expect(
      inspectedModified.hooks.find((h) => h.key === projectKey)?.trustStatus,
    ).toBe("modified")

    // Project layer cannot declare hooks.state.
    await writeFile(
      projectConfig,
      `[hooks.state."${projectKey}"]\ntrusted_hash = "${projectHash}"\n`,
    )
    await expect(store.readConfiguration({ cwd: workspace })).rejects.toThrow(
      "Hook state must be configured in the user configuration.",
    )
  })
})
