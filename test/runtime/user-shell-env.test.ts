import { existsSync } from "node:fs"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  applyShellEnvironmentPolicy,
  createUserShellEnv,
  isSparsePath,
  mergeShellEnvironment,
  parseNullEnvironment,
  parsePrintenvEnvironment,
  resolveCommandShell,
} from "../../src/runtime/user-shell-env.ts"

const workspaces: string[] = []

afterEach(async () => {
  await Promise.all(
    workspaces
      .splice(0)
      .map((workspace) => rm(workspace, { recursive: true, force: true })),
  )
})

describe("user shell environment", () => {
  it("prefers the account shell and ignores the parent SHELL variable", async () => {
    const candidates: string[] = []
    const result = await resolveCommandShell({
      accountShell: () => "/opt/homebrew/bin/bash",
      path: "/parent/bin:/usr/local/bin",
      resolveCandidate: async (candidate) => {
        candidates.push(candidate)
        return candidate === "/opt/homebrew/bin/bash" ? candidate : undefined
      },
    })

    expect(result).toEqual({ shell: "/opt/homebrew/bin/bash", warnings: [] })
    expect(candidates).toEqual(["/opt/homebrew/bin/bash"])
  })

  it("uses PATH zsh before bash and then fixed macOS fallbacks", async () => {
    const candidates: string[] = []
    const result = await resolveCommandShell({
      accountShell: () => "/opt/homebrew/bin/fish",
      path: "/custom/bin:/usr/local/bin",
      resolveCandidate: async (candidate) => {
        candidates.push(candidate)
        return candidate === "/usr/local/bin/zsh" ? candidate : undefined
      },
    })

    expect(result).toEqual({ shell: "/usr/local/bin/zsh", warnings: [] })
    expect(candidates).toEqual(["/custom/bin/zsh", "/usr/local/bin/zsh"])
  })

  it("falls back to a verified fixed shell", async () => {
    const candidates: string[] = []
    const result = await resolveCommandShell({
      accountShell: () => null,
      path: "",
      resolveCandidate: async (candidate) => {
        candidates.push(candidate)
        return candidate === "/bin/bash" ? candidate : undefined
      },
    })

    expect(result).toEqual({ shell: "/bin/bash", warnings: [] })
    expect(candidates).toEqual(["/bin/zsh", "/bin/bash"])
  })

  it("inherits user credentials by default and scrubs internal process control", () => {
    expect(
      applyShellEnvironmentPolicy({
        PATH: "/bin",
        HOME: "/Users/test",
        LANG: "en_US.UTF-8",
        SSH_AUTH_SOCK: "/tmp/agent",
        USER: "test",
        VISIBLE_TEST_VAR: "visible",
        TOKEN: "secret",
        GITHUB_TOKEN: "secret",
        AWS_ACCESS_KEY_ID: "secret",
        SERVICE_DATABASE_URL: "secret",
        ACCOUNT_CREDENTIAL: "secret",
        BASH_ENV: "/tmp/bash-env",
        ENV: "/tmp/sh-env",
        ZDOTDIR: "/tmp/zsh",
        YAKITORI_STORE_DIR: "secret",
        ELECTRON_RUN_AS_NODE: "1",
      }),
    ).toEqual({
      PATH: "/bin",
      HOME: "/Users/test",
      LANG: "en_US.UTF-8",
      SSH_AUTH_SOCK: "/tmp/agent",
      USER: "test",
      VISIBLE_TEST_VAR: "visible",
      TOKEN: "secret",
      GITHUB_TOKEN: "secret",
      AWS_ACCESS_KEY_ID: "secret",
      SERVICE_DATABASE_URL: "secret",
      ACCOUNT_CREDENTIAL: "secret",
      BASH_ENV: "/tmp/bash-env",
      ENV: "/tmp/sh-env",
      ZDOTDIR: "/tmp/zsh",
      YAKITORI_STORE_DIR: "secret",
    })
  })

  it("applies Codex-style inherit, exclude, set, and include-only policy", () => {
    expect(
      applyShellEnvironmentPolicy(
        {
          PATH: "/bin",
          HOME: "/Users/test",
          API_KEY: "secret",
          ACCESS_TOKEN: "secret",
          ACME_VISIBLE: "yes",
          DROP_ME: "no",
        },
        {
          inherit: "all",
          ignoreDefaultExcludes: false,
          exclude: ["DROP_*"],
          set: { ADDED: "1" },
          includeOnly: ["PATH", "HOME", "ACME_*", "ADDED"],
        },
      ),
    ).toEqual({
      PATH: "/bin",
      HOME: "/Users/test",
      ACME_VISIBLE: "yes",
      ADDED: "1",
    })
    expect(
      applyShellEnvironmentPolicy(
        { PATH: "/bin", HOME: "/Users/test", CUSTOM: "value" },
        {
          inherit: "core",
          ignoreDefaultExcludes: true,
          exclude: [],
          set: {},
          includeOnly: [],
        },
      ),
    ).toEqual({ PATH: "/bin", HOME: "/Users/test" })
  })

  it("uses the probed PATH for a sparse app and keeps a rich app PATH", () => {
    const shell = {
      PATH: "/opt/homebrew/bin:/usr/bin:/bin",
      MANPATH: "/opt/man",
    }
    expect(
      mergeShellEnvironment({ PATH: "/usr/bin:/bin:/usr/sbin:/sbin" }, shell),
    ).toMatchObject(shell)
    expect(
      mergeShellEnvironment({ PATH: "/custom/bin:/usr/bin" }, shell),
    ).toMatchObject({ PATH: "/custom/bin:/usr/bin" })
    expect(isSparsePath("/usr/bin:/bin:/usr/sbin:/sbin")).toBe(true)
    expect(isSparsePath("/opt/homebrew/bin:/usr/bin")).toBe(false)
  })

  it("allows discovery beyond a rich app PATH without bypassing shell policy", async () => {
    const options = {
      appEnv: { PATH: "/app/bin" },
      resolveShell: async () => ({ shell: "/bin/sh", warnings: [] }),
      runCapture: async () => ({
        exitCode: 0,
        stdout: Buffer.from("PATH=/login/bin\0"),
      }),
      log: () => {},
    }
    const shell = createUserShellEnv(options)
    expect(await shell.discoveryPath?.(false)).toEqual({
      path: "/app/bin:/login/bin",
      shellUnavailable: false,
    })
    expect((await shell.commandEnvironment("/")).env.PATH).toBe("/app/bin")
    const restricted = createUserShellEnv({
      ...options,
      shellEnvironmentPolicy: { exclude: ["PATH"] },
    })
    expect((await restricted.discoveryPath?.(true))?.path).toBe("")
  })

  it("parses NUL bindings and drops multiline printenv values", () => {
    expect(
      parseNullEnvironment(Buffer.from("PATH=/bin\0VALUE=a=b\0EMPTY=\0")),
    ).toEqual({ PATH: "/bin", VALUE: "a=b", EMPTY: "" })
    expect(
      parsePrintenvEnvironment(
        Buffer.from("PATH=/bin\nMULTILINE=first\ncontinued\nHOME=/home/test\n"),
      ),
    ).toEqual({ PATH: "/bin", HOME: "/home/test" })
  })

  it("exposes the resolved shell basename for environment context", async () => {
    const environment = createUserShellEnv({
      appEnv: { PATH: "/usr/bin:/bin" },
      resolveShell: async () => ({ shell: "/bin/zsh", warnings: [] }),
    })

    await expect(environment.shellName()).resolves.toBe("zsh")
    await expect(environment.shellName()).resolves.toBe("zsh")
  })

  it("keeps startup hooks out of command environments", async () => {
    const environment = createUserShellEnv({
      appEnv: {
        PATH: "/usr/bin:/bin",
        BASH_ENV: "/tmp/bash-env",
        ENV: "/tmp/sh-env",
      },
      resolveShell: async () => ({ shell: "/bin/bash", warnings: [] }),
    })

    const command = await environment.commandEnvironment("/workspace")
    expect(command.env.BASH_ENV).toBeUndefined()
    expect(command.env.ENV).toBeUndefined()
  })

  it("falls back to printenv and freezes the ready map", async () => {
    const calls: string[] = []
    const logs: string[] = []
    const environment = createUserShellEnv({
      appEnv: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", PORT: "4141" },
      resolveShell: async () => ({ shell: "/bin/zsh", warnings: [] }),
      runCapture: async (_shell, command) => {
        calls.push(command)
        return command === "env -0"
          ? { exitCode: 1, stdout: Buffer.from("unsupported") }
          : {
              exitCode: 0,
              stdout: Buffer.from(
                "PATH=/opt/homebrew/bin:/usr/bin\nHOME=/Users/test\n",
              ),
            }
      },
      log: (message) => logs.push(message),
    })

    await expect(environment.probe()).resolves.toBe("ready")
    await expect(environment.probe()).resolves.toBe("ready")
    const command = await environment.commandEnvironment("/workspace")
    expect(calls).toEqual(["env -0", "printenv"])
    expect(logs).toEqual([
      "exec_command shell-env probe: pending",
      "exec_command shell-env probe: fallback_printenv (exit code 1)",
      "exec_command shell-env probe: ready",
    ])
    expect(command).toMatchObject({
      shell: "/bin/zsh",
      env: {
        PATH: "/opt/homebrew/bin:/usr/bin",
        HOME: "/Users/test",
        PORT: "4141",
        PWD: "/workspace",
      },
    })
  })

  it.skipIf(process.platform === "win32" || !existsSync("/bin/zsh"))(
    "recovers a custom ZDOTDIR PATH after startup banner output",
    async () => {
      const workspace = await realpath(
        await mkdtemp(join(tmpdir(), "yakitori-shell-env-")),
      )
      workspaces.push(workspace)
      const zdotdir = join(workspace, "zsh")
      await mkdir(zdotdir)
      await writeFile(
        join(zdotdir, ".zprofile"),
        'echo startup-banner\nexport PATH="/custom/from-zdot:$PATH"\n',
      )
      const environment = createUserShellEnv({
        appEnv: {
          HOME: workspace,
          PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
          ZDOTDIR: zdotdir,
        },
        resolveShell: async () => ({ shell: "/bin/zsh", warnings: [] }),
        log: () => {},
      })

      await expect(environment.probe()).resolves.toBe("ready")
      const command = await environment.commandEnvironment(workspace)
      expect(command.env.PATH).toMatch(/^\/custom\/from-zdot:/)
      expect(command.env.ZDOTDIR).toBe(zdotdir)
    },
  )

  it.skipIf(process.platform === "win32" || !existsSync("/bin/zsh"))(
    "applies the environment policy before and after login-shell startup",
    async () => {
      const workspace = await realpath(
        await mkdtemp(join(tmpdir(), "yakitori-shell-policy-")),
      )
      workspaces.push(workspace)
      await writeFile(
        join(workspace, ".zprofile"),
        `export LEAK="\${API_KEY:-missing}"\nexport FROM_SET="\${POLICY_FLAG:-missing}"\n`,
      )
      const environment = createUserShellEnv({
        appEnv: {
          HOME: workspace,
          PATH: "/usr/bin:/bin",
          ZDOTDIR: workspace,
          API_KEY: "must-not-reach-startup",
        },
        shellEnvironmentPolicy: {
          ignoreDefaultExcludes: false,
          set: { POLICY_FLAG: "visible-to-startup" },
        },
        resolveShell: async () => ({ shell: "/bin/zsh", warnings: [] }),
        log: () => {},
      })

      await expect(environment.probe()).resolves.toBe("ready")
      const command = await environment.commandEnvironment(workspace)
      expect(command.env.API_KEY).toBeUndefined()
      expect(command.env.LEAK).toBe("missing")
      expect(command.env.FROM_SET).toBe("visible-to-startup")
      expect(command.env.POLICY_FLAG).toBe("visible-to-startup")
    },
  )
})

describe("shell snapshot", () => {
  it("filters rc exports after capture and keeps definitions out of the environment", async () => {
    const environment = createUserShellEnv({
      resolveShell: async () => ({ shell: "/bin/bash", warnings: [] }),
      shellEnvironmentPolicy: {
        exclude: ["PRIVATE_*"],
        set: { CHOSEN: "policy" },
      },
      runCapture: async () => ({
        exitCode: 0,
        stdout: Buffer.from(
          "noise\0hello() { echo hi; }\n\0PRIVATE_TOKEN=secret\0CHOSEN=profile\0npm_config_registry=https://registry.example\0PWD=/old\0OLDPWD=/older\0BASH_ENV=/tmp/bash-env\0ENV=/tmp/sh-env\0NODE_REPL_AUTH_TOKEN=internal\0",
        ),
      }),
      log: () => {},
    })
    const snapshot = await environment.shellSnapshot("/workspace")
    expect(snapshot).toEqual({
      state: "hello() { echo hi; }\n",
      environment: {
        CHOSEN: "policy",
        npm_config_registry: "https://registry.example",
      },
    })
  })

  it("shares captures within a directory but refreshes for a different directory", async () => {
    let calls = 0
    const environment = createUserShellEnv({
      resolveShell: async () => ({ shell: "/bin/bash", warnings: [] }),
      runCapture: async (_shell, _command, _login, cwd) => {
        calls += 1
        return { exitCode: 0, stdout: Buffer.from(`\0\0CAPTURE_CWD=${cwd}\0`) }
      },
      log: () => {},
    })
    const [first, second] = await Promise.all([
      environment.shellSnapshot("/one"),
      environment.shellSnapshot("/one"),
    ])
    expect(first?.environment.CAPTURE_CWD).toBe("/one")
    expect(second?.environment.CAPTURE_CWD).toBe("/one")
    expect(calls).toBe(1)
    expect(
      (await environment.shellSnapshot("/two"))?.environment.CAPTURE_CWD,
    ).toBe("/two")
    expect(calls).toBe(2)
  })

  it("backs off failed captures and stops after three attempts", async () => {
    let time = 0
    let calls = 0
    const environment = createUserShellEnv({
      now: () => time,
      resolveShell: async () => ({ shell: "/bin/bash", warnings: [] }),
      runCapture: async () => {
        calls += 1
        return { exitCode: 1, stdout: Buffer.alloc(0) }
      },
      log: () => {},
    })
    await expect(environment.shellSnapshot("/one")).resolves.toBeUndefined()
    await expect(environment.shellSnapshot("/one")).resolves.toBeUndefined()
    expect(calls).toBe(1)
    for (let attempt = 0; attempt < 4; attempt += 1) {
      time += 1_000
      await expect(environment.shellSnapshot("/one")).resolves.toBeUndefined()
    }
    expect(calls).toBe(3)
  })
})
