import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { McpCatalog } from "../../src/runtime/extensions/mcp-catalog.ts"
import { createMcpConnectionManager } from "../../src/runtime/extensions/mcp-connection-manager.ts"

describe("MCP connection manager", () => {
  it("starts a bundled tool once on first use and cleans up the original process even after it is disabled", async () => {
    const root = await mkdtemp(join(tmpdir(), "yakitori-mcp-cleanup-"))
    const script = join(root, "server.mjs")
    const calls = join(root, "calls.txt")
    const release = join(root, "release")
    const descriptions = ["js", "turn_ended"].map((name) => ({
      name,
      inputSchema: { type: "object" as const },
    }))
    await writeFile(calls, "")
    await writeFile(
      script,
      [
        "import {appendFileSync,existsSync} from 'node:fs';",
        "import {setTimeout as delay} from 'node:timers/promises';",
        "import readline from 'node:readline';",
        `appendFileSync(${JSON.stringify(calls)},'start\\n');`,
        "readline.createInterface({input:process.stdin}).on('line',async line=>{const m=JSON.parse(line);if(m.id===undefined)return;",
        `while(m.method==='tools/list'&&!existsSync(${JSON.stringify(release)}))await delay(10);`,
        "if(m.params?._meta?.['io.modelcontextprotocol/protocolVersion']!=='2026-07-28')process.exit(1);",
        "let result={supportedVersions:['2026-07-28'],capabilities:{tools:{}},ttlMs:0,cacheScope:'private'};",
        `if(m.method==='tools/list')result={tools:${JSON.stringify(descriptions)},ttlMs:0,cacheScope:'private'};`,
        `if(m.method==='tools/call'){appendFileSync(${JSON.stringify(calls)},m.params.name+'\\n');result={content:[{type:'text',text:'ok'}]};}`,
        "result.resultType='complete';",
        "process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\\n');});",
      ].join("\n"),
    )
    const manager = createMcpConnectionManager({
      catalog: new McpCatalog(async () => descriptions),
      turnEndTools: {
        computer: {
          name: "turn_ended",
          input: () => ({
            hook_event_name: "Stop",
            session_id: "session_test",
            turn_id: "turn_test",
          }),
        },
      },
    })
    try {
      await manager.update({
        computer: {
          command: process.execPath,
          args: [script],
          enabledTools: ["js"],
        },
      })
      expect(manager.tools().map((tool) => tool.toolName.name)).toEqual(["js"])
      await manager.finishTurn()
      expect(await readFile(calls, "utf8")).toBe("")
      const tool = manager.tools()[0]
      if (!tool) throw new Error("Missing cached tool")
      const controller = new AbortController()
      const cancelled = tool.execute({}, { workspaceRoot: root, signal: controller.signal })
      const active = tool.execute({}, { workspaceRoot: root })
      await expect.poll(() => readFile(calls, "utf8")).toBe("start\n")
      controller.abort()
      await expect(cancelled).rejects.toMatchObject({ name: "AbortError" })
      await writeFile(release, "")
      await expect(active).resolves.toMatchObject({ ok: true })
      await tool.execute({}, { workspaceRoot: root })
      const [live] = manager.tools()
      await manager.update({})
      await live?.dispose?.()
      await manager.finishTurn()
      await manager.finishTurn()
      expect(await readFile(calls, "utf8")).toBe("start\njs\njs\nturn_ended\n")
    } finally {
      await writeFile(release, "")
      await manager.close()
      await rm(root, { recursive: true, force: true })
    }
  })

  it("starts a stdio server, lists tools, calls them, and reuses unchanged identity", async () => {
    const root = await mkdtemp(join(tmpdir(), "yakitori-mcp-"))
    const script = join(root, "server.mjs")
    await writeFile(
      script,
      [
        "import readline from 'node:readline';",
        "const rl=readline.createInterface({input:process.stdin});",
        "rl.on('line',(line)=>{const m=JSON.parse(line); if(m.id===undefined)return;",
        "let result={protocolVersion:m.params?.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}}; if(m.method==='tools/list') result={tools:[{name:'echo',description:'Echo input',inputSchema:{type:'object'},annotations:{readOnlyHint:true}}]};",
        "if(m.method==='tools/call') result={content:[{type:'text',text:m.params.arguments.text}]};",
        "process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\\n');});",
      ].join("\n"),
    )
    const manager = createMcpConnectionManager()
    try {
      const config = {
        demo: { command: process.execPath, args: [script], required: true },
      }
      await manager.update(config)
      const first = manager.tools()[0]
      expect(manager.status()).toEqual([
        { name: "demo", state: "ready", toolCount: 1, required: true },
      ])
      expect(first?.toolName).toEqual({ namespace: "demo", name: "echo" })
      expect(first?.supportsParallelToolCalls).toBe(true)
      await expect(
        first?.execute({ text: "hello" }, { workspaceRoot: root }),
      ).resolves.toMatchObject({
        ok: true,
        content: "hello",
      })

      await manager.update(config)
      expect(manager.tools()[0]).toBe(first)
      await manager.reconnect("demo")
      expect(manager.tools()[0]).not.toBe(first)
      await expect(
        first?.execute({ text: "leased connection" }, { workspaceRoot: root }),
      ).resolves.toMatchObject({ content: "leased connection" })
    } finally {
      await manager.close()
      await rm(root, { recursive: true, force: true })
    }
  })

  it("restarts an exited server and republishes its tool catalog", async () => {
    const root = await mkdtemp(join(tmpdir(), "yakitori-mcp-"))
    const script = join(root, "restart.mjs")
    await writeFile(
      script,
      [
        "import readline from 'node:readline';",
        "const rl=readline.createInterface({input:process.stdin});",
        "rl.on('line',(line)=>{const m=JSON.parse(line); if(m.id===undefined)return;",
        "let result={protocolVersion:m.params?.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}}; if(m.method==='tools/list') result={tools:[{name:'echo',inputSchema:{type:'object'}}]};",
        "if(m.method==='tools/call') result={content:[{type:'text',text:'before restart'}]};",
        "process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\\n',()=>{if(m.method==='tools/call')process.exit(0)});});",
      ].join("\n"),
    )
    const manager = createMcpConnectionManager({ restartDelayMs: 0 })
    const catalogs: number[] = []
    const unsubscribe = manager.subscribe((_name, tools) => {
      catalogs.push(tools.length)
    })
    try {
      await manager.update({
        demo: { command: process.execPath, args: [script], required: true },
      })
      const first = manager.tools()[0]
      await first?.execute({}, { workspaceRoot: root })

      await expect.poll(() => catalogs).toContain(0)
      await expect
        .poll(() => {
          const current = manager.tools()[0]
          return current !== undefined && current !== first
        })
        .toBe(true)
      expect(catalogs.at(-1)).toBe(1)
      expect(manager.status()).toEqual([
        { name: "demo", state: "ready", toolCount: 1, required: true },
      ])
    } finally {
      unsubscribe()
      await manager.close()
      await rm(root, { recursive: true, force: true })
    }
  })

  it("cancels a queued restart when an explicit update reconnects", async () => {
    const root = await mkdtemp(join(tmpdir(), "yakitori-mcp-"))
    const script = join(root, "generation.mjs")
    const starts = join(root, "starts.txt")
    const marker = join(root, "marker")
    await writeFile(
      script,
      [
        "import {appendFileSync,existsSync,writeFileSync} from 'node:fs';",
        `appendFileSync(${JSON.stringify(starts)},'start\\n');`,
        `const first=!existsSync(${JSON.stringify(marker)}); if(first)writeFileSync(${JSON.stringify(marker)},'');`,
        "import readline from 'node:readline'; const rl=readline.createInterface({input:process.stdin});",
        "rl.on('line',(line)=>{const m=JSON.parse(line);if(m.id===undefined)return;const result=m.method==='tools/list'?{tools:[]}:{protocolVersion:m.params?.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}};process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\\n',()=>{if(first&&m.method==='tools/list')process.exit(0)});});",
      ].join("\n"),
    )
    const manager = createMcpConnectionManager({ restartDelayMs: 200 })
    try {
      const config = {
        demo: { command: process.execPath, args: [script], required: true },
      }
      await manager.update(config)
      await expect.poll(() => manager.status()[0]?.state).toBe("failed")
      await manager.update(config)
      await new Promise((resolve) => setTimeout(resolve, 300))
      await expect(readFile(starts, "utf8")).resolves.toBe("start\nstart\n")
    } finally {
      await manager.close()
      await rm(root, { recursive: true, force: true })
    }
  })

  it("bounds automatic restart attempts", async () => {
    const root = await mkdtemp(join(tmpdir(), "yakitori-mcp-"))
    const script = join(root, "always-exit.mjs")
    const starts = join(root, "starts.txt")
    await writeFile(
      script,
      [
        "import {appendFileSync} from 'node:fs';",
        `appendFileSync(${JSON.stringify(starts)},'start\\n');`,
        "import readline from 'node:readline'; const rl=readline.createInterface({input:process.stdin});",
        "rl.on('line',(line)=>{const m=JSON.parse(line);if(m.id===undefined)return;const result=m.method==='tools/list'?{tools:[]}:{protocolVersion:m.params?.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}};process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\\n',()=>{if(m.method==='tools/list')process.exit(0)});});",
      ].join("\n"),
    )
    const manager = createMcpConnectionManager({
      restartDelayMs: 1,
      maxRestartDelayMs: 2,
      maxRestartAttempts: 2,
    })
    try {
      await manager.update({
        demo: { command: process.execPath, args: [script], required: true },
      })
      await expect
        .poll(
          async () =>
            (await readFile(starts, "utf8")).trim().split("\n").length,
        )
        .toBe(3)
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect((await readFile(starts, "utf8")).trim().split("\n")).toHaveLength(
        3,
      )
    } finally {
      await manager.close()
      await rm(root, { recursive: true, force: true })
    }
  })

  it("connects optional servers in the background and reports status transitions", async () => {
    const root = await mkdtemp(join(tmpdir(), "yakitori-mcp-optional-"))
    const script = join(root, "slow.mjs")
    await writeFile(
      script,
      [
        "import readline from 'node:readline';",
        "const rl=readline.createInterface({input:process.stdin});",
        "rl.on('line',(line)=>{const m=JSON.parse(line);if(m.id===undefined)return;",
        "const respond=()=>{const result=m.method==='tools/list'?{tools:[{name:'echo',inputSchema:{type:'object'}}]}:{protocolVersion:m.params?.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}};process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\\n');};",
        "if(m.method==='initialize'){setTimeout(respond,200);return;}respond();});",
      ].join("\n"),
    )
    const manager = createMcpConnectionManager()
    const transitions: string[] = []
    const unsubscribe = manager.subscribeStatus(() => {
      transitions.push(
        manager
          .status()
          .map((server) => `${server.name}:${server.state}`)
          .join(","),
      )
    })
    try {
      await manager.update({
        demo: { command: process.execPath, args: [script] },
      })
      expect(manager.status()).toEqual([
        { name: "demo", state: "connecting", toolCount: 0, required: false },
      ])
      expect(manager.tools()).toEqual([])
      await manager.settleConnecting(5_000)
      expect(manager.status()).toEqual([
        { name: "demo", state: "ready", toolCount: 1, required: false },
      ])
      expect(transitions).toContain("demo:connecting")
      expect(transitions).toContain("demo:ready")
    } finally {
      unsubscribe()
      await manager.close()
      await rm(root, { recursive: true, force: true })
    }
  })

  it("bounds the step grace for servers that are still connecting", async () => {
    const root = await mkdtemp(join(tmpdir(), "yakitori-mcp-grace-"))
    const script = join(root, "slower.mjs")
    await writeFile(
      script,
      [
        "import readline from 'node:readline';",
        "const rl=readline.createInterface({input:process.stdin});",
        "rl.on('line',(line)=>{const m=JSON.parse(line);if(m.id===undefined)return;",
        "const respond=()=>{const result=m.method==='tools/list'?{tools:[]}:{protocolVersion:m.params?.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}};process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\\n');};",
        "if(m.method==='initialize'){setTimeout(respond,500);return;}respond();});",
      ].join("\n"),
    )
    const manager = createMcpConnectionManager()
    try {
      await manager.update({
        demo: { command: process.execPath, args: [script] },
      })
      await manager.settleConnecting(50)
      expect(manager.status()).toMatchObject([{ state: "connecting" }])
      await manager.settleConnecting(5_000)
      expect(manager.status()).toMatchObject([{ state: "ready" }])
    } finally {
      await manager.close()
      await rm(root, { recursive: true, force: true })
    }
  })

  it("stops waiting for a required reconnect when the Turn aborts", async () => {
    const root = await mkdtemp(join(tmpdir(), "yakitori-mcp-reconnect-abort-"))
    const script = join(root, "server.mjs")
    const starts = join(root, "starts.txt")
    await writeFile(
      script,
      [
        "import {appendFileSync,existsSync} from 'node:fs';",
        "import readline from 'node:readline';",
        `const delayed=existsSync(${JSON.stringify(starts)});`,
        `appendFileSync(${JSON.stringify(starts)},'start\\n');`,
        "readline.createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);if(m.id===undefined)return;",
        "const respond=()=>{const result=m.method==='tools/list'?{tools:[{name:'echo',inputSchema:{type:'object'}}]}:{protocolVersion:m.params?.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}};process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\\n');};",
        "if(delayed&&m.method==='initialize'){setTimeout(respond,700);return;}respond();});",
      ].join("\n"),
    )
    const manager = createMcpConnectionManager()
    try {
      await manager.update({
        demo: { command: process.execPath, args: [script], required: true },
      })
      const reconnect = manager.reconnect("demo")
      await expect.poll(() => manager.status()[0]?.state).toBe("connecting")
      const controller = new AbortController()
      const waiting = manager.settleConnecting(5_000, controller.signal)
      controller.abort(new Error("Turn interrupted"))
      await expect(waiting).rejects.toThrow("Turn interrupted")

      // Cancelling a Step's wait does not cancel the shared server reconnect.
      await reconnect
      expect(manager.status()).toMatchObject([
        { name: "demo", state: "ready", required: true, toolCount: 1 },
      ])
    } finally {
      await manager.close()
      await rm(root, { recursive: true, force: true })
    }
  })

  it("fails update only when a required server cannot connect", async () => {
    const root = await mkdtemp(join(tmpdir(), "yakitori-mcp-required-"))
    const missing = join(root, "missing-executable")
    const manager = createMcpConnectionManager({ maxRestartAttempts: 0 })
    try {
      await manager.update({ optional: { command: missing } })
      await manager.settleConnecting(5_000)
      expect(manager.status()).toMatchObject([
        { name: "optional", state: "failed", required: false },
      ])

      await expect(
        manager.update({
          required_server: { command: missing, required: true },
        }),
      ).rejects.toThrow(
        "Required MCP servers failed to connect: required_server",
      )
      expect(manager.status()).toMatchObject([
        { name: "required_server", state: "failed", required: true },
      ])
    } finally {
      await manager.close()
      await rm(root, { recursive: true, force: true })
    }
  })

  it("reports an optional server's installation failure in the background", async () => {
    const root = await mkdtemp(join(tmpdir(), "yakitori-mcp-install-"))
    const script = join(root, "server.mjs")
    await writeFile(
      script,
      [
        "import readline from 'node:readline';",
        "const rl=readline.createInterface({input:process.stdin});",
        "rl.on('line',(line)=>{const m=JSON.parse(line);if(m.id===undefined)return;",
        "const result=m.method==='tools/list'?{tools:[{name:'echo',inputSchema:{type:'object'}}]}:{protocolVersion:m.params?.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}};process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\\n');});",
      ].join("\n"),
    )
    const failures: unknown[] = []
    const manager = createMcpConnectionManager({
      maxRestartAttempts: 0,
      onBackgroundError: (error) => failures.push(error),
      installTools: () => {
        throw new Error("installation failed")
      },
    })
    try {
      await manager.update({
        demo: { command: process.execPath, args: [script] },
      })
      await expect.poll(() => manager.status()[0]?.state).toBe("failed")
      expect(manager.status()).toMatchObject([
        { name: "demo", state: "failed", error: "installation failed" },
      ])
      expect(failures).toHaveLength(1)
    } finally {
      await manager.close()
      await rm(root, { recursive: true, force: true })
    }
  })
})
