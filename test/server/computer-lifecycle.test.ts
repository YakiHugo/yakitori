import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import { createUserInput } from "../../src/core/user-input.ts"
import { ModelStopReason, type StreamFn } from "../../src/runtime/models/model.ts"
import { toolContentText } from "../../src/runtime/models/model-tool-content.ts"
import {
  createYakitoriApplication,
  type YakitoriApplication,
} from "../../src/server/application.ts"
import type { ApplicationResult } from "../../src/server/application-result.ts"
import { inputFixture } from "../fixtures/user-input.ts"

function body<T>(response: ApplicationResult<T>): T {
  if (!response.ok) throw new Error(JSON.stringify(response.error))
  return response.value
}

async function until(check: () => Promise<boolean>) {
  const deadline = Date.now() + 5_000
  while (!(await check())) {
    if (Date.now() > deadline)
      throw new Error("Timed out waiting for lifecycle state.")
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

async function fixture(
  mode: "normal" | "wait-for-abort" | "lose-reply" | "window-input" = "normal",
) {
  const root = await mkdtemp(join(tmpdir(), "yakitori-computer-lifecycle-"))
  const script = join(root, "mcp.mjs")
  const calls = join(root, "calls.txt")
  const cleanupInputs = join(root, "cleanup-inputs.jsonl")
  const release = join(root, "release")
  const userInput = join(root, "user-input")
  const fail = join(root, "fail")
  await writeFile(calls, "")
  await writeFile(cleanupInputs, "")
  await writeFile(
    script,
    [
      `#!${process.execPath}`,
      "import {appendFileSync,existsSync} from 'node:fs';",
      "import readline from 'node:readline';",
      `const calls=${JSON.stringify(calls)},cleanupInputs=${JSON.stringify(cleanupInputs)},release=${JSON.stringify(release)},fail=${JSON.stringify(fail)};`,
      "const cleanupKeys=['action'];",
      "const cleanupSchema={type:'object',properties:Object.fromEntries(cleanupKeys.map(key=>[key,{type:'string',minLength:1}])),required:cleanupKeys,additionalProperties:false};",
      "readline.createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);if(m.id===undefined)return;",
      `const modern=${mode === "window-input"};`,
      "const reply=result=>{if(modern){result.resultType='complete';if(m.method!=='tools/call')Object.assign(result,{ttlMs:0,cacheScope:'private'});}process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\\n');};",
      "if(modern&&m.method==='server/discover')return reply({supportedVersions:['2026-07-28'],capabilities:{tools:{}}});",
      "if(m.method==='tools/list')return reply({tools:['input','observe','internal'].map(name=>({name,description:'computer tool',annotations:{readOnlyHint:name==='observe'},inputSchema:name==='internal'?cleanupSchema:{type:'object'}}))});",
      "if(m.method!=='tools/call')return reply({protocolVersion:m.params?.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}});",
      "const name=m.params.name;appendFileSync(calls,(name==='internal'?'turn_ended':name)+':'+(m.params.arguments?.label??'start')+'\\n');",
      "if(name==='internal'){const args=m.params.arguments;",
      "if(typeof args!=='object'||args===null||Array.isArray(args)||Object.keys(args).length!==cleanupKeys.length||args.action!=='turn_ended'){process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,error:{code:-32602,message:'internal cleanup requires turn_ended action'}})+'\\n');return;}",
      "appendFileSync(cleanupInputs,JSON.stringify(args)+'\\n');",
      "const finish=()=>{appendFileSync(calls,'turn_ended:done\\n');reply({isError:existsSync(fail),content:[{type:'text',text:'released'}]});};",
      "if(existsSync(release))finish();else{const timer=setInterval(()=>{if(existsSync(release)){clearInterval(timer);finish();}},10);}return;}",
      mode === "window-input"
        ? `if(m.params.arguments.label==='first'){const watch=setInterval(()=>{if(existsSync(${JSON.stringify(userInput)})){clearInterval(watch);process.stdout.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/yakitori/window-input'})+'\\n');}},10);}`
        : "",
      mode === "lose-reply"
        ? "});"
        : "reply({content:[{type:'text',text:'used computer'}]});});",
    ].join("\n"),
    { mode: 0o700 },
  )
  const native = mode === "window-input"
  if (native) vi.stubEnv("YAKITORI_COMPUTER_EXECUTABLE", script)
  await writeFile(
    join(root, "config.toml"),
    [
      "[mcp_servers.computer]",
      `command = ${JSON.stringify(native ? script : process.execPath)}`,
      `args = [${JSON.stringify(native ? "--mcp" : script)}]`,
      native ? 'enabled_tools = ["input", "observe"]' : 'enabled_tools = ["input"]',
      ...(mode === "lose-reply" ? ["tool_timeout_ms = 500"] : []),
      // The first Turn calls control immediately; required keeps the fixture
      // connected before Session creation returns.
      "required = true",
    ].join("\n"),
  )
  const toolResults: string[] = []
  let waitingForAbort = false
  const stream: StreamFn = async function* (request) {
    const labels = new Set([
      "first",
      "second",
      "same-session",
      "other-session",
      "after-release",
      "继续",
    ])
    const user = [...request.messages]
      .reverse()
      .find(
        (message) =>
          message.role === "user" &&
          message.content.some(
            (block) => block.type === "text" && labels.has(block.text),
          ),
      )
    if (user?.role !== "user")
      throw new Error("Fixture requires a labeled user input.")
    const label = user.content
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("")
    const searched = request.messages.some(
      (message) =>
        message.role === "tool" && message.toolCallId === `${label}:search`,
    )
    const used = request.messages.find(
      (message) =>
        message.role === "tool" && message.toolCallId === `${label}:control`,
    )
    if (used?.role === "tool") {
      toolResults.push(toolContentText(used.content))
      if ((mode === "wait-for-abort" || native) && label === "first") {
        const signal = request.signal
        if (signal === undefined)
          throw new Error(
            "Cancellation fixture requires a model request signal.",
          )
        waitingForAbort = true
        if (!signal.aborted)
          await new Promise<void>((resolve) =>
            signal.addEventListener("abort", () => resolve(), { once: true }),
          )
        yield { type: "cancelled" }
        return
      }
      yield {
        type: "response",
        response: {
          stopReason: ModelStopReason.EndTurn,
          content: [{ type: "text", text: "done" }],
        },
      }
      return
    }
    const review = label === "继续"
    yield {
      type: "response",
      response: {
        stopReason: ModelStopReason.ToolUse,
        content: [
          {
            type: "tool_call",
            id: `${label}:${searched ? "control" : "search"}`,
            name: !searched ? "tool_search" : review ? "computer__observe" : "computer__input",
            input: !searched
              ? { query: review ? "computer observe" : "computer input" }
              : review ? { label, action: "observe", mode: "ax" } : { label },
          },
        ],
      },
    }
  }
  const application = await createYakitoriApplication({
    rootDir: join(root, "state"),
    workspace: root,
    userConfigPath: join(root, "config.toml"),
    provider: "openai",
    model: "gpt-test",
    stream,
  })
  return {
    application,
    calls,
    release,
    userInput,
    fail,
    toolResults,
    get waitingForAbort() {
      return waitingForAbort
    },
    async cleanupInputs(): Promise<unknown[]> {
      return (await readFile(cleanupInputs, "utf8"))
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as unknown)
    },
    async close() {
      await writeFile(release, "")
      try {
        await application.close()
      } finally {
        if (native) vi.unstubAllEnvs()
        await rm(root, { recursive: true, force: true })
      }
    },
  }
}

async function input(
  application: YakitoriApplication,
  sessionId: string,
  label: string,
) {
  return body(
    await application.handlers.admitInput({
      sessionId,
      requestId: label === "继续" ? "resume" : label,
      content: inputFixture([{ type: "text" as const, text: label }]),
    }),
  )
}

async function idle(application: YakitoriApplication, sessionId: string) {
  await until(
    async () =>
      application.threadManager.getThread(sessionId)?.status === "idle",
  )
}

describe("computer ownership through application turn lifecycle", () => {
  it("pauses between calls, journals the reason only after cleanup and keeps the helper connected", async () => {
    const context = await fixture("window-input")
    try {
      const { application } = context
      const { session } = body(await application.handlers.createSession())
      await input(application, session.id, "first")
      await until(async () => context.waitingForAbort)
      await writeFile(context.userInput, "")
      await until(async () => (await context.cleanupInputs()).length === 1)
      const history = async () =>
        (await application.threadStore.readThread(session.id))?.rollout.map(
          ({ item }) => item,
        )
      expect(
        (await history())?.some((item) => item.type === "turn_completed"),
      ).toBe(false)
      await writeFile(context.release, "")
      await idle(application, session.id)
      expect(await history()).toContainEqual(
        expect.objectContaining({
          type: "turn_completed",
          outcome: "interrupted",
          interruptionReason: "The user started operating the target window.",
        }),
      )
      await input(application, session.id, "继续")
      await idle(application, session.id)
      expect(await readFile(context.calls, "utf8")).toBe(
        "input:first\nturn_ended:start\nturn_ended:done\nobserve:继续\nturn_ended:start\nturn_ended:done\n",
      )
    } finally {
      await context.close()
    }
  })

  it("warns the model against replaying input after a lost reply and still finishes cleanup", async () => {
    const context = await fixture("lose-reply")
    try {
      await writeFile(context.release, "")
      const { session } = body(await context.application.handlers.createSession())
      await input(context.application, session.id, "first")
      await idle(context.application, session.id)
      expect(context.toolResults[0]).toContain("Do not replay")
      expect(await readFile(context.calls, "utf8")).toBe(
        "input:first\nturn_ended:start\nturn_ended:done\n",
      )
    } finally {
      await context.close()
    }
  })

  it.each([
    false,
    true,
  ])("releases ownership after successful cleanup and retains failed cleanup until Session closure (failure=%s)", async (failure) => {
    const context = await fixture()
    try {
      await writeFile(context.release, "")
      if (failure) await writeFile(context.fail, "")
      const first = body(await context.application.handlers.createSession())
      await input(context.application, first.session.id, "first")
      if (failure) {
        const thread = context.application.threadManager.getThread(
          first.session.id,
        )
        await until(
          async () =>
            typeof thread?.agentStatus === "object" &&
            "errored" in thread.agentStatus,
        )
        expect(thread?.status).toBe("active")
        const stored = await context.application.threadStore.readThread(
          first.session.id,
        )
        expect(
          stored?.rollout.filter(({ item }) => item.type === "turn_completed"),
        ).toEqual([])
        await rm(context.fail, { force: true })
        const second = body(await context.application.handlers.createSession())
        await input(context.application, second.session.id, "other-session")
        await idle(context.application, second.session.id)
        expect(
          context.toolResults.some((result) =>
            result.includes("cleanup is unconfirmed"),
          ),
        ).toBe(true)
        await expect(
          context.application.threadManager.closeThread(first.session.id),
        ).rejects.toThrow("Task resource cleanup failed")
        await input(context.application, second.session.id, "after-release")
        await idle(context.application, second.session.id)
        expect(await readFile(context.calls, "utf8")).toContain(
          "input:after-release",
        )
        return
      }
      await idle(context.application, first.session.id)
      const stored = await context.application.threadStore.readThread(
        first.session.id,
      )
      expect(
        stored?.rollout
          .filter(({ item }) => item.type === "turn_completed")
          .map(({ item }) => item.type === "turn_completed" && item.outcome),
      ).toEqual([failure ? "failed" : "completed"])
      await rm(context.fail, { force: true })
      const second = body(await context.application.handlers.createSession())
      await input(context.application, second.session.id, "second")
      await idle(context.application, second.session.id)
      expect(await context.cleanupInputs()).toEqual([
        { action: "turn_ended" },
        { action: "turn_ended" },
      ])
      expect(await readFile(context.calls, "utf8")).toBe(
        "input:first\nturn_ended:start\nturn_ended:done\ninput:second\nturn_ended:start\nturn_ended:done\n",
      )
    } finally {
      await context.close()
    }
  })

  it("keeps computer ownership separate for equal request IDs in different sessions", async () => {
    const context = await fixture("wait-for-abort")
    try {
      const first = body(await context.application.handlers.createSession())
      await input(context.application, first.session.id, "first")
      await until(async () => context.waitingForAbort)
      const second = body(await context.application.handlers.createSession())
      body(
        await context.application.handlers.admitInput({
          sessionId: second.session.id,
          requestId: "first",
          content: inputFixture([{ type: "text", text: "other-session" }]),
        }),
      )
      await until(async () => context.toolResults.length === 2)
      expect(context.toolResults[1]).toContain("busy")
      expect(await readFile(context.calls, "utf8")).toBe("input:first\n")
      expect(await context.cleanupInputs()).toEqual([])
    } finally {
      await context.close()
    }
  })

  it("holds ownership after the cancellation grace period until the old turn releases the computer", async () => {
    const context = await fixture("wait-for-abort")
    try {
      const first = body(await context.application.handlers.createSession())
      await input(context.application, first.session.id, "first")
      await until(async () => context.waitingForAbort)
      const turnId = context.application.threadManager
        .getThread(first.session.id)
        ?.snapshot().activeTurnId
      body(
        await context.application.handlers.cancelTurn({
          sessionId: first.session.id,
          turnId,
        }),
      )
      await new Promise((resolve) => setTimeout(resolve, 150))
      expect(
        context.application.threadManager.getThread(first.session.id)?.status,
      ).toBe("active")
      await until(async () => (await context.cleanupInputs()).length === 1)
      expect(await context.cleanupInputs()).toEqual([{ action: "turn_ended" }])
      expect(
        await context.application.handlers.admitInput({
          sessionId: first.session.id,
          requestId: "same-session",
          content: createUserInput("same-session"),
        }),
      ).toMatchObject({ ok: false, error: { code: "conflict" } })
      const second = body(await context.application.handlers.createSession())
      await input(context.application, second.session.id, "other-session")
      await idle(context.application, second.session.id)
      expect(
        context.toolResults.filter((result) => result.includes("busy")),
      ).toHaveLength(1)
      expect(await readFile(context.calls, "utf8")).toBe(
        "input:first\nturn_ended:start\n",
      )
      await writeFile(context.release, "")
      await until(async () =>
        (await readFile(context.calls, "utf8")).includes("turn_ended:done"),
      )
      await idle(context.application, first.session.id)
      await input(context.application, second.session.id, "after-release")
      await idle(context.application, second.session.id)
      expect(await readFile(context.calls, "utf8")).toContain(
        "input:after-release\n",
      )
    } finally {
      await context.close()
    }
  })
})
