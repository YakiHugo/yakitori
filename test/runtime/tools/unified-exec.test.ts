import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { constants, existsSync, watch } from "node:fs"
import {
  mkdir,
  mkdtemp,
  open,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import {
  createUnifiedExecProcessManager,
  createUnifiedExecTools,
  type UnifiedExecOutput,
} from "../../../src/runtime/tools/unified-exec.ts"
import { createUserShellEnv } from "../../../src/runtime/user-shell-env.ts"

const context = { workspaceRoot: process.cwd() }

describe("unified exec tools", () => {
  it("cannot run a queued command in a newly available or redirected directory", async () => {
    const workspaceRoot = await mkdtemp(
      join(tmpdir(), "yakitori-exec-preflight-"),
    )
    const [exec] = createUnifiedExecTools()
    if (!exec || typeof exec.approvalRequirement !== "function")
      throw new Error("Missing preflight")
    const input = { cmd: "touch ran", workdir: "current" }
    const first = { workspaceRoot, invocationKey: {} }
    const second = { workspaceRoot, invocationKey: {} }
    const link = join(workspaceRoot, "current")
    try {
      await expect(
        exec.approvalRequirement(input, first),
      ).resolves.toMatchObject({ kind: "none" })
      await mkdir(join(workspaceRoot, "old"))
      await symlink(join(workspaceRoot, "old"), link, "junction")
      await expect(
        exec.approvalRequirement(input, second),
      ).resolves.toMatchObject({
        kind: "approval",
        workingDirectory: await realpath(link),
      })
      await rm(link)
      await symlink(workspaceRoot, link, "junction")
      await expect(exec.execute(input, first)).resolves.toMatchObject({
        ok: false,
        code: "invalid_cwd",
      })
      await expect(exec.execute(input, second)).resolves.toMatchObject({
        ok: false,
        code: "cwd_changed",
      })
      expect(existsSync(join(workspaceRoot, "ran"))).toBe(false)
      expect(existsSync(join(workspaceRoot, "old", "ran"))).toBe(false)
    } finally {
      await exec.dispose?.()
      await rm(workspaceRoot, { recursive: true, force: true })
    }
  })

  it("exposes the Codex exec_command and write_stdin contracts", () => {
    const [execCommand, writeStdin] = createUnifiedExecTools()

    expect(execCommand).toMatchObject({
      toolName: { name: "exec_command" },
      supportsParallelToolCalls: true,
      inputSchema: {
        required: ["cmd"],
        properties: {
          yield_time_ms: { type: "integer", minimum: 250, maximum: 30_000 },
        },
      },
    })
    expect(writeStdin).toMatchObject({
      toolName: { name: "write_stdin" },
      supportsParallelToolCalls: true,
      inputSchema: {
        required: ["session_id"],
        properties: {
          yield_time_ms: { type: "integer", minimum: 250, maximum: 300_000 },
        },
      },
    })
  })

  it("returns an exit code directly for a short plain-pipe command", async () => {
    const [execCommand] = createUnifiedExecTools()
    if (execCommand === undefined) throw new Error("missing exec_command")

    const result = await execCommand.execute(
      { cmd: "printf short", yield_time_ms: 250 },
      context,
    )

    expect(result).toMatchObject({
      ok: true,
      output: { exit_code: 0, output: "short" },
    })
    expect((result.output as UnifiedExecOutput).session_id).toBeUndefined()
    await execCommand.dispose?.()
  })

  it("collects a silent command's final output and exit together after a short wait", async () => {
    const root = await mkdtemp(join(tmpdir(), "yakitori-exec-silent-"))
    const manager = createUnifiedExecProcessManager()
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    try {
      const initial = manager.exec({
        command:
          "while [ ! -f release ]; do sleep .01; done; printf done; exit 7",
        cwd: root,
        shell: "/bin/sh",
        env: process.env,
        tty: false,
        yieldTimeMs: 1_000,
        maxOutputTokens: 100,
      })
      await vi.advanceTimersByTimeAsync(1_000)
      await writeFile(join(root, "release"), "")
      const completed = await initial
      expect(completed).toMatchObject({ output: "done", exit_code: 7 })
      expect(completed.session_id).toBeUndefined()
    } finally {
      vi.useRealTimers()
      await manager.close()
      await rm(root, { recursive: true, force: true })
    }
  })

  it.each([
    { tty: false, yieldTimeMs: 250, deadline: 250 },
    { tty: true, yieldTimeMs: 500, deadline: 500 },
    { tty: false, yieldTimeMs: 500, deadline: 5_000 },
  ])("yields a silent session at $deadline ms (tty=$tty, requested $yieldTimeMs ms)", async ({
    tty,
    yieldTimeMs,
    deadline,
  }) => {
    const manager = createUnifiedExecProcessManager()
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    try {
      const initial = manager.exec({
        command: "exec sleep 30",
        cwd: process.cwd(),
        shell: "/bin/sh",
        env: process.env,
        tty,
        yieldTimeMs,
        maxOutputTokens: 100,
      })
      let result: UnifiedExecOutput | undefined
      void initial.then((output) => {
        result = output
      })
      await vi.advanceTimersByTimeAsync(deadline - 1)
      expect(result).toBeUndefined()
      await vi.advanceTimersByTimeAsync(1)
      expect(result).toMatchObject({
        output: "",
        session_id: expect.any(Number),
      })
    } finally {
      vi.useRealTimers()
      await manager.close()
    }
  })

  it("yields a session and drains only new output through write_stdin", async () => {
    const [execCommand, writeStdin] = createUnifiedExecTools()
    if (execCommand === undefined || writeStdin === undefined) {
      throw new Error("missing unified exec tools")
    }
    const root = await mkdtemp(join(tmpdir(), "yakitori-exec-output-"))
    try {
      const initial = await execCommand.execute(
        {
          // Hold the second chunk until the first has been observed, even
          // when CI schedules the test worker later than the yield timer.
          cmd: "printf first; while test ! -e release; do sleep 0.01; done; printf second",
          yield_time_ms: 250,
        },
        { workspaceRoot: root },
      )
      const initialOutput = requireOutput(initial)
      expect(initialOutput.session_id).toEqual(expect.any(Number))
      let firstOutput = initialOutput.output
      await expect
        .poll(async () => {
          if (firstOutput !== "first") {
            const output = requireOutput(
              await writeStdin.execute(
                { session_id: initialOutput.session_id, yield_time_ms: 250 },
                { workspaceRoot: root },
              ),
            )
            firstOutput += output.output
          }
          return firstOutput
        })
        .toBe("first")
      await writeFile(join(root, "release"), "")
      const completed = await writeStdin.execute(
        { session_id: initialOutput.session_id, yield_time_ms: 5_000 },
        { workspaceRoot: root },
      )

      expect(completed).toMatchObject({
        ok: true,
        output: { exit_code: 0, output: "second" },
      })
    } finally {
      try {
        await execCommand.dispose?.()
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    }
  })

  it("preserves split UTF-8 characters across command and poll output", async () => {
    const root = await mkdtemp(join(tmpdir(), "yakitori-exec-split-utf8-"))
    const manager = createUnifiedExecProcessManager()
    const started = Promise.withResolvers<void>()
    const deltas: string[] = []
    const onOutput = (delta: string) => {
      deltas.push(delta)
      started.resolve()
    }
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    try {
      const initial = manager.exec({
        command:
          "while [ ! -f start ]; do sleep .01; done; printf 'x\\344'; while [ ! -f release ]; do sleep .01; done; printf '\\270\\255!'",
        cwd: root,
        shell: "/bin/sh",
        env: process.env,
        tty: false,
        yieldTimeMs: 500,
        maxOutputTokens: 100,
        onOutput,
      })
      await vi.advanceTimersByTimeAsync(500)
      await writeFile(join(root, "start"), "")
      await started.promise
      await vi.advanceTimersByTimeAsync(250)
      const first = await initial
      expect(first.output).toBe("x")
      if (first.session_id === undefined)
        throw new Error("Missing running session.")
      const finishing = manager.write(
        {
          sessionId: first.session_id,
          chars: "",
          yieldTimeMs: 1000,
          maxOutputTokens: 100,
        },
        undefined,
        onOutput,
      )
      await writeFile(join(root, "release"), "")
      expect(await finishing).toMatchObject({ exit_code: 0, output: "中!" })
      expect(deltas.join("")).toBe("x中!")
    } finally {
      vi.useRealTimers()
      await manager.close()
      await rm(root, { recursive: true, force: true })
    }
  })

  it("delivers EOF immediately to non-PTY commands that read stdin", async () => {
    const manager = createUnifiedExecProcessManager()
    try {
      const result = await manager.exec({
        command: "cat; printf stdin-eof",
        cwd: process.cwd(),
        shell: "/bin/sh",
        env: process.env,
        tty: false,
        yieldTimeMs: 1_000,
        maxOutputTokens: 100,
      })
      expect(result).toMatchObject({ exit_code: 0, output: "stdin-eof" })
      expect(result.session_id).toBeUndefined()
    } finally {
      await manager.close()
    }
  })

  it("blocks dangerous PTY input before delivery and keeps the session usable", async () => {
    const [execCommand, writeStdin] = createUnifiedExecTools()
    if (execCommand === undefined || writeStdin === undefined) {
      throw new Error("missing unified exec tools")
    }
    onTestFinished(() => execCommand.dispose?.())
    const initial = requireOutput(
      await execCommand.execute(
        {
          cmd: "read value; printf 'got:%s' \"$value\"",
          tty: true,
          yield_time_ms: 250,
        },
        context,
      ),
    )
    // The fixture reads a literal line and never executes it.
    const blocked = {
      session_id: initial.session_id,
      chars: "echo start\rshutdown\r",
    }
    expect(await writeStdin.execute(blocked, context)).toMatchObject({
      ok: false,
      code: "command_blocked",
      output: { blocked: { rule: "halt" } },
    })
    const interaction = await writeStdin.execute(
      {
        session_id: initial.session_id,
        chars: "hello\n",
        yield_time_ms: 250,
      },
      context,
    )
    const interactionOutput = requireOutput(interaction)
    const completed =
      interactionOutput.session_id === undefined
        ? interactionOutput
        : requireOutput(
            await writeStdin.execute(
              {
                session_id: interactionOutput.session_id,
                yield_time_ms: 5_000,
              },
              context,
            ),
          )

    expect(completed.exit_code).toBe(0)
    expect(interactionOutput.output + completed.output).toContain("got:hello")
  })

  it("keeps the terminal receipt when interrupted after dispatching input", async () => {
    const [exec, write] = createUnifiedExecTools()
    if (!exec || !write) throw new Error("missing unified exec tools")
    const controller = new AbortController()
    try {
      const { session_id } = requireOutput(
        await exec.execute(
          {
            cmd: `read value; printf 'accepted:%s\\n' "$value"; read next; printf 'next:%s\\n' "$next"`,
            tty: true,
            yield_time_ms: 250,
          },
          context,
        ),
      )
      let output = ""
      const result = await write.execute(
        { session_id, chars: "first\n", yield_time_ms: 5_000 },
        {
          ...context,
          signal: controller.signal,
          onOutput(delta) {
            output += delta
            if (output.includes("accepted:first")) controller.abort()
          },
        },
      )
      expect(controller.signal.aborted).toBe(true)
      expect(result).toMatchObject({
        ok: true,
        output: { session_id, output: expect.stringContaining("accepted:first") },
      })
      const last = requireOutput(
        await write.execute(
          { session_id, chars: "second\n", yield_time_ms: 5_000 },
          context,
        ),
      )
      expect(last.exit_code).toBe(0)
      expect(last.output).toContain("next:second")
      expect(last.output).not.toContain("accepted:first")
    } finally {
      await exec.dispose?.()
    }
  })

  it("rejects ordinary plain-pipe stdin but permits Ctrl-C", async () => {
    const [execCommand, writeStdin] = createUnifiedExecTools()
    if (execCommand === undefined || writeStdin === undefined) {
      throw new Error("missing unified exec tools")
    }
    const initial = requireOutput(
      await execCommand.execute(
        { cmd: "sleep 10", yield_time_ms: 250 },
        context,
      ),
    )

    await expect(
      writeStdin.execute(
        { session_id: initial.session_id, chars: "hello\n" },
        context,
      ),
    ).resolves.toMatchObject({ ok: false, code: "write_stdin_failed" })
    const interrupted = requireOutput(
      await writeStdin.execute(
        {
          session_id: initial.session_id,
          chars: "\u0003",
          yield_time_ms: 5_000,
        },
        context,
      ),
    )
    expect(interrupted.exit_code).not.toBe(0)
    await execCommand.dispose?.()
  })

  it("serializes concurrent interactions against one process", async () => {
    const [execCommand, writeStdin] = createUnifiedExecTools()
    if (execCommand === undefined || writeStdin === undefined) {
      throw new Error("missing unified exec tools")
    }
    const initial = requireOutput(
      await execCommand.execute(
        {
          cmd: 'while IFS= read -r value; do printf \'<%s>\' "$value"; test "$value" = stop && break; done',
          tty: true,
          yield_time_ms: 250,
        },
        context,
      ),
    )

    const first = writeStdin.execute(
      {
        session_id: initial.session_id,
        chars: "one\n",
        yield_time_ms: 250,
      },
      context,
    )
    const second = writeStdin.execute(
      {
        session_id: initial.session_id,
        chars: "stop\n",
        yield_time_ms: 250,
      },
      context,
    )

    expect(requireOutput(await first).output).toContain("<one>")
    expect(requireOutput(await second)).toMatchObject({
      exit_code: 0,
    })
    expect(requireOutput(await second).output).toContain("<stop>")
    await execCommand.dispose?.()
  })

  it("reports original size while bounding a response by max_output_tokens", async () => {
    const [execCommand] = createUnifiedExecTools()
    if (execCommand === undefined) throw new Error("missing exec_command")

    const output = requireOutput(
      await execCommand.execute(
        {
          cmd: "printf '猫猫猫猫猫猫猫猫猫猫猫猫猫猫猫猫猫猫'",
          max_output_tokens: 5,
        },
        context,
      ),
    )

    expect(output.original_token_count).toBe(14)
    expect(output.output).not.toContain("�")
    expect(output.output).toContain("bytes omitted")
    await execCommand.dispose?.()
  })

  it("allocates a real PTY when tty is true", async () => {
    const [execCommand] = createUnifiedExecTools()
    if (execCommand === undefined) throw new Error("missing exec_command")

    const result = await execCommand.execute(
      {
        cmd: "if test -t 0; then printf tty-yes; else printf tty-no; fi",
        tty: true,
        yield_time_ms: 250,
      },
      context,
    )

    expect(result).toMatchObject({ ok: true, output: { exit_code: 0 } })
    expect(requireOutput(result).output).toContain("tty-yes")
    await execCommand.dispose?.()
  })

  it("rejects a model-supplied shell parameter", async () => {
    const [execCommand] = createUnifiedExecTools()
    if (execCommand === undefined) throw new Error("missing exec_command")

    const result = await execCommand.execute(
      { cmd: "printf shell-ok", shell: "/bin/sh" },
      context,
    )

    expect(result).toMatchObject({ ok: false, code: "invalid_tool_input" })
    expect(result).toMatchObject({
      message: expect.stringContaining("does not accept: shell"),
    })
    await execCommand.dispose?.()
  })

  it.each([
    ["/bin/bash", false],
    ["/bin/bash", true],
    ["/bin/zsh", false],
    ["/bin/zsh", true],
  ] as const)("restores definitions and filtered profile exports in %s (tty=%s)", async (shell, tty) => {
    if (process.platform === "win32" || !existsSync(shell)) return
    const home = await realpath(
      await mkdtemp(join(tmpdir(), "yakitori-exec-snapshot-")),
    )
    const startup = join(home, ".bash-env")
    try {
      const rc = shell.endsWith("zsh") ? ".zshrc" : ".bashrc"
      await writeFile(
        join(home, rc),
        [
          "alias yak_smoke_alias='printf alias-ran'",
          "yak_smoke_fn() { printf fn-ran; }",
          "export PRIVATE_TOKEN=profile-secret",
          "export npm_config_registry=https://registry.example",
          "export POLICY_VALUE=profile",
          "export NODE_REPL_AUTH_TOKEN=internal-secret",
          // Exceeds the per-value carrier bound and exercises chunked restoration.
          `yak_large_fn() { printf '%s' '${"x".repeat(70_000)}'; }`,
        ].join("\n"),
      )
      await writeFile(startup, "export PRIVATE_TOKEN=startup-secret\n")
      await writeFile(
        join(home, ".zshenv"),
        "export PRIVATE_TOKEN=startup-secret\n",
      )
      const userShellEnv = createUserShellEnv({
        appEnv: {
          HOME: home,
          ZDOTDIR: home,
          BASH_ENV: startup,
          PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
        },
        shellEnvironmentPolicy: {
          exclude: ["PRIVATE_*"],
          set: { POLICY_VALUE: "policy" },
        },
        resolveShell: async () => ({ shell, warnings: [] }),
        log: () => {},
      })
      // Bash reads BASH_ENV instead of .bashrc when explicitly configured.
      await writeFile(
        startup,
        `export PRIVATE_TOKEN=startup-secret\n. '${join(home, rc)}'\n`,
      )
      const [execCommand] = createUnifiedExecTools({ userShellEnv })
      if (execCommand === undefined) throw new Error("missing exec_command")
      try {
        const result = await execCommand.execute(
          {
            cmd: `yak_smoke_alias; printf '|'; yak_smoke_fn; printf '|%s|%s|%s|%s|%s\\n' "$npm_config_registry" "$POLICY_VALUE" "\${PRIVATE_TOKEN-unset}" "\${NODE_REPL_AUTH_TOKEN-unset}" "$PWD"; yak_large_fn | wc -c; /usr/bin/env | /usr/bin/grep __YAKITORI_SHELL_SNAPSHOT_STATE_ || true`,
            tty,
            yield_time_ms: 1_000,
          },
          { workspaceRoot: home },
        )
        const output = requireOutput(result).output
        expect(output).toContain(
          `alias-ran|fn-ran|https://registry.example|policy|unset|unset|${home}`,
        )
        expect(output).toContain("70000")
        expect(output).not.toContain("__YAKITORI_SHELL_SNAPSHOT_STATE_")
      } finally {
        await execCommand.dispose?.()
      }
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32" || !existsSync("/bin/bash")).each(
    [
      {
        inherit: "none" as const,
        profileValue: "missing",
        appValue: "missing",
        path: "/configured/bin",
      },
      {
        inherit: "core" as const,
        profileValue: "missing",
        appValue: "missing",
        path: "/profile/bin",
      },
      {
        inherit: "all" as const,
        profileValue: "from-profile",
        appValue: "from-app",
        path: "/profile/bin",
      },
    ].flatMap((policy) => [false, true].map((tty) => ({ ...policy, tty }))),
  )(
    "keeps the $inherit inheritance policy for captured shells (tty=$tty)",
    async ({ inherit, profileValue, appValue, path, tty }) => {
      const workspace = await realpath(
        await mkdtemp(join(tmpdir(), "yakitori-snapshot-policy-")),
      )
      try {
        await writeFile(
          join(workspace, ".bashrc"),
          "export SNAPSHOT_PROFILE_VALUE=from-profile\nexport PATH=/profile/bin\nexport CHOSEN=from-profile\nsnapshot_function() { builtin printf '%s\\n' function-restored; }\n",
        )
        const userShellEnv = createUserShellEnv({
          appEnv: {
            HOME: workspace,
            PATH: "/usr/bin:/bin",
            APP_ONLY: "from-app",
          },
          shellEnvironmentPolicy: {
            inherit,
            set: {
              CHOSEN: "configured",
              ...(inherit === "none"
                ? { HOME: workspace, PATH: "/configured/bin" }
                : {}),
            },
          },
          resolveShell: async () => ({ shell: "/bin/bash", warnings: [] }),
          log: () => {},
        })
        const [execCommand] = createUnifiedExecTools({ userShellEnv })
        if (execCommand === undefined) throw new Error("missing exec_command")
        try {
          const output = requireOutput(
            await execCommand.execute(
              {
                // biome-ignore lint/suspicious/noTemplateCurlyInString: The child shell expands these placeholders.
                cmd: 'printf "%s\\n" "${SNAPSHOT_PROFILE_VALUE:-missing}" "${APP_ONLY:-missing}" "$CHOSEN" "$HOME" "$PATH"; snapshot_function',
                tty,
                yield_time_ms: 1_000,
              },
              { workspaceRoot: workspace },
            ),
          )
          expect(output.exit_code).toBe(0)
          expect(output.output.replaceAll("\r", "").split("\n")).toEqual([
            profileValue,
            appValue,
            "configured",
            workspace,
            path,
            "function-restored",
            "",
          ])
        } finally {
          await execCommand.dispose?.()
        }
      } finally {
        await rm(workspace, { recursive: true, force: true })
      }
    },
  )

  it("does not start a manager command for an already-aborted signal", async () => {
    const manager = createUnifiedExecProcessManager()
    const controller = new AbortController()
    controller.abort()

    await expect(
      manager.exec({
        command: "sleep 10",
        cwd: process.cwd(),
        shell: "/bin/sh",
        env: process.env,
        tty: false,
        yieldTimeMs: 250,
        maxOutputTokens: 100,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: "AbortError" })
    await manager.close()
  })

  it.each([
    false,
    true,
  ])("terminates an already-started command on abort when tty is %s", async (tty) => {
    const manager = createUnifiedExecProcessManager({ killGraceMs: 20 })
    const controller = new AbortController()
    const running = manager.exec({
      command: "sleep 10",
      cwd: process.cwd(),
      shell: "/bin/sh",
      env: process.env,
      tty,
      yieldTimeMs: 5_000,
      maxOutputTokens: 100,
      signal: controller.signal,
    })
    setTimeout(() => controller.abort(), 50)

    const completed = await running
    expect(completed.exit_code).not.toBe(0)
    await manager.close()
  })

  it.skipIf(process.platform === "win32")(
    "keeps foreground cancellation active until its log write completes",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "yakitori-exec-flush-"))
      const log = join(root, "blocked-log")
      await promisify(execFile)("mkfifo", [log])
      const manager = createUnifiedExecProcessManager()
      const controller = new AbortController()
      const started = Promise.withResolvers<void>()
      let reader: Awaited<ReturnType<typeof open>> | undefined
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
      try {
        const running = manager.exec({
          command: "printf ready; exec sleep 30",
          cwd: root,
          shell: "/bin/sh",
          env: process.env,
          tty: false,
          yieldTimeMs: 250,
          maxOutputTokens: 100,
          logFile: { path: log },
          signal: controller.signal,
          onOutput: () => started.resolve(),
        })
        await started.promise
        // The pipe has no reader yet, so the observation cannot publish its log.
        await vi.advanceTimersByTimeAsync(250)
        controller.abort()
        reader = await open(log, constants.O_RDWR | constants.O_NONBLOCK)
        const result = await running
        expect(result.session_id).toBeUndefined()
        expect(result.exit_code).toBeTypeOf("number")
        expect(result.output).toBe("ready")
      } finally {
        vi.useRealTimers()
        reader ??= await open(log, constants.O_RDWR | constants.O_NONBLOCK)
        await manager.close()
        await reader.close()
        await rm(root, { recursive: true, force: true })
      }
    },
  )

  it("joins an aborted foreground process even when its yield interval expires first", async () => {
    const root = await mkdtemp(join(tmpdir(), "yakitori-exec-settlement-"))
    const manager = createUnifiedExecProcessManager({ killGraceMs: 2_000 })
    const controller = new AbortController()
    const script = join(root, "slow-stop.mjs")
    const started = join(root, "started")
    const stopping = join(root, "stopping")
    const stopped = join(root, "stopped")
    const release = join(root, "release")
    await writeFile(
      script,
      `import { existsSync, writeFileSync } from 'node:fs'; process.on('SIGTERM', () => { writeFileSync(${JSON.stringify(stopping)}, 'yes'); setInterval(() => { if (existsSync(${JSON.stringify(release)})) { writeFileSync(${JSON.stringify(stopped)}, 'yes'); process.exit(0) } }, 10) }); writeFileSync(${JSON.stringify(started)}, 'yes'); setInterval(() => {}, 1000)`,
    )
    const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`
    const ready = Promise.withResolvers<void>()
    const terminating = Promise.withResolvers<void>()
    const watcher = watch(root, () => {
      if (existsSync(started)) ready.resolve()
      if (existsSync(stopping)) terminating.resolve()
    })
    // Control only the host's yield deadline; process startup, SIGTERM and exit
    // still cross the real OS boundary, with the child held at an explicit fence.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    try {
      const running = manager.exec({
        command: `exec ${quote(process.execPath)} ${quote(script)}`,
        cwd: root,
        shell: "/bin/sh",
        env: process.env,
        tty: false,
        yieldTimeMs: 250,
        maxOutputTokens: 100,
        signal: controller.signal,
      })
      let settled = false
      void running.then(() => {
        settled = true
      })
      await ready.promise
      controller.abort()
      await terminating.promise
      await vi.advanceTimersByTimeAsync(250)
      expect(settled).toBe(false)
      expect(existsSync(stopped)).toBe(false)
      await writeFile(release, "exit")
      expect(await running).toMatchObject({ exit_code: 0 })
      expect(existsSync(stopped)).toBe(true)
    } finally {
      vi.useRealTimers()
      watcher.close()
      await writeFile(release, "exit")
      await manager.close()
      await rm(root, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32")(
    "withdraws a pruned session and joins its live process before releasing its owner",
    async () => {
      const manager = createUnifiedExecProcessManager({ killGraceMs: 100 })
      const input = {
        cwd: process.cwd(),
        shell: "/bin/sh",
        env: process.env,
        tty: false,
        yieldTimeMs: 250,
        maxOutputTokens: 100,
      }
      let pid: number | undefined
      onTestFinished(async () => {
        await manager.close()
        if (pid !== undefined) {
          try {
            process.kill(pid, "SIGKILL")
          } catch (error) {
            if (
              !(
                error instanceof Error &&
                "code" in error &&
                error.code === "ESRCH"
              )
            )
              throw error
          }
        }
      })

      const first = await manager.exec({
        ...input,
        command: `exec '${process.execPath}' -e 'process.on("SIGTERM", () => {}); console.log(process.pid); setInterval(() => {}, 1000)'`,
      })
      pid = Number(first.output.trim())
      await expect
        .poll(async () => {
          if (pid === 0) {
            const output = await manager.write({
              sessionId: first.session_id as number,
              chars: "",
              yieldTimeMs: 250,
              maxOutputTokens: 100,
            })
            pid = Number(output.output.trim())
          }
          return pid
        })
        .toBeGreaterThan(0)
      await Promise.all(
        Array.from({ length: 63 }, () =>
          manager.exec({
            ...input,
            command: "sleep 30",
          }),
        ),
      )
      await manager.exec({ ...input, command: "true" })
      await expect(
        manager.write({
          sessionId: first.session_id as number,
          chars: "",
          yieldTimeMs: 250,
          maxOutputTokens: 100,
        }),
      ).rejects.toThrow("Unknown unified exec session_id")
      const closing = manager.close()
      expect(manager.close()).toBe(closing)
      await closing
      expect(() => process.kill(pid ?? 0, 0)).toThrow()
    },
  )

  it.each([
    false,
    true,
  ])("rejects unknown sessions and closes every live process idempotently when tty is %s", async (tty) => {
    const manager = createUnifiedExecProcessManager({
      killGraceMs: 20,
    })
    const pids: number[] = []
    const sessionIds: number[] = []
    try {
      await expect(
        manager.write({
          sessionId: 999_999,
          chars: "",
          yieldTimeMs: 250,
          maxOutputTokens: 100,
        }),
      ).rejects.toThrow("Unknown unified exec session_id")
      for (let index = 0; index < 2; index++) {
        const running = await manager.exec({
          command: "echo $$; exec sleep 10",
          cwd: process.cwd(),
          shell: "/bin/sh",
          env: process.env,
          tty,
          yieldTimeMs: 250,
          maxOutputTokens: 100,
        })
        if (running.session_id === undefined)
          throw new Error("Command did not stay alive")
        const pid = Number(running.output.trim())
        expect(Number.isSafeInteger(pid) && pid > 0).toBe(true)
        pids.push(pid)
        sessionIds.push(running.session_id)
        expect(() => process.kill(pid, 0)).not.toThrow()
      }
      await manager.close()
      await manager.close()
      for (const pid of pids) {
        expect(() => process.kill(pid, 0)).toThrowError(
          expect.objectContaining({ code: "ESRCH" }),
        )
      }
      for (const sessionId of sessionIds) {
        await expect(
          manager.write({
            sessionId,
            chars: "",
            yieldTimeMs: 250,
            maxOutputTokens: 100,
          }),
        ).rejects.toThrow("manager is closed")
      }
    } finally {
      await manager.close()
      for (const pid of pids) {
        try {
          process.kill(pid, "SIGKILL")
        } catch (error) {
          expect(error).toMatchObject({ code: "ESRCH" })
        }
      }
    }
  })

  it("blocks desktop input before approval and launch in pipes and PTYs", async () => {
    const [command] = createUnifiedExecTools()
    if (typeof command?.approvalRequirement !== "function")
      throw new Error("Missing exec approval policy.")
    const root = await mkdtemp(join(tmpdir(), "yakitori-exec-desktop-"))
    try {
      // A harmless stand-in also lets us exercise the read-only invocation.
      await writeFile(
        join(root, "cliclick"),
        "#!/bin/sh\nprintf invoked > marker\nprintf '10,10'\n",
        { mode: 0o755 },
      )
      for (const tty of [false, true]) {
        const input = { cmd: "./cliclick c:10,10", tty }
        const context = { workspaceRoot: root }
        expect(await command.approvalRequirement(input, context)).toEqual({
          kind: "none",
        })
        expect(await command.execute(input, context)).toMatchObject({
          ok: false,
          code: "command_blocked",
          output: { blocked: { rule: "desktop_input" } },
          message: expect.stringContaining("computer tool"),
        })
      }
      expect(existsSync(join(root, "marker"))).toBe(false)
      expect(
        await command.execute({ cmd: "./cliclick p" }, { workspaceRoot: root }),
      ).toMatchObject({
        ok: true,
        output: { exit_code: 0, output: "10,10" },
      })
    } finally {
      await command.dispose?.()
      await rm(root, { recursive: true, force: true })
    }
  })

  it("fails closed on invalid input and the catastrophic-command fuse", async () => {
    const [execCommand, writeStdin] = createUnifiedExecTools()
    if (execCommand === undefined || writeStdin === undefined) {
      throw new Error("missing unified exec tools")
    }

    await expect(
      execCommand.execute({ cmd: "" }, context),
    ).resolves.toMatchObject({
      ok: false,
      code: "invalid_tool_input",
    })
    await expect(
      execCommand.execute({ cmd: "rm -rf /" }, context),
    ).resolves.toMatchObject({ ok: false, code: "command_blocked" })
    await expect(
      writeStdin.execute(
        { session_id: 999_999, chars: "x", yield_time_ms: 30_001 },
        context,
      ),
    ).resolves.toMatchObject({ ok: false, code: "invalid_tool_input" })
    await expect(
      writeStdin.execute({ session_id: 999_999 }, context),
    ).resolves.toMatchObject({ ok: false, code: "write_stdin_failed" })
    await execCommand.dispose?.()
  })
})

function requireOutput(result: {
  readonly ok: boolean
  readonly output?: unknown
}): UnifiedExecOutput {
  if (!result.ok || result.output === undefined) {
    throw new Error("Expected successful unified exec output.")
  }
  return result.output as UnifiedExecOutput
}
