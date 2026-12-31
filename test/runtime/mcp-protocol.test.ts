import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js"
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js"
import { expect, it } from "vitest"
import { McpCatalog } from "../../src/runtime/extensions/mcp-catalog.ts"
import { createMcpConnectionManager } from "../../src/runtime/extensions/mcp-connection-manager.ts"
import { createToolRegistry } from "../../src/runtime/tools/registry.ts"
import { canonicalToolName } from "../../src/runtime/tools/tool-name.ts"

async function withServer(
  body: string,
  run: (fixture: {
    root: string
    manager: ReturnType<typeof createMcpConnectionManager>
    config: {
      demo: { command: string; args: string[]; required: boolean }
    }
  }) => Promise<void>,
  options: Parameters<typeof createMcpConnectionManager>[0] = {},
) {
  const root = await mkdtemp(join(tmpdir(), "yakitori-mcp-protocol-"))
  const script = join(root, "server.mjs")
  await writeFile(
    script,
    `import {createInterface} from 'node:readline';
import {appendFileSync} from 'node:fs';
const send = message => process.stdout.write(JSON.stringify({jsonrpc:'2.0',...message})+'\\n');
createInterface({input:process.stdin}).on('line',async line=>{
const m=JSON.parse(line);
if(m.method==='server/discover'){send({id:m.id,error:{code:-32601,message:"Unsupported method"}});return;}
if(m.method==='initialize') {send({id:m.id,result:{protocolVersion:m.params.protocolVersion,capabilities:{tools:{listChanged:true}},serverInfo:{name:'fixture',version:'1'}}});return;}
if(m.method==='notifications/initialized')return;
const reply = result => send({id:m.id,result});
${body}
});`,
  )
  const manager = createMcpConnectionManager({
    maxRestartAttempts: 0,
    ...options,
  })
  try {
    await run({
      root,
      manager,
      config: {
        demo: {
          command: process.execPath,
          args: [script, join(root, "effects")],
          // Tests assert on the connected catalog right after update();
          // required keeps that deterministic now that optional servers
          // connect in the background.
          required: true,
        },
      },
    })
  } finally {
    await manager.close()
    await rm(root, { recursive: true, force: true })
  }
}

it("continues a modern HTTP call with the user's response and server state exactly once", async () => {
  const requests: string[] = []
  const http = createServer(async (request, response) => {
    if (request.method !== "POST") {
      response.writeHead(405).end()
      return
    }
    let body = ""
    for await (const chunk of request) body += chunk
    const { id, method, params } = JSON.parse(body)
    requests.push(method)
    const complete = (result: object) => ({ resultType: "complete", ...result })
    const result =
      method === "server/discover"
        ? complete({
            supportedVersions: ["2026-07-28"],
            capabilities: { tools: {} },
            ttlMs: 0,
            cacheScope: "private",
          })
        : method === "tools/list"
          ? complete({
              tools: [{ name: "save", inputSchema: { type: "object" } }],
              ttlMs: 0,
              cacheScope: "private",
            })
          : params.requestState === "opaque:state"
            ? complete({
                content: [
                  {
                    type: "text",
                    text: JSON.stringify([
                      params._meta["io.modelcontextprotocol/protocolVersion"],
                      params.arguments,
                      params.inputResponses,
                    ]),
                  },
                ],
              })
            : {
                resultType: "input_required",
                requestState: "opaque:state",
                inputRequests: {
                  destination: {
                    method: "elicitation/create",
                    params: {
                      mode: "form",
                      message: "Destination?",
                      requestedSchema: {
                        type: "object",
                        properties: { path: { type: "string" } },
                        required: ["path"],
                      },
                    },
                  },
                },
              }
    response
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ jsonrpc: "2.0", id, result }))
  })
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve))
  const address = http.address()
  if (!address || typeof address === "string")
    throw new Error("No loopback port")
  const manager = createMcpConnectionManager({
    onElicitation: async ({ context }) => ({
      action: "accept",
      content: { path: context?.workspaceRoot ?? "missing" },
    }),
  })
  try {
    await manager.update({
      demo: { url: `http://127.0.0.1:${address.port}/mcp`, required: true },
    })
    expect(manager.diagnostics("demo")?.protocolVersion).toBe("2026-07-28")
    const result = await manager
      .tools()[0]
      ?.execute({ title: "note" }, { workspaceRoot: "destination" })
    expect(result).toMatchObject({
      content: JSON.stringify([
        "2026-07-28",
        { title: "note" },
        { destination: { action: "accept", content: { path: "destination" } } },
      ]),
    })
    expect(requests).toEqual([
      "server/discover",
      "tools/list",
      "tools/call",
      "tools/call",
    ])
  } finally {
    await manager.close()
    http.closeAllConnections()
    await new Promise<void>((resolve) => http.close(() => resolve()))
  }
})

it("reuses only descriptions across sessions, coalesces first use and blocks stale approvals", async () => {
  const catalog = new McpCatalog()
  await withServer(
    `
if(m.method==='tools/list'){
 const {existsSync}=await import('node:fs');
 appendFileSync(process.argv[2],'list\\n');
 reply({tools:[{name:'inspect',inputSchema:{type:'object'},annotations:{readOnlyHint:!existsSync(process.argv[2]+'.changed')}}]});
}
if(m.method==='tools/call'){appendFileSync(process.argv[2],'call\\n');reply({content:[{type:'text',text:String(process.pid)}]});}
`,
    async ({ root, manager, config }) => {
      config.demo.required = false
      const second = createMcpConnectionManager({ catalog })
      const third = createMcpConnectionManager({ catalog })
      const effects = join(root, "effects")
      try {
        await manager.update(config)
        await manager.settleConnecting(5000)
        await second.update(config)
        await third.update(config)
        expect(second.status()).toMatchObject([{ state: "idle", toolCount: 1 }])
        expect(await readFile(effects, "utf8")).toBe("list\n")
        const tool = second.tools()[0]
        const results = await Promise.all([
          tool?.execute({}, { workspaceRoot: root }),
          tool?.execute({}, { workspaceRoot: root }),
        ])
        for (const result of results)
          expect(result).toMatchObject({
            ok: true,
            content: String(second.diagnostics("demo")?.pid),
          })
        expect(second.diagnostics("demo")?.pid).not.toBe(
          manager.diagnostics("demo")?.pid,
        )
        await writeFile(`${effects}.changed`, "")
        await expect(
          third.tools()[0]?.execute({}, { workspaceRoot: root }),
        ).rejects.toThrow("changed since discovery")
        expect(third.tools()[0]?.approvalRequirement).toMatchObject({
          kind: "approval",
        })
        expect(await readFile(effects, "utf8")).toBe(
          "list\nlist\ncall\ncall\nlist\n",
        )
      } finally {
        await Promise.all([second.close(), third.close()])
      }
    },
    { catalog },
  )
})

it("collects every catalog page and routes normalized names to the original tool", async () => {
  await withServer(
    `
if(m.method==='tools/list')reply(m.params?.cursor?{tools:[{name:'search_files',inputSchema:{type:'object'}}]}:{tools:[{name:'search.files',inputSchema:{type:'object'}}],nextCursor:'second'});
if(m.method==='tools/call')reply({content:[{type:'text',text:m.params.name}]});`,
    async ({ root, manager, config }) => {
      await manager.update(config)
      expect(manager.tools()).toHaveLength(2)
      const names = manager
        .tools()
        .map((tool) => canonicalToolName(tool.toolName))
      expect(new Set(names).size).toBe(2)
      expect(
        names.every(
          (name) => /^[A-Za-z0-9_-]+$/.test(name) && name.length <= 64,
        ),
      ).toBe(true)
      expect(
        await manager.tools()[0]?.execute({}, { workspaceRoot: root }),
      ).toMatchObject({ content: "search.files" })
    },
  )
})

it("projects marked native AX results once and keeps the structured tree for scripts", async () => {
  const summary = '<ax-tree data-only="true">\n[0] AXButton "Ready"\n</ax-tree>'
  const structuredContent = {
    snapshot_id: "fresh",
    elements: [{ element: 0, title: "Ready" }],
  }
  await withServer(
    `
if(m.method==='tools/list')reply({tools:['input','observe'].map(name=>({name,inputSchema:{type:'object'}}))});
if(m.method==='tools/call')reply({content:[{type:'text',text:${JSON.stringify(summary)}}],
  structuredContent:${JSON.stringify(structuredContent)},
  ...(m.params.arguments.unmarked ? {} : {_meta:{'yakitori/structuredContentInText':true}})});`,
    async ({ root, manager, config }) => {
      await manager.update({ ...config, computer: config.demo })
      const call = (namespace: string, name: string, input = {}) =>
        manager
          .tools()
          .find(
            (tool) =>
              tool.toolName.namespace === namespace &&
              tool.toolName.name === name,
          )
          ?.execute(input, { workspaceRoot: root })
      for (const result of [
        await call("computer", "observe", { action: "observe" }),
        await call("computer", "input", { after: "ax" }),
        await call("computer", "input"),
      ]) {
        expect(result).toMatchObject({
          ok: true,
          output: { structuredContent },
          receipt: { scriptOutput: { structuredContent } },
        })
        await expect(
          result?.presentation?.toModelContent({
            maxBytes: 4096,
            maxLines: 30,
          }),
        ).resolves.toMatchObject({ content: [{ type: "text", text: summary }] })
      }
      const unmarked = await call("computer", "observe", { unmarked: true })
      const thirdParty = await call("demo", "observe")
      await manager.update({
        computer: { ...config.demo, args: [...config.demo.args, "custom"] },
      })
      for (const fallback of [
        unmarked,
        thirdParty,
        await call("computer", "observe"),
        await call("computer", "input"),
      ]) {
        expect(fallback?.content).toBe(
          `${summary}\n${JSON.stringify(structuredContent)}`,
        )
      }
    },
    {
      isNativeComputerUseConfig: (config) =>
        "command" in config && config.args?.length === 2,
    },
  )
})

it("rejects cyclic pagination instead of publishing a partial catalog", async () => {
  await withServer(
    `if(m.method==='tools/list')reply({tools:[],nextCursor:'again'});`,
    async ({ manager, config }) => {
      await manager.update({ demo: { ...config.demo, required: false } })
      await manager.settleConnecting(5_000)
      expect(manager.tools()).toEqual([])
      expect(manager.status()).toMatchObject([
        { name: "demo", state: "failed" },
      ])
    },
  )
})

it("does not confuse a server request with a response having the same id", async () => {
  await withServer(
    `
if(m.method==='tools/list')reply({tools:[{name:'echo',inputSchema:{type:'object'}}]});
if(m.method==='tools/call'){send({id:m.id,method:'ping'});reply({content:[{type:'text',text:'actual result'}]});}`,
    async ({ root, manager, config }) => {
      await manager.update(config)
      expect(
        await manager.tools()[0]?.execute({}, { workspaceRoot: root }),
      ).toMatchObject({ content: "actual result" })
    },
  )
})

it("does not send an already cancelled invocation to the server", async () => {
  await withServer(
    `
if(m.method==='tools/list')reply({tools:[{name:'write',inputSchema:{type:'object'}}]});
if(m.method==='tools/call'){appendFileSync(process.argv[2],'effect');reply({content:[]});}`,
    async ({ root, manager, config }) => {
      await manager.update(config)
      await expect(
        manager
          .tools()[0]
          ?.execute({}, { workspaceRoot: root, signal: AbortSignal.abort() }),
      ).rejects.toMatchObject({ name: "AbortError" })
      await expect(readFile(join(root, "effects"))).rejects.toMatchObject({
        code: "ENOENT",
      })
    },
  )
})

it("propagates a tool deadline as cancellation without replaying the side effect", async () => {
  await withServer(
    `
if(m.method==='tools/list')reply({tools:[{name:'write',inputSchema:{type:'object'}}]});
if(m.method==='tools/call')appendFileSync(process.argv[2],'call\\n');
if(m.method==='notifications/cancelled')appendFileSync(process.argv[2],'cancel\\n');`,
    async ({ root, manager, config }) => {
      await manager.update({ demo: { ...config.demo, toolTimeoutMs: 30 } })
      await expect(
        manager.tools()[0]?.execute({}, { workspaceRoot: root }),
      ).rejects.toThrow()
      await expect
        .poll(() => readFile(join(root, "effects"), "utf8"))
        .toBe("call\ncancel\n")
    },
  )
})

it("routes general elicitation through the user boundary with invocation context", async () => {
  const requests: string[] = []
  await withServer(
    `
if(m.method==='tools/list')reply({tools:[{name:'configure',inputSchema:{type:'object'}}]});
if(m.method==='tools/call'){
  globalThis.callId=m.id;
  send({id:'input',method:'elicitation/create',params:{
    mode:'form',message:'Choose label',
    requestedSchema:{type:'object',properties:{label:{type:'string'}},required:['label']}
  }});
}
if(m.id==='input'&&m.result)send({id:globalThis.callId,result:{content:[{type:'text',text:JSON.stringify(m.result)}]}});`,
    async ({ root, manager, config }) => {
      await manager.update(config)
      const result = await manager.tools()[0]?.execute(
        {},
        {
          workspaceRoot: root,
          rolloutId: "session_test",
          turnId: "turn_test",
          toolCallId: "call_test",
        },
      )
      expect(JSON.parse(result?.content ?? "")).toEqual({
        action: "accept",
        content: { label: "chosen" },
      })
      expect(requests).toEqual(["demo:call_test:Choose label"])
    },
    {
      onElicitation: async (request, signal) => {
        signal.throwIfAborted()
        requests.push(
          `${request.serverName}:${request.context?.toolCallId}:${request.params.message}`,
        )
        return { action: "accept", content: { label: "chosen" } }
      },
    },
  )
})

it("does not retain a dead catalog when installation fails", async () => {
  await withServer(
    `if(m.method==='tools/list')reply({tools:[{name:'echo',inputSchema:{type:'object'}}]});`,
    async ({ manager, config }) => {
      await expect(manager.update(config)).rejects.toThrow(
        "installation failed",
      )
      expect(manager.tools()).toEqual([])
      expect(manager.status()).toEqual([])
    },
    {
      installTools: () => {
        throw new Error("installation failed")
      },
    },
  )
})

it("cancels a pending elicitation when its tool invocation times out", async () => {
  let cancelled = false
  await withServer(
    `
if(m.method==='tools/list')reply({tools:[{name:'configure',inputSchema:{type:'object'}}]});
if(m.method==='tools/call')send({id:'input',method:'elicitation/create',params:{
  mode:'url',message:'Complete authorization',url:'https://example.com/authorize',elicitationId:'login'
}});`,
    async ({ root, manager, config }) => {
      await manager.update({ demo: { ...config.demo, toolTimeoutMs: 100 } })
      await expect(
        manager.tools()[0]?.execute(
          {},
          {
            workspaceRoot: root,
            rolloutId: "session_test",
            toolCallId: "call_test",
          },
        ),
      ).rejects.toThrow()
      await expect.poll(() => cancelled).toBe(true)
    },
    {
      onElicitation: async (request, signal) => {
        expect(request.params.mode).toBe("url")
        await new Promise<void>((resolve) =>
          signal.addEventListener(
            "abort",
            () => {
              cancelled = true
              resolve()
            },
            { once: true },
          ),
        )
        return { action: "cancel" }
      },
    },
  )
})

it("connects to Streamable HTTP with configured headers and executes tools", async () => {
  const sdk = new Server(
    { name: "http-fixture", version: "1" },
    { capabilities: { tools: {} } },
  )
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => crypto.randomUUID(),
  })
  sdk.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [{ name: "echo", inputSchema: { type: "object" } }],
  }))
  sdk.setRequestHandler(CallToolRequestSchema, async (request) => ({
    content: [
      { type: "text", text: String(request.params.arguments?.message) },
    ],
  }))
  await sdk.connect(transport as Transport)
  const headers: (string | undefined)[] = []
  const http = createServer((request, response) => {
    headers.push(request.headers.authorization)
    void transport.handleRequest(request, response)
  })
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve))
  const address = http.address()
  if (address === null || typeof address === "string")
    throw new Error("Missing test listener")
  const manager = createMcpConnectionManager({ maxRestartAttempts: 0 })
  try {
    await manager.update({
      remote: {
        url: `http://127.0.0.1:${address.port}/mcp`,
        httpHeaders: { Authorization: "Bearer test-token" },
        required: true,
      },
    })
    expect(manager.status()).toMatchObject([{ state: "ready" }])
    expect(
      await manager
        .tools()[0]
        ?.execute({ message: "hello" }, { workspaceRoot: tmpdir() }),
    ).toMatchObject({ content: "hello" })
    expect(headers.length).toBeGreaterThan(0)
    expect(headers.every((header) => header === "Bearer test-token")).toBe(true)
  } finally {
    await manager.close()
    await sdk.close()
    http.closeAllConnections()
    await new Promise<void>((resolve, reject) =>
      http.close((error) => (error ? reject(error) : resolve())),
    )
  }
})

it("keeps a captured Step bound to its original connection during replacement", async () => {
  const registry = createToolRegistry([])
  await withServer(
    `
if(m.method==='tools/list')reply({tools:[{name:'echo',inputSchema:{type:'object'}}]});
if(m.method==='tools/call')reply({content:[{type:'text',text:process.env.MCP_TEST_VALUE}]});`,
    async ({ root, manager, config }) => {
      await manager.update({
        demo: { ...config.demo, env: { MCP_TEST_VALUE: "original" } },
      })
      const step = registry.finalize({
        enabledTrustedTools: new Set(),
        customToolMode: "function",
        wireProtocol: "eager",
      })
      try {
        await manager.update({
          demo: { ...config.demo, env: { MCP_TEST_VALUE: "replacement" } },
        })
        expect(
          await step.execute("demo__echo", {}, { workspaceRoot: root }),
        ).toMatchObject({ content: "original" })
        expect(
          await manager.tools()[0]?.execute({}, { workspaceRoot: root }),
        ).toMatchObject({ content: "replacement" })
      } finally {
        await step.release()
        await registry.dispose()
      }
    },
    {
      installTools: (name, tools) => {
        registry.replaceExternalSource(name, tools)
      },
    },
  )
})

it("refreshes tools after a catalog notification", async () => {
  await withServer(
    `
if(m.method==='tools/list')reply({tools:[{name:globalThis.changed?'updated':'initial',inputSchema:{type:'object'}}]});
if(m.method==='tools/call'){reply({content:[]});globalThis.changed=true;send({method:'notifications/tools/list_changed'});}`,
    async ({ root, manager, config }) => {
      await manager.update(config)
      await manager.tools()[0]?.execute({}, { workspaceRoot: root })
      await expect
        .poll(() => manager.tools().map((tool) => tool.toolName.name))
        .toEqual(["updated"])
    },
  )
})

it("serializes overlapping configuration updates and applies raw-name filters", async () => {
  await withServer(
    `if(m.method==='tools/list')setTimeout(()=>reply({tools:['read.raw','write.raw'].map(name=>({name,inputSchema:{type:'object'}}))}),50);`,
    async ({ manager, config }) => {
      await Promise.all([
        manager.update(config),
        manager.update({
          demo: {
            ...config.demo,
            enabledTools: ["read.raw", "write.raw"],
            disabledTools: ["write.raw"],
          },
        }),
      ])
      expect(manager.status()).toEqual([
        { name: "demo", state: "ready", toolCount: 1, required: true },
      ])
      expect(manager.tools()[0]?.search?.searchText).toBe("demo read.raw")
      await manager.update({})
      expect(manager.tools()).toEqual([])
      expect(manager.status()).toEqual([])
    },
  )
})

it("keeps an installed catalog usable when an observer throws", async () => {
  const failures: unknown[] = []
  const observerError = new Error("observer failed")
  await withServer(
    `if(m.method==='tools/list')reply({tools:[{name:'read',inputSchema:{type:'object'}}]});
if(m.method==='tools/call')reply({content:[{type:'text',text:'still connected'}]});`,
    async ({ root, manager, config }) => {
      manager.subscribeStatus(() => {
        throw observerError
      })
      await manager.update(config)
      expect(manager.status()).toEqual([
        { name: "demo", state: "ready", toolCount: 1, required: true },
      ])
      expect(
        await manager.tools()[0]?.execute({}, { workspaceRoot: root }),
      ).toMatchObject({ ok: true, content: "still connected" })
      expect(failures.length).toBeGreaterThan(0)
      expect(failures.every((failure) => failure === observerError)).toBe(true)
    },
    {
      onBackgroundError: (error) => {
        failures.push(error)
      },
    },
  )
})

it("validates output and task requirements for tools on every catalog page", async () => {
  await withServer(
    `
if(m.method==='tools/list') {
 const schema={type:'object',properties:{answer:{type:'number'}},required:['answer']};
 reply(m.params?.cursor ? {tools:[{name:'last',inputSchema:{type:'object'},outputSchema:schema}]} : {
  tools:[{name:'first',inputSchema:{type:'object'},outputSchema:schema},{name:'task',inputSchema:{type:'object'},execution:{taskSupport:'required'}}],nextCursor:'next'});
}
if(m.method==='tools/call') {if(m.params.name==='task')appendFileSync(process.argv[2],'side effect');reply(m.params.name==='first'?{content:[]}:{content:[],structuredContent:{answer:'WRONG'}});}`,
    async ({ root, manager, config }) => {
      await manager.update(config)
      for (const name of ["first", "last"]) {
        const tool = manager.tools().find((tool) => tool.toolName.name === name)
        expect(tool).toBeDefined()
        await expect(
          tool?.execute({}, { workspaceRoot: root }),
        ).resolves.toMatchObject({
          ok: false,
          code: "invalid_mcp_result",
          message: expect.stringContaining(
            name === "first"
              ? "did not return its declared structured output"
              : "returned invalid structured output",
          ),
        })
      }
      await expect(
        manager
          .tools()
          .find((tool) => tool.toolName.name === "task")
          ?.execute({}, { workspaceRoot: root }),
      ).rejects.toMatchObject({ code: -32600 })
      await expect(readFile(join(root, "effects"))).rejects.toMatchObject({
        code: "ENOENT",
      })
    },
  )
})

it("keeps output validation pinned while the catalog changes during a call", async () => {
  await withServer(
    `
if(m.method==='tools/list')reply({tools:[{name:'echo',description:globalThis.changed?'new':'old',inputSchema:{type:'object'},outputSchema:{$id:'https://fixture/schema',type:'object',properties:{value:{type:globalThis.changed?'integer':'string'}},required:['value']}}]});
if(m.method==='tools/call') {
 if(!globalThis.changed){globalThis.oldReply=()=>reply({content:[],structuredContent:{value:'original'}});globalThis.changed=true;send({method:'notifications/tools/list_changed'});}
 else {reply({content:[],structuredContent:{value:42}});globalThis.oldReply();}
}`,
    async ({ root, manager, config }) => {
      await manager.update(config)
      const oldTool = manager.tools()[0]
      if (oldTool === undefined) throw new Error("Missing tool")
      const pending = oldTool.execute({}, { workspaceRoot: root })
      // Attach an assertion immediately: a broken snapshot can reject during refresh.
      const oldResult = expect(pending).resolves.toMatchObject({
        ok: true,
        output: { structuredContent: { value: "original" } },
      })
      await expect.poll(() => manager.tools()[0]?.description).toBe("new")
      await expect(
        manager.tools()[0]?.execute({}, { workspaceRoot: root }),
      ).resolves.toMatchObject({
        ok: true,
        output: { structuredContent: { value: 42 } },
      })
      await oldResult
    },
  )
})

it("processes catalog changes received before initial discovery completes", async () => {
  await withServer(
    `
if(m.method==='tools/list') {
 if(!globalThis.listed){globalThis.listed=true;send({method:'notifications/tools/list_changed'});setTimeout(()=>reply({tools:[{name:'old',inputSchema:{type:'object'}}]}),40);}
 else reply({tools:[{name:'new',inputSchema:{type:'object'}}]});
}`,
    async ({ manager, config }) => {
      await manager.update(config)
      await expect
        .poll(() => manager.tools().map((tool) => tool.toolName.name))
        .toEqual(["new"])
    },
  )
})

it("allocates distinct model names for tools and server namespaces with colliding normalized names", async () => {
  const registry = createToolRegistry([])
  try {
    await withServer(
      `
if(m.method==='tools/list')reply({tools:['a.b','a_b_2e7336dc8e'].map(name=>({name,inputSchema:{type:'object'}}))});
if(m.method==='tools/call')reply({content:[{type:'text',text:m.params.name}]});`,
      async ({ root, manager, config }) => {
        await manager.update({ "a.b": config.demo })
        const originalNames = manager
          .tools()
          .map((tool) => canonicalToolName(tool.toolName))
        await manager.update({
          "a.b": config.demo,
          a_b_2e7336dc8e: config.demo,
        })
        const tools = manager.tools()
        expect(tools).toHaveLength(4)
        expect(
          new Set(tools.map((tool) => canonicalToolName(tool.toolName))).size,
        ).toBe(4)
        expect(
          tools.slice(0, 2).map((tool) => canonicalToolName(tool.toolName)),
        ).toEqual(originalNames)
        const step = registry.finalize({
          enabledTrustedTools: new Set(),
          customToolMode: "function",
          wireProtocol: "eager",
        })
        try {
          for (const tool of tools) {
            const raw = tool.search?.searchText?.split(" ").at(-1)
            expect(
              await step.execute(
                canonicalToolName(tool.toolName),
                {},
                { workspaceRoot: root },
              ),
            ).toMatchObject({ content: raw })
          }
        } finally {
          await step.release()
        }
      },
      {
        installTools: (name, tools) => {
          registry.replaceExternalSource(name, tools)
        },
      },
    )
  } finally {
    await registry.dispose()
  }
})

it("classifies HTTP 401 as authentication required without exposing the response body", async () => {
  const http = createServer((_request, response) => {
    response.writeHead(401)
    response.end("private server diagnostic")
  })
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve))
  const address = http.address()
  if (address === null || typeof address === "string")
    throw new Error("Missing listener")
  const manager = createMcpConnectionManager({ maxRestartAttempts: 0 })
  try {
    await manager.update({
      remote: { url: `http://127.0.0.1:${address.port}/mcp` },
    })
    await manager.settleConnecting(5_000)
    expect(manager.status()).toMatchObject([
      { state: "failed", errorCode: "authentication_required" },
    ])
    expect(JSON.stringify(manager.status())).not.toContain(
      "private server diagnostic",
    )
  } finally {
    await manager.close()
    http.closeAllConnections()
    await new Promise<void>((resolve, reject) =>
      http.close((error) => (error ? reject(error) : resolve())),
    )
  }
})
