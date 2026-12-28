import { mkdir, mkdtemp, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"
import { encodeQrMatrix } from "../../src/gui/lib/qr-encoder.ts"
import type { StreamFn } from "../../src/runtime/index.ts"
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
  WeixinMessageItemType,
  WeixinMessageType,
} from "../../src/server/weixin/ilink-client.ts"
import { WeixinStore } from "../../src/server/weixin/weixin-store.ts"
import { createRpcTestClient } from "../support/rpc-test-client.ts"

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

it("handles QR+PIN login, owner isolation, strict capability policy, dedup, commands, and restart recovery", async () => {
  const root = await mkdtemp(join(tmpdir(), "yakitori-weixin-"))
  const workspace = join(root, "workspace")
  await mkdir(workspace)

  const observedToolNames: string[][] = []
  let streamCallCount = 0
  const mockStream: StreamFn = async function* (request) {
    streamCallCount += 1
    observedToolNames.push((request.tools ?? []).map((t) => t.name))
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

  const fakeFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    const path = url.pathname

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
        return new Response(
          JSON.stringify({ status: "need_verifycode" }),
          { status: 200 },
        )
      }
      receivedPin = url.searchParams.get("verify_code") ?? undefined
      if (receivedPin !== "4829") {
        return new Response(
          JSON.stringify({ status: "need_verifycode" }),
          { status: 200 },
        )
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

    if (path === "/ilink/bot/msg/notifystart" || path === "/ilink/bot/msg/notifystop") {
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
          item_list?: Array<{ text_item?: { text?: string } }>
        }
      }
      sentMessages.push({
        toUserId: body.msg?.to_user_id ?? "",
        text: body.msg?.item_list?.[0]?.text_item?.text ?? "",
        contextToken: body.msg?.context_token ?? "",
        clientId: body.msg?.client_id ?? "",
      })
      return new Response(
        '{"ret":0,"message_id":9007199254740999}',
        { status: 200 },
      )
    }

    if (path === "/ilink/bot/getupdates") {
      if (allowPollStaleToken) {
        allowPollStaleToken = false
        return new Response(
          JSON.stringify({ errcode: STALE_TOKEN_ERRCODE, errmsg: "stale token" }),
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
      return new Response(
        JSON.stringify({ ret: 0, msgs: [] }),
        { status: 200 },
      )
    }

    return new Response("Not found", { status: 404 })
  }

  const storeDir = join(root, "store")
  const app1 = await createYakitoriApplication({
    rootDir: storeDir,
    workspace,
    userConfigPath: join(root, "config.toml"),
    approvalPolicy: "always_approve",
    provider: "faux",
    model: "faux-model",
    stream: mockStream,
    weixin: {
      fetchFn: fakeFetch,
      pollRetryDelayMs: 50,
      pollBackoffDelayMs: 100,
    },
  })

  const server = app1.createHttpServer()
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("Missing port")
  const rpc = await createRpcTestClient(`http://127.0.0.1:${address.port}`)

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
            { type: WeixinMessageItemType.TEXT, text_item: { text: "rm -rf /" } },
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

    // 4. Slash commands (/status and /new) work without invoking the model.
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
            { type: WeixinMessageItemType.TEXT, text_item: { text: "/status" } },
          ],
        },
      ],
    })
    await waitForCondition(() => sentMessages.length >= 3)
    expect(sentMessages[2]?.text).toContain("Mode: read_only")
    expect(streamCallCount).toBe(callsBeforeCommands)

    // 5. Stale token (-14) pauses the channel.
    allowPollStaleToken = true
    await waitForCondition(async () => {
      const current = await rpc.request("weixin/read", {})
      return current.account?.status === "paused"
    })
  } finally {
    await rpc.close()
    await app1.beginDesktopShutdown()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await app1.close()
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
  const app2 = await createYakitoriApplication({
    rootDir: storeDir,
    workspace,
    userConfigPath: join(root, "config.toml"),
    approvalPolicy: "always_approve",
    provider: "faux",
    model: "faux-model",
    stream: mockStream,
    weixin: {
      fetchFn: fakeFetch,
      pollRetryDelayMs: 50,
      pollBackoffDelayMs: 100,
    },
  })
  try {
    await waitForCondition(() => app2.weixin.readState().account?.status === "connected")
    // Verify the interrupted record was NOT replayed to the model.
    expect(streamCallCount).toBe(callsBeforeRestart)
  } finally {
    await app2.close()
    await rm(root, { recursive: true, force: true })
  }
})
