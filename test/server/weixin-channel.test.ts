import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { expect, it } from "vitest"
import { encodeQrMatrix } from "../../src/gui/lib/qr-encoder.ts"
import type { ModelRequest, StreamFn } from "../../src/runtime/index.ts"
import { createYakitoriApplication } from "../../src/server/application.ts"
import {
  chunkWeixinText,
  filterWeixinMarkdown,
} from "../../src/server/weixin/format.ts"
import {
  parseWeixinApiJson,
  STALE_TOKEN_ERRCODE,
  validateWeixinBaseUrl,
  validateWeixinRedirectHost,
  type WeixinMessageItem,
  WeixinMessageItemType,
  WeixinMessageType,
} from "../../src/server/weixin/ilink-client.ts"
import { WeixinStore } from "../../src/server/weixin/weixin-store.ts"
import { inputFixture } from "../fixtures/user-input.ts"
import { pdfFixture } from "../runtime/tools/pdf-fixture.ts"
import { createRpcTestClient } from "../support/rpc-test-client.ts"
import { waitForValue } from "../support/wait-for-value.ts"

async function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error("Timed out waiting for condition.")
}

it("preserves lossless uint64 IDs, rejects untrusted hosts, formats markdown, and encodes valid QR matrices", () => {
  const parsed = parseWeixinApiJson<{
    msgs: Array<{ message_id: string; item_list: Array<{ msg_id: string }> }>
  }>(
    '{"msgs":[{"message_id":9007199254740993,"item_list":[{"msg_id":9007199254740994}]}]}',
  )
  expect(parsed.msgs[0]?.message_id).toBe("9007199254740993")
  expect(parsed.msgs[0]?.item_list[0]?.msg_id).toBe("9007199254740994")
  expect(() => parseWeixinApiJson("   ")).toThrow(/empty response body/i)

  expect(validateWeixinBaseUrl("https://ilinkai.weixin.qq.com/")).toBe(
    "https://ilinkai.weixin.qq.com",
  )
  expect(() => validateWeixinBaseUrl("http://ilinkai.weixin.qq.com")).toThrow(
    /HTTPS/,
  )
  expect(() => validateWeixinBaseUrl("https://evil.example.com")).toThrow(
    /Untrusted/,
  )
  expect(() => validateWeixinRedirectHost("evil.example.com")).toThrow(
    /Untrusted/,
  )
  expect(validateWeixinRedirectHost("sz.ilinkai.weixin.qq.com")).toBe(
    "https://sz.ilinkai.weixin.qq.com",
  )

  const filtered = filterWeixinMarkdown(
    [
      "##### 小标题",
      "这是 *中文斜体* 和 **粗体** 以及 *english*",
      "![pic](https://example.com/a.png)",
      "```ts",
      "const x = '*保留代码*'",
      "```",
    ].join("\n"),
  )
  expect(filtered).toContain("小标题")
  expect(filtered).not.toContain("#####")
  expect(filtered).toContain("这是 中文斜体 和 **粗体** 以及 *english*")
  expect(filtered).not.toContain("![pic]")
  expect(filtered).toContain("const x = '*保留代码*'")

  const chunks = chunkWeixinText(
    `${"a".repeat(2500)}\n\n${"b".repeat(2500)}`,
    4000,
  )
  expect(chunks).toHaveLength(2)
  expect(chunks.every((chunk) => chunk.length <= 4000)).toBe(true)

  const qr = encodeQrMatrix("https://liteapp.weixin.qq.com/q/test-bind-code")
  expect(qr.size).toBeGreaterThanOrEqual(29)
  expect(qr.modules).toHaveLength(qr.size * qr.size)
  // Top-left finder pattern center (3,3) is dark, separator (7,0) is light.
  expect(qr.modules[3 * qr.size + 3]).toBe(true)
  expect(qr.modules[7 * qr.size + 0]).toBe(false)
})

it("preserves WeChat ownership, approvals and Mate work mode across commands and restarts", async () => {
  const root = await mkdtemp(join(tmpdir(), "yakitori-weixin-"))
  const workspace = join(root, "workspace")
  await mkdir(workspace)

  const observedToolNames: string[][] = []
  const observedModels: string[] = []
  let system: ModelRequest["system"] = []
  const steerText = "List only the tabs"
  const sampling = Promise.withResolvers<void>()
  const releaseSample = Promise.withResolvers<void>()
  let stallSample = false
  let sawSteer = false
  let sawImage = false
  let tabListSessionId: string | undefined
  let streamCallCount = 0
  let nextTool: "exec_command" | "browser_inspect" | "create_thread" | undefined
  let proposalHour: number | undefined
  const mockStream: StreamFn = async function* (request) {
    streamCallCount += 1
    system = request.system
    observedModels.push(request.target.model)
    observedToolNames.push((request.tools ?? []).map((t) => t.name))
    if (proposalHour !== undefined) {
      const hour = proposalHour
      proposalHour = undefined
      yield {
        type: "response",
        response: {
          stopReason: "tool_use",
          content: [
            {
              type: "tool_call",
              name: "manage_automation",
              id: `propose_${hour}`,
              input: {
                action: "propose_create",
                name: "晨报",
                prompt: "总结新闻",
                trigger: {
                  kind: "cron",
                  expression: `0 ${hour} * * 1-5`,
                  timezone: "Asia/Shanghai",
                },
              },
            },
          ],
        },
      }
      return
    }
    sawImage ||= request.messages.some(
      (message) =>
        message.role === "user" &&
        message.content.some((part) => part.type === "image") &&
        message.content.some(
          (part) => part.type === "text" && part.text.includes("看图"),
        ),
    )
    if (stallSample) {
      stallSample = false
      sampling.resolve()
      await releaseSample.promise
      if (request.signal?.aborted) return
    }
    if (nextTool) {
      const name = nextTool
      nextTool = undefined
      if (name === "browser_inspect") {
        sawSteer = request.messages.some(
          (message) =>
            message.role === "user" &&
            message.content.some(
              (part) => part.type === "text" && part.text === steerText,
            ),
        )
      }
      yield {
        type: "response",
        response: {
          stopReason: "tool_use",
          content: [
            {
              type: "tool_call",
              id: `${name}_${streamCallCount}`,
              name,
              input:
                name === "create_thread"
                  ? {
                      engine: "wx-fixture",
                      model: "fixture-model",
                      title: "Delegated review",
                      message: "Review this change",
                      request_id: `review-${streamCallCount}`,
                    }
                  : name === "browser_inspect"
                    ? { action: "tabs" }
                    : { cmd: "printf ran >> weixin-command.txt" },
            },
          ],
        },
      }
      return
    }
    const text = `Reply #${streamCallCount} from Yakitori`
    yield { type: "delta", text }
    yield {
      type: "response",
      response: {
        stopReason: "end_turn",
        content: [{ type: "text", text }],
      },
    }
  }

  type SentRecord = {
    toUserId: string
    text: string
    contextToken: string
    clientId: string
    item: WeixinMessageItem | undefined
    runId: string | undefined
  }
  const sentMessages: SentRecord[] = []
  const typingCalls: number[] = []
  let qrPollStep = 0
  let receivedPin: string | undefined
  const nextUpdateBatches: Array<{
    buf: string
    msgs: Array<Record<string, unknown>>
    errcode?: number
  }> = []
  let allowPollStaleToken = false
  let uploads = 0
  let downloads = 0
  let uploaded: ArrayBuffer | undefined

  const fakeFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    const path = url.pathname
    if (path === "/c2c/download") {
      downloads += 1
      if (url.searchParams.get("encrypted_query_param") === "download-ticket")
        return new Response(uploaded)
      return new Response(
        Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAGUlEQVQokWP4z8BAEmIY1cAwGkr/h2vSAACQ+f8BxdOlvwAAAABJRU5ErkJggg==",
          "base64",
        ),
      )
    }
    if (path === "/ilink/bot/getuploadurl") {
      uploads += 1
      return Response.json({ upload_param: "upload-ticket" })
    }
    if (path === "/c2c/upload") {
      uploaded = await new Request(input, init).arrayBuffer()
      return new Response(null, {
        headers: { "x-encrypted-param": "download-ticket" },
      })
    }

    if (path === "/ilink/bot/get_bot_qrcode") {
      return new Response(
        JSON.stringify({
          qrcode: "qr-ticket-1",
          qrcode_img_content: "https://liteapp.weixin.qq.com/q/mock-bind",
        }),
        { status: 200 },
      )
    }

    if (path === "/ilink/bot/get_qrcode_status") {
      qrPollStep += 1
      if (qrPollStep === 1) {
        return new Response(
          JSON.stringify({
            status: "scaned_but_redirect",
            redirect_host: "sz.ilinkai.weixin.qq.com",
          }),
          { status: 200 },
        )
      }
      if (qrPollStep === 2) {
        expect(url.hostname).toBe("sz.ilinkai.weixin.qq.com")
        return new Response(JSON.stringify({ status: "need_verifycode" }), {
          status: 200,
        })
      }
      receivedPin = url.searchParams.get("verify_code") ?? undefined
      if (receivedPin !== "4829") {
        return new Response(JSON.stringify({ status: "need_verifycode" }), {
          status: 200,
        })
      }
      return new Response(
        JSON.stringify({
          status: "confirmed",
          bot_token: "secret-bot-token-xyz",
          ilink_bot_id: "bot_123@im.bot",
          ilink_user_id: "owner_001@im.wechat",
          baseurl: "https://sz.ilinkai.weixin.qq.com",
        }),
        { status: 200 },
      )
    }

    if (
      path === "/ilink/bot/msg/notifystart" ||
      path === "/ilink/bot/msg/notifystop"
    ) {
      return new Response(JSON.stringify({ ret: 0 }), { status: 200 })
    }

    if (path === "/ilink/bot/getconfig") {
      return new Response(
        JSON.stringify({ ret: 0, typing_ticket: "ticket_abc" }),
        { status: 200 },
      )
    }

    if (path === "/ilink/bot/sendtyping") {
      const body = JSON.parse(String(init?.body ?? "{}")) as { status?: number }
      if (typeof body.status === "number") typingCalls.push(body.status)
      return new Response(JSON.stringify({ ret: 0 }), { status: 200 })
    }

    if (path === "/ilink/bot/sendmessage") {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        msg?: {
          to_user_id?: string
          context_token?: string
          client_id?: string
          item_list?: WeixinMessageItem[]
          run_id?: string
        }
      }
      sentMessages.push({
        toUserId: body.msg?.to_user_id ?? "",
        text: body.msg?.item_list?.[0]?.text_item?.text ?? "",
        contextToken: body.msg?.context_token ?? "",
        clientId: body.msg?.client_id ?? "",
        item: body.msg?.item_list?.[0],
        runId: body.msg?.run_id,
      })
      return new Response('{"ret":0,"message_id":9007199254740999}', {
        status: 200,
      })
    }

    if (path === "/ilink/bot/getupdates") {
      if (allowPollStaleToken) {
        allowPollStaleToken = false
        return new Response(
          JSON.stringify({
            errcode: STALE_TOKEN_ERRCODE,
            errmsg: "stale token",
          }),
          { status: 200 },
        )
      }
      const next = nextUpdateBatches.shift()
      if (next) {
        return new Response(
          JSON.stringify({
            ret: 0,
            get_updates_buf: next.buf,
            msgs: next.msgs,
          }),
          { status: 200 },
        )
      }
      // Hold long-poll until aborted or short wait
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 80)
        timer.unref()
        init?.signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer)
            const abortErr = new Error("aborted")
            abortErr.name = "AbortError"
            reject(abortErr)
          },
          { once: true },
        )
      })
      return new Response(JSON.stringify({ ret: 0, msgs: [] }), { status: 200 })
    }

    return new Response("Not found", { status: 404 })
  }

  const storeDir = join(root, "store")
  async function startApp(
    approvalPolicy: "always_approve" | "auto_file_tools",
  ) {
    const app = await createYakitoriApplication({
      rootDir: storeDir,
      workspace,
      userConfigPath: join(root, "config.toml"),
      approvalPolicy,
      // Keep inference local but exercise the actual image-capable model path.
      provider: "openai",
      model: "gpt-6-sol",
      stream: mockStream,
      acpEngines: [
        {
          id: "wx-fixture",
          label: "WeChat fixture",
          command: process.execPath,
          args: [resolve("test/fixtures/acp/agent.mjs"), "agy-permissions"],
        },
        {
          id: "wx-history",
          label: "History only",
          command: process.execPath,
          args: [resolve("test/fixtures/acp/agent.mjs"), "history"],
        },
      ],
      desktopBrowser: {
        async request(input, owner) {
          if (input.action === "list") tabListSessionId = owner.sessionId
          return { tabs: [] }
        },
        async finishTurn() {},
        async closeSession() {},
      },
      weixin: {
        fetchFn: fakeFetch,
        pollRetryDelayMs: 50,
        pollBackoffDelayMs: 100,
      },
    })

    const server = app.createHttpServer()
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const address = server.address()
    if (!address || typeof address === "string") throw new Error("Missing port")
    const rpc = await createRpcTestClient(`http://127.0.0.1:${address.port}`)
    return {
      app,
      rpc,
      async close() {
        await rpc.close()
        await app.beginDesktopShutdown()
        await new Promise<void>((resolve) => server.close(() => resolve()))
        await app.close()
      },
    }
  }

  const { rpc, close } = await startApp("always_approve")
  try {
    // 1. Start QR login -> redirect -> need_pin -> submit PIN -> confirmed
    const started = await rpc.request("weixin/loginStart", { verifyPin: true })
    expect(started.login?.state).toBe("qr_ready")
    const attemptId = started.login?.attemptId
    if (!attemptId) throw new Error("Missing attemptId")

    await waitForCondition(async () => {
      const current = await rpc.request("weixin/read", {})
      return current.login?.state === "need_pin"
    })

    await rpc.request("weixin/loginSubmitPin", { attemptId, pin: "4829" })

    await waitForCondition(async () => {
      const current = await rpc.request("weixin/read", {})
      return (
        current.account?.accountId === "bot_123@im.bot" &&
        current.account?.status === "connected"
      )
    })

    // Credentials file exists with 0600 permissions and token never leaks over RPC.
    const credStat = await stat(join(storeDir, "weixin", "credentials.json"))
    expect(credStat.mode & 0o777).toBe(0o600)
    expect(rpc.frames.join("\n")).not.toContain("secret-bot-token-xyz")

    // 2. Send unauthorized message + duplicate owner message + voice transcript
    nextUpdateBatches.push({
      buf: "cursor-1",
      msgs: [
        {
          message_id: "9007199254740993",
          from_user_id: "stranger@im.wechat",
          message_type: WeixinMessageType.USER,
          context_token: "ctx-stranger",
          item_list: [
            {
              type: WeixinMessageItemType.TEXT,
              text_item: { text: "rm -rf /" },
            },
          ],
        },
        {
          message_id: "9007199254740995",
          from_user_id: "owner_001@im.wechat",
          message_type: WeixinMessageType.USER,
          context_token: "ctx-msg-1",
          item_list: [
            {
              type: WeixinMessageItemType.VOICE,
              voice_item: { text: "Hello from voice transcript" },
            },
          ],
        },
        {
          // Duplicate of the same message_id must be ignored.
          message_id: "9007199254740995",
          from_user_id: "owner_001@im.wechat",
          message_type: WeixinMessageType.USER,
          context_token: "ctx-msg-1",
          item_list: [
            {
              type: WeixinMessageItemType.VOICE,
              voice_item: { text: "Hello from voice transcript" },
            },
          ],
        },
      ],
    })

    await waitForCondition(() => sentMessages.length >= 1)
    expect(sentMessages).toHaveLength(1)
    expect(sentMessages[0]?.toUserId).toBe("owner_001@im.wechat")
    expect(sentMessages[0]?.contextToken).toBe("ctx-msg-1")
    expect(sentMessages[0]?.text).toBe("Reply #1 from Yakitori")
    expect(streamCallCount).toBe(1)
    // Default chat_only mode must expose ZERO tools even under always_approve!
    expect(observedToolNames[0]).toEqual([])
    expect(typingCalls.length).toBeGreaterThan(0)

    // 3. Switch to read_only mode and verify ONLY read_file/grep/glob are exposed.
    const updated = await rpc.request("weixin/updateSettings", {
      capabilityMode: "read_only",
    })
    expect(updated.account?.capabilityMode).toBe("read_only")

    nextUpdateBatches.push({
      buf: "cursor-2",
      msgs: [
        {
          message_id: "9007199254740996",
          from_user_id: "owner_001@im.wechat",
          message_type: WeixinMessageType.USER,
          context_token: "ctx-msg-2",
          item_list: [
            {
              type: WeixinMessageItemType.TEXT,
              text_item: { text: "Check package.json" },
            },
          ],
        },
      ],
    })

    await waitForCondition(() => sentMessages.length >= 2)
    expect(sentMessages[1]?.contextToken).toBe("ctx-msg-2")
    expect(observedToolNames[1]?.slice().sort()).toEqual([
      "glob",
      "grep",
      "read_file",
    ])

    // 4. Slash commands must work without invoking the model.
    const callsBeforeCommands = streamCallCount
    nextUpdateBatches.push({
      buf: "cursor-3",
      msgs: [
        {
          message_id: "9007199254740997",
          from_user_id: "owner_001@im.wechat",
          message_type: WeixinMessageType.USER,
          context_token: "ctx-status",
          item_list: [
            {
              type: WeixinMessageItemType.TEXT,
              text_item: { text: "/status" },
            },
          ],
        },
        {
          message_id: "hidden-menu",
          from_user_id: "owner_001@im.wechat",
          message_type: WeixinMessageType.USER,
          context_token: "ctx-menu",
          item_list: [{ type: 1, text_item: { text: "/help" } }],
        },
      ],
    })
    await waitForCondition(() => sentMessages.length >= 4)
    expect(sentMessages[2]?.text).toContain("微信授权 · 只读")
    expect(sentMessages[3]?.text).not.toMatch(/\/model|gpt-6/)
    expect(streamCallCount).toBe(callsBeforeCommands)

    // 5. Stale token (-14) pauses the channel.
    allowPollStaleToken = true
    await waitForCondition(async () => {
      const current = await rpc.request("weixin/read", {})
      return current.account?.status === "paused"
    })
  } finally {
    await close()
  }

  // 6. Restart recovery: an interrupted in-flight inbox row is never auto-replayed.
  const store = new WeixinStore(join(storeDir, "weixin"))
  store.updateSettings({ pausedUntilMs: null, lastError: null, enabled: true })
  store.recordUpdatesBatch("cursor-4", [
    {
      dedupKey: "bot_123@im.bot:owner_001@im.wechat:9007199254740998",
      accountId: "bot_123@im.bot",
      senderId: "owner_001@im.wechat",
      messageId: "9007199254740998",
      contextToken: "ctx-crashed",
      bodyText: "Dangerous task interrupted mid-flight",
      contentHash: "hash-crashed",
    },
  ])
  store.updateInbox("bot_123@im.bot:owner_001@im.wechat:9007199254740998", {
    status: "dispatching",
  })
  store.close()

  const callsBeforeRestart = streamCallCount
  let restarted = await startApp("auto_file_tools")
  try {
    await waitForCondition(
      () => restarted.app.weixin.readState().account?.status === "connected",
    )
    // Verify the interrupted record was NOT replayed to the model.
    expect(streamCallCount).toBe(callsBeforeRestart)

    // 7. Elevation must confirm both identities of the currently linked account.
    let { request } = restarted.rpc
    const { account } = await request("weixin/read", {})
    if (!account) throw new Error("Missing linked WeChat account")
    const capabilityMode = "super_agent"
    const elevation = {
      capabilityMode,
      expectedAccountId: account.accountId,
      expectedOwnerUserId: account.ownerUserId,
    } as const
    for (const invalid of [
      { capabilityMode },
      { capabilityMode, expectedAccountId: account.accountId },
      { capabilityMode, expectedOwnerUserId: account.ownerUserId },
      { ...elevation, expectedAccountId: "other@im.bot" },
      { ...elevation, expectedOwnerUserId: "stranger@im.wechat" },
    ] as const) {
      await expect(
        request("weixin/updateSettings", invalid),
        JSON.stringify(invalid),
      ).rejects.toThrow()
    }
    expect((await request("weixin/read", {})).account?.capabilityMode).toBe(
      "read_only",
    )
    const enabled = await request("weixin/updateSettings", elevation)
    expect(enabled.account?.capabilityMode).toBe("super_agent")

    let messageId = 100
    const sendItems = (
      items: WeixinMessageItem[],
      sender = account.ownerUserId,
      sentAt = Date.now(),
    ) => {
      const id = String(++messageId)
      const contextToken = `ctx-${id}`
      nextUpdateBatches.push({
        buf: `cursor-${id}`,
        msgs: [
          {
            message_id: id,
            create_time_ms: sentAt,
            from_user_id: sender,
            message_type: WeixinMessageType.USER,
            context_token: contextToken,
            item_list: items,
          },
        ],
      })
      return contextToken
    }
    const sendText = (text: string, sender?: string, sentAt?: number) =>
      sendItems(
        [{ type: WeixinMessageItemType.TEXT, text_item: { text } }],
        sender,
        sentAt,
      )
    const waitForMessage = (token: string, pattern = /from Yakitori/) =>
      waitForValue(() =>
        sentMessages.find(
          (message) =>
            message.toUserId === account.ownerUserId &&
            message.contextToken === token &&
            pattern.test(message.text),
        ),
      )
    const requestCommand = () => {
      nextTool = "exec_command"
      return sendText("Run the command")
    }
    const waitForApproval = async () => {
      const token = requestCommand()
      const prompt = await waitForMessage(token, /\/allow /)
      const id = prompt.text.match(/\/allow ([a-z0-9]+)\b/)?.[1]
      if (!id) throw new Error("Missing approval ID")
      return { token, id }
    }

    // A message held by the transport before the grant must not inherit it.
    await waitForMessage(sendText("old task", account.ownerUserId, 1), /未执行/)
    const menu = await waitForMessage(sendText("菜单"), /\/send/)
    expect(menu.text).not.toMatch(/\/model|\/engine|gpt-6|wx-fixture|额度/)
    expect(menu.text).toContain("/mode super")
    await waitForMessage(sendText("/mode super"), /请先发消息/)
    expect(
      (await request("weixin/read", {})).account?.boundSessionId,
    ).toBeUndefined()
    await waitForMessage(sendText("/"), /\/status/)
    // The preference changed after startup. Both native admission paths must
    // use it instead of the stale model supplied at startup.
    const preferred = { provider: "openai", model: "gpt-6.1-sol" }
    await request("userPreference/write", preferred)
    const unavailable = await waitForMessage(sendText("/model"), /./)
    expect(unavailable.text).not.toMatch(/openai|gpt-6|wx-fixture/)
    expect(streamCallCount).toBe(callsBeforeRestart)

    // 8. A second phone message steers the running turn and gets an acknowledgement.
    stallSample = true
    const original = sendText("Inspect the browser")
    await sampling.promise
    nextTool = "browser_inspect"
    const followUp = sendText(steerText)
    try {
      await waitForMessage(sendText("进度"), /任务进行中/)
      await waitForMessage(sendText("/mode super"), /任务还在运行/)
      await waitForMessage(followUp, /已把补充要求/)
    } finally {
      releaseSample.resolve()
    }
    const finalReply = await waitForMessage(original)
    const sessionId = (await request("weixin/read", {})).account?.boundSessionId
    if (!sessionId) throw new Error("Missing native WeChat session")
    expect(
      (await request("session/read", { sessionId })).session.currentModel,
    ).toMatchObject(preferred)
    expect((await request("provider/list", {})).userPreference).toEqual(
      preferred,
    )
    expect(sawSteer).toBe(true)
    expect(tabListSessionId).toBe(sessionId)
    const activity = sentMessages.filter((m) => m.contextToken === original)
    expect(finalReply.runId).toBeTruthy()
    expect(activity.every((m) => m.runId === finalReply.runId)).toBe(true)
    expect(activity.at(-1)).toBe(finalReply)
    const [start, result] = activity.flatMap(
      (m) =>
        m.item?.tool_call_start_item ?? m.item?.tool_call_result_item ?? [],
    )
    expect(start).toMatchObject({ tool_name: "browser_inspect" })
    expect(result).toMatchObject({ ...start, status: "completed" })
    expect(activity.some((m) => m.text.includes("浏览器"))).toBe(true)

    // Full access alone must not activate coordination. Only direct owner
    // text can change the mode and the next turn uses the same channel/tools.
    const normalTools = observedToolNames.at(-1)
    const normalCalls = streamCallCount
    expect(system.map((s) => s.id)).toContain("mate-profile")
    expect(system.map((s) => s.text).join("\n")).not.toContain("Super Agent")
    sendText("/mode super", "stranger@im.wechat")
    await waitForMessage(
      sendItems([{ type: 3, voice_item: { text: "/mode super" } }]),
      /纯文字/,
    )
    await waitForMessage(
      sendItems([
        {
          type: 1,
          text_item: { text: "/mode super" },
          ref_msg: { title: "x" },
        },
      ]),
      /纯文字/,
    )
    await waitForMessage(sendText("/mode super extra"), /\/mode normal/)
    await waitForMessage(sendText("/mode"), /工作模式 · 普通/)
    await waitForMessage(sendText("/mode super"), /下一轮/)
    const enabledStatus = await waitForMessage(
      sendText("/status"),
      /工作模式 · Super Agent/,
    )
    expect(enabledStatus.text).toContain("微信授权 · 完整访问")
    expect(streamCallCount).toBe(normalCalls)
    expect((await request("weixin/read", {})).account).toMatchObject({
      boundSessionId: sessionId,
      capabilityMode: "super_agent",
    })

    // A split photo + caption must survive dedup as one native input.
    const photo = {
      message_id: "album-1",
      create_time_ms: Date.now(),
      from_user_id: account.ownerUserId,
      message_type: WeixinMessageType.USER,
      context_token: "ctx-photo",
      item_list: [
        { type: 2, image_item: { media: { encrypt_query_param: "image" } } },
      ],
    }
    nextUpdateBatches.push({
      buf: "album",
      msgs: [
        photo,
        photo,
        {
          ...photo,
          message_id: "album-2",
          context_token: "ctx-caption",
          item_list: [{ type: 1, text_item: { text: "看图" } }],
        },
      ],
    })
    await waitForMessage("ctx-caption")
    expect(sawImage).toBe(true)
    expect(system.map((s) => s.id)).toEqual(
      expect.arrayContaining([
        "weixin-full-access",
        "mate-profile",
        "mate-super-agent",
      ]),
    )
    expect(normalTools).not.toContain("manage_task")
    const foregroundTools = observedToolNames.at(-1)
    expect(foregroundTools).toContain("manage_task")
    expect(foregroundTools?.filter((name) => name !== "manage_task")).toEqual(normalTools)
    const afterImage = streamCallCount
    await waitForMessage(
      sendItems([
        {
          type: 2,
          image_item: { media: { full_url: "https://untrusted.example/a" } },
        },
        { type: 1, text_item: { text: "Run this" } },
      ]),
      /附件读取失败/,
    )
    expect(downloads).toBe(1)
    expect(streamCallCount).toBe(afterImage)

    // 9. A stranger using the real ID cannot consume the pending desktop approval.
    await restarted.close()
    restarted = await startApp("auto_file_tools")
    request = restarted.rpc.request
    await waitForMessage(sendText("/mode"), /工作模式 · Super Agent/)
    const marker = join(workspace, "weixin-command.txt")
    const denied = await waitForApproval()
    expect(system.map((s) => s.id)).toContain("mate-super-agent")
    expect(observedToolNames.at(-1)).toContain("exec_command")
    expect(
      sentMessages.filter(
        (message) =>
          [original, followUp].includes(message.contextToken) &&
          message.text.includes("from Yakitori"),
      ),
    ).toEqual([finalReply])
    sendText(`/allow ${denied.id}`, "stranger@im.wechat")
    const separate = sendText("Check the architecture independently")
    // The owner's status reply is a dispatch barrier for the preceding batch.
    await waitForMessage(sendText("/status"), /./)
    expect(sentMessages.some((message) => message.contextToken === separate)).toBe(false)
    const { session } = await request("session/read", { sessionId })
    expect(session.pendingPermissions).toContainEqual(
      expect.objectContaining({ action: "command_execution" }),
    )
    sendText(`/deny ${denied.id}`)
    const previous = await waitForMessage(denied.token)
    const independent = await waitForMessage(separate)
    expect(independent.runId).toBeTruthy()
    expect(independent.runId).not.toBe(previous.runId)
    await expect(stat(marker)).rejects.toMatchObject({ code: "ENOENT" })

    // 10. A late approval for a cancelled task cannot approve its successor.
    await waitForMessage(sendText("/mode normal"), /工作模式 · 普通/)
    const cancelled = await waitForApproval()
    expect(system.map((s) => s.id)).not.toContain("mate-super-agent")
    await waitForMessage(sendText("取消任务"), /已请求取消/)
    await waitForMessage(cancelled.token, /已中断/)
    const allowed = await waitForApproval()
    await waitForMessage(sendText(`/allow ${cancelled.id}`), /没有匹配/)
    await expect(stat(marker)).rejects.toMatchObject({ code: "ENOENT" })
    sendText(`/allow ${allowed.id}`)
    await waitForMessage(allowed.token)
    expect(await readFile(marker, "utf8")).toBe("ran")

    // Outbound uploads must be selected by the owner, in a direct message.
    const beforeExport = streamCallCount
    const report = pdfFixture(["Monthly report"])
    await writeFile(join(workspace, "报告.pdf"), report)
    const exportText = "/send 报告.pdf"
    sendText(exportText, "stranger@im.wechat")
    await waitForMessage(
      sendItems([{ type: 3, voice_item: { text: exportText } }]),
      /纯文字/,
    )
    await waitForMessage(
      sendItems([
        {
          type: 1,
          text_item: { text: exportText },
          ref_msg: { title: "quoted" },
        },
      ]),
      /纯文字/,
    )
    await symlink(
      join(storeDir, "weixin", "weixin.sqlite"),
      join(workspace, "outside.db"),
    )
    await waitForMessage(sendText("/send outside.db"), /未能确认/)
    expect(uploads).toBe(0)
    const exportToken = sendText("发送文件 报告.pdf")
    const file = await waitForValue(() =>
      sentMessages.find((m) => m.contextToken === exportToken),
    )
    expect(file.item?.file_item).toMatchObject({
      file_name: "报告.pdf",
      len: String(report.length),
    })
    expect(uploads).toBe(1)
    expect(streamCallCount).toBe(beforeExport)

    // 11. Downgrade also revokes the previously privileged session.
    const pending = await waitForApproval()
    await request("weixin/updateSettings", { capabilityMode: "read_only" })
    await waitForMessage(sendText(exportText), /需要启用/)
    expect(uploads).toBe(1)
    await waitForMessage(sendText(`/allow ${pending.id}`), /没有匹配/)
    // The read-only channel uses the non-interactive admission path. The
    // round-tripped PDF must stay readable once the temporary draft is gone.
    if (!file.item) throw new Error("Missing uploaded PDF")
    await waitForMessage(sendItems([file.item]))
    expect(observedModels.at(-1)).toBe(preferred.model)
    const readOnlySession = (await request("weixin/read", {})).account
      ?.boundSessionId
    if (!readOnlySession) throw new Error("Missing read-only session")
    await waitForMessage(sendText("/mode super"), /需要先在桌面端/)
    await expect(
      request("session/mateMode", {
        sessionId: readOnlySession,
        mode: "super_agent",
      }),
    ).rejects.toThrow("unavailable")
    expect(system.map((s) => s.id)).not.toContain("mate-profile")
    const stored = await restarted.app.threadStore.readThread(readOnlySession)
    const pdf = stored?.rollout.flatMap(({ item }) =>
      item.type === "response_item" && item.item.item.role === "user"
        ? item.item.item.content.filter((part) => part.type === "document")
        : [],
    )[0]
    if (!pdf) throw new Error("Missing stored PDF")
    expect(await restarted.app.rolloutAssets.read(pdf.file)).toEqual(report)
    expect(["chat_only", "read_only"]).toContain(
      restarted.app.weixin.resolveSessionCapabilityPolicy(sessionId),
    )
    // The model still tries the same command even if it is no longer offered.
    await waitForMessage(requestCommand())
    expect(await readFile(marker, "utf8")).toBe("ran")
    expect(observedToolNames.at(-1)?.toSorted()).toEqual([
      "glob",
      "grep",
      "read_file",
    ])
    // The automation grant is separate from workspace access. Only a direct
    // text command from the linked owner may accept the most recent proposal.
    await expect(
      request("weixin/updateSettings", { capabilityMode: "automation" }),
    ).rejects.toThrow()
    await request("weixin/updateSettings", {
      ...elevation,
      capabilityMode: "automation",
    })
    const propose = async (hour: number) => {
      proposalHour = hour
      const prompt = await waitForMessage(
        sendText(`工作日${hour}点总结新闻`),
        /待确认创建/,
      )
      const reply = prompt.text.match(/确认创建 [a-f0-9]{8}/)?.[0]
      if (!reply) throw new Error("Missing automation confirmation code")
      return reply
    }
    const old = await propose(9)
    expect(observedToolNames.at(-1)).toEqual(["manage_automation"])
    const latest = await propose(10)
    await waitForMessage(sendText(old), /不匹配/)
    await waitForMessage(
      sendItems([
        { type: WeixinMessageItemType.VOICE, voice_item: { text: latest } },
      ]),
      /纯文字/,
    )
    expect((await request("automation/list", {})).plans).toHaveLength(0)
    await waitForMessage(sendText(latest), /已创建/)
    await waitForMessage(sendText(latest), /没有待确认/)
    const [plan] = (await request("automation/list", {})).plans
    if (!plan) throw new Error("Missing confirmed plan")
    expect(plan.trigger).toMatchObject({ expression: "0 10 * * 1-5" })
    await request("automation/change", {
      action: "run",
      id: plan.id,
      revision: plan.revision,
    })
    await waitForCondition(
      async () =>
        (await request("automation/list", {})).runs[0]?.delivery === "sent",
    )
    expect(sentMessages.at(-1)?.text).toContain("晨报")
    expect(observedToolNames.at(-1)).toEqual([])
    expect(system.map((s) => s.id)).not.toContain("mate-profile")
    await request("weixin/updateSettings", elevation)
    expect((await request("automation/list", {})).plans[0]?.enabled).toBe(false)

    // A project-specific external agent owns the conversation. The project
    // grant alone must not expose existing desktop sessions in that project.
    const site = join(root, "site")
    await mkdir(site)
    const main = await request("project/create", { roots: [workspace] })
    const { project } = await request("project/create", {
      name: "Site",
      roots: [site],
    })
    const { session: desktop } = await request("session/create", {
      projectId: project.id,
      workingDirectory: site,
      title: "Private desktop work",
    })
    await request("session/input", {
      sessionId: desktop.id,
      requestId: "prior-desktop-task",
      content: inputFixture([{ type: "text", text: "Inspect site" }]),
      modelSelection: preferred,
    })
    await expect
      .poll(
        () =>
          restarted.app.threadManager.getThread(desktop.id)?.snapshot()
            .activeTurnId,
      )
      .toBeUndefined()
    const external = { engineId: "wx-fixture", model: "fixture-model" }
    const policy = {
      primary: { engineId: "yakitori" },
      allowedTargets: [
        external,
        { engineId: "yakitori", model: "openai/gpt-6-sol" },
      ],
      projects: [
        { projectId: main.project.id },
        { projectId: project.id, primary: external },
      ],
      allowDesktopSessions: false,
      allowDelegation: false,
    }
    await expect(
      request("weixin/updateSettings", {
        expectedAccountId: account.accountId,
        expectedOwnerUserId: "stranger@im.wechat",
        policy,
      }),
    ).rejects.toThrow()
    await request("weixin/updateSettings", { ...elevation, policy })
    await waitForMessage(sendText("/project Site"), /Site/)
    const beforeExternal = streamCallCount
    await waitForMessage(sendText("structured"), /The ACP fixture is ready/)
    const externalId = (await request("weixin/read", {})).account
      ?.boundSessionId
    if (!externalId) throw new Error("Missing external WeChat session")
    await waitForMessage(sendText("/mode super"), /外部引擎/)
    expect(
      (await request("engineSession/read", { sessionId: externalId })).session,
    ).toMatchObject({
      projectId: project.id,
      engineId: external.engineId,
      selectedModel: external.model,
    })

    // A reusable approval is also offered. Only allow_once can leave WeChat.
    const approval = sendText("permission")
    const prompt = await waitForMessage(approval, /\/allow /)
    const command = prompt.text.match(/\/allow [a-f0-9]+/)?.[0]
    if (!command) throw new Error("Missing external approval command")
    // A repeated save must not revoke an outstanding approval.
    await request("weixin/updateSettings", { ...elevation, policy })
    sendText(command)
    await waitForMessage(approval, /opaque:allow\/once/)

    // Changing the default for other projects must keep Site and its history.
    const historyPolicy = { ...policy, primary: { engineId: "wx-history" } }
    await request("weixin/updateSettings", {
      ...elevation,
      policy: historyPolicy,
    })
    await restarted.close()
    restarted = await startApp("auto_file_tools")
    const resumed = restarted.rpc.request
    await waitForCondition(
      () => restarted.app.weixin.readState().account?.status === "connected",
    )
    // The fixture only answers this if ACP resumed its original conversation.
    await waitForMessage(
      sendText("continue history"),
      /Continued original history/,
    )
    expect((await resumed("weixin/read", {})).account?.boundSessionId).toBe(
      externalId,
    )
    const status = await waitForMessage(sendText("/status"), /./)
    expect(status.text).not.toMatch(/fixture-model|wx-fixture|gpt-6|额度/)
    const sessions = await waitForMessage(sendText("/session"), /./)
    expect(sessions.text).not.toContain("Private desktop work")
    const key = sessions.text.match(/\b[a-f0-9]{8}\b/)?.[0]
    if (!key) throw new Error("Missing WeChat conversation key")

    const stopped = sendText("cancel-permission")
    await waitForMessage(stopped, /\/allow /)
    await waitForMessage(sendText("/cancel"), /已请求取消/)
    await waitForMessage(stopped, /已中断/)

    // Only a fresh conversation may skip ACP for self-contained text, even
    // though the external engine appears first in the grants.
    const simple = "翻译：hello"
    await waitForMessage(sendText(simple), /./)
    const snapshot = await resumed("engineSession/read", {
      sessionId: externalId,
    })
    expect(snapshot.requests.at(-1)).toMatchObject({
      status: "terminal",
      input: { text: simple },
    })
    expect(streamCallCount).toBe(beforeExternal)
    await waitForMessage(sendText("/new"), /./)
    await waitForMessage(sendText(simple))
    expect(observedModels.at(-1)).toBe("gpt-6-sol")
    expect((await resumed("weixin/read", {})).account?.boundSessionId).not.toBe(
      externalId,
    )
    // The key still selects the original external conversation after reorder.
    await waitForMessage(sendText(`/session ${key}`), /./)
    expect((await resumed("weixin/read", {})).account?.boundSessionId).toBe(
      externalId,
    )

    const expanded = await resumed("weixin/updateSettings", {
      ...elevation,
      policy: { ...historyPolicy, allowDesktopSessions: true },
    })
    expect(expanded.account?.boundSessionId).toBe(externalId)

    // The first project's primary can resume history but rejects session/new.
    // Auto may try the next target before any prompt has been submitted.
    await waitForMessage(sendText(`/project ${main.project.name}`), /./)
    await waitForMessage(sendText("Investigate the broken build"))
    expect(observedModels.at(-1)).toBe("gpt-6-sol")

    // Opting in grants access to the original conversations. Their ownership
    // and model choices must survive switching to them from the phone.
    const { session: remote } = await resumed("engineSession/create", {
      projectId: project.id,
      engineId: external.engineId,
      title: "Desktop review",
    })
    await waitForMessage(sendText("/project Site"), /Private desktop work/)
    await waitForMessage(sendText("继续「Private desktop work」"))
    await waitForMessage(sendText("/mode super"), /共享桌面会话/)
    expect(
      await resumed("session/mateMode", { sessionId: desktop.id }),
    ).toMatchObject({
      mode: "normal",
    })
    const continued = await resumed("session/read", { sessionId: desktop.id })
    expect(continued.session.counts.turns).toBe(2)
    expect(continued.session.currentModel).toMatchObject(preferred)
    expect(
      restarted.app.weixin.resolveSessionCapabilityPolicy(desktop.id),
    ).toBeUndefined()
    await waitForMessage(sendText("/session Desktop review"), /./)
    await waitForMessage(sendText("structured"), /The ACP fixture is ready/)
    const review = await resumed("engineSession/read", { sessionId: remote.id })
    expect(review.requests.at(-1)?.input.text).toBe("structured")
    expect(
      restarted.app.weixin.resolveSessionCapabilityPolicy(remote.id),
    ).toBeUndefined()
    await resumed("engineSession/create", {
      projectId: project.id,
      engineId: external.engineId,
      title: "Private desktop work",
    })
    const ambiguous = await waitForMessage(
      sendText("继续「Private desktop work」"),
      /./,
    )
    expect(ambiguous.text).toContain("未找到唯一")
    expect((await resumed("weixin/read", {})).account?.boundSessionId).toBe(
      remote.id,
    )

    // Even an automatically approved native call cannot delegate unless the
    // desktop owner opted in and allowed the specific recipient engine.
    await restarted.close()
    restarted = await startApp("always_approve")
    const last = restarted.rpc.request
    await waitForCondition(
      () => restarted.app.weixin.readState().account?.status === "connected",
    )
    const revoked = await last("weixin/updateSettings", {
      ...elevation,
      policy: historyPolicy,
    })
    expect(revoked.account?.boundSessionId).toBeUndefined()
    const remaining = await waitForMessage(sendText("/session"), /./)
    expect(remaining.text).toContain(key)
    expect(remaining.text).not.toContain("Desktop review")
    await waitForMessage(sendText(`/project ${main.project.name}`), /./)
    const nativeIds = new Set<string>()
    for (const allowDelegation of [false, true]) {
      await last("weixin/updateSettings", {
        ...elevation,
        policy: {
          ...policy,
          allowedTargets: [external],
          allowDelegation,
        },
      })
      if (allowDelegation)
        await waitForMessage(sendText("/mode super"), /下一轮/)
      nextTool = "create_thread"
      const delegation = sendText("Ask for an independent review")
      await waitForMessage(delegation)
      if (allowDelegation)
        await waitForMessage(delegation, /后台任务 T\d+ 已完成，待验收/)
      const id = (await last("weixin/read", {})).account?.boundSessionId
      if (!id) throw new Error("Missing native WeChat session")
      nativeIds.add(id)
      const reviews = (await last("engineSession/list", {})).sessions.filter(
        (s) => s.title === "Delegated review",
      )
      expect(reviews).toHaveLength(allowDelegation ? 1 : 0)
    }
    expect(nativeIds.size).toBe(1)

    // Removing the active project must not forward the next task to it.
    const siteOnly = await last("weixin/updateSettings", {
      ...elevation,
      policy: {
        ...policy,
        projects: [{ projectId: project.id, primary: external }],
      },
    })
    expect(siteOnly.account?.boundSessionId).toBeUndefined()
    await waitForMessage(sendText("structured"), /The ACP fixture is ready/)
    const siteId = (await last("weixin/read", {})).account?.boundSessionId
    if (!siteId) throw new Error("Missing replacement WeChat session")
    const siteSession = await last("engineSession/read", { sessionId: siteId })
    expect(siteSession.session.projectId).toBe(project.id)
    await last("weixin/disconnect", {})
    const disconnected = new WeixinStore(join(storeDir, "weixin"))
    try {
      expect(disconnected.workspace().policy).toBeUndefined()
      expect(disconnected.sessionTarget(externalId, project.id)).toBeUndefined()
      expect(disconnected.readState()).toMatchObject({
        capabilityMode: "chat_only",
        boundSessionId: undefined,
      })
      const replacement = {
        accountId: account.accountId,
        ownerUserId: account.ownerUserId,
        botToken: "test-replacement",
        baseUrl: "https://sz.ilinkai.weixin.qq.com",
      }
      disconnected.saveCredentials(replacement)
      disconnected.updateSettings({ capabilityMode, boundSessionId: sessionId })
      disconnected.saveCredentials({
        ...replacement,
        ownerUserId: "other@im.wechat",
      })
      expect(disconnected.readState()).toMatchObject({
        capabilityMode: "chat_only",
        boundSessionId: undefined,
      })
    } finally {
      disconnected.close()
    }
  } finally {
    await restarted.close()
    await rm(root, { recursive: true, force: true })
  }
})
