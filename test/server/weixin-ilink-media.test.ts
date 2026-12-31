import { createDecipheriv } from "node:crypto"
import { expect, it } from "vitest"
import {
  createILinkClient,
  type WeixinMessageItem,
} from "../../src/server/weixin/ilink-client.ts"

const destination = {
  baseUrl: "https://ilinkai.weixin.qq.com",
  token: "fixture-bot-token",
  toUserId: "fixture-recipient",
}
const cdn = "https://novac2c.cdn.weixin.qq.com/c2c"
const bytes = Buffer.from("0123456789ABCDEF")

it("sends one text or structured progress item per request under the same run", async () => {
  const requests: Request[] = []
  const client = createILinkClient({
    fetchFn: async (url, init) => {
      requests.push(new Request(url, init))
      return Response.json({ ret: 0 })
    },
  })
  const params = {
    ...destination,
    contextToken: "context",
    clientId: "client",
    runId: "run",
  }
  const tool = { tool_name: "search", tool_call_id: "tool-1" }
  const start = { type: 11, tool_call_start_item: tool }
  const result = {
    type: 12,
    tool_call_result_item: { ...tool, status: "success" },
  }
  await client.sendMessage({ ...params, item: start })
  await client.sendMessage({ ...params, item: result })
  await client.sendMessage({ ...params, text: "Done" })
  await expect(client.sendMessage(params)).rejects.toThrow(/exactly one/)
  await expect(
    client.sendMessage({ ...params, text: "Done", item: result }),
  ).rejects.toThrow(/exactly one/)
  expect(await Promise.all(requests.map((req) => req.json()))).toMatchObject(
    [start, result, { type: 1, text_item: { text: "Done" } }].map((item) => ({
      msg: { run_id: "run", context_token: "context", item_list: [item] },
    })),
  )
})

it.each([
  ["image", 1],
  ["video", 2],
  ["file", 3],
] as const)("uploads encrypted %s bytes without forwarding bot credentials to the CDN", async (kind, mediaType) => {
  const requests: Request[] = []
  const fullUrl = `${cdn}/upload?signed=1`
  const client = createILinkClient({
    fetchFn: async (url, init) => {
      requests.push(new Request(url, init))
      if (String(url) === `${destination.baseUrl}/ilink/bot/getuploadurl`) {
        return Response.json({
          upload_param: "up+/=",
          upload_full_url: kind === "video" ? fullUrl : undefined,
        })
      }
      return new Response(null, { headers: { "x-encrypted-param": "down" } })
    },
  })
  const fileName = "测试.txt"
  const item = await client.uploadMedia({
    ...destination,
    kind,
    fileName,
    bytes,
  })
  const [api, upload] = requests
  if (!api || !upload) throw new Error("Missing upload requests.")
  expect(api.headers.get("authorization")).toBe("Bearer fixture-bot-token")
  const ticket = (await api.json()) as { aeskey: string; filekey: string }
  expect(ticket).toMatchObject({
    filekey: expect.stringMatching(/^[a-f0-9]{32}$/),
    aeskey: expect.stringMatching(/^[a-f0-9]{32}$/),
    media_type: mediaType,
    to_user_id: destination.toUserId,
    rawsize: 16,
    rawfilemd5: "e43df9b5a46b755ea8f1b4dd08265544",
    filesize: 32,
    no_need_thumb: true,
    base_info: { channel_version: expect.any(String) },
  })
  expect(upload.url).toBe(
    kind === "video"
      ? fullUrl
      : `${cdn}/upload?encrypted_query_param=up%2B%2F%3D&filekey=${ticket.filekey}`,
  )
  expect(upload.method).toBe("POST")
  expect(upload.redirect).toBe("error")
  expect(upload.credentials).toBe("omit")
  expect([...upload.headers]).toEqual([
    ["content-type", "application/octet-stream"],
  ])
  const key = Buffer.from(ticket.aeskey, "hex")
  const decipher = createDecipheriv("aes-128-ecb", key, null)
  const ciphertext = Buffer.from(await upload.arrayBuffer())
  expect(
    Buffer.concat([decipher.update(ciphertext), decipher.final()]),
  ).toEqual(bytes)
  const media = {
    encrypt_query_param: "down",
    aes_key: Buffer.from(ticket.aeskey).toString("base64"),
    encrypt_type: 1,
  }
  expect(item).toEqual(
    {
      image: { type: 2, image_item: { media, mid_size: 32 } },
      video: { type: 5, video_item: { media, video_size: 32 } },
      file: { type: 4, file_item: { media, file_name: fileName, len: "16" } },
    }[kind],
  )
})

it("resolves signed and fallback CDN URLs and both AES encodings with image key precedence", async () => {
  const requests: Request[] = []
  const client = createILinkClient({
    fetchFn: async (url, init) => {
      requests.push(new Request(url, init))
      return new Response(
        Buffer.from("D6+MxJ/CNhMmFXEHKGD54gBlfqFAZVpEeCdHcF1CL60=", "base64"),
      )
    },
  })
  const media = {
    encrypt_query_param: "key+/=",
    aes_key: "ABEiM0RVZneImaq7zN3u/w==",
  }
  const full_url = `${cdn}/download?signed=1`
  const items: WeixinMessageItem[] = [
    {
      type: 2,
      image_item: {
        aeskey: "00112233445566778899aabbccddeeff",
        media: { ...media, full_url, aes_key: "invalid" },
      },
    },
    { type: 4, file_item: { media } },
    {
      type: 5,
      video_item: {
        media: {
          ...media,
          aes_key: "MDAxMTIyMzM0NDU1NjY3Nzg4OTlhYWJiY2NkZGVlZmY=",
        },
      },
    },
  ]
  for (const item of items) {
    expect(await client.downloadMedia({ item, maxBytes: 16 })).toEqual(bytes)
  }
  const fallback = `${cdn}/download?encrypted_query_param=key%2B%2F%3D`
  expect(requests.map((req) => req.url)).toEqual([full_url, fallback, fallback])
  for (const request of requests) {
    expect(request.redirect).toBe("error")
    expect(request.credentials).toBe("omit")
    expect(request.headers.has("authorization")).toBe(false)
  }
})

it("rejects unsafe signed destinations before transfer even with a fallback", async () => {
  const urls: string[] = []
  const client = createILinkClient({
    fetchFn: async (url) => {
      urls.push(String(url))
      return Response.json({
        upload_full_url: "https://127.0.0.1/private",
        upload_param: "fallback",
      })
    },
  })
  for (const full_url of [
    "http://novac2c.cdn.weixin.qq.com/private",
    "https://user@novac2c.cdn.weixin.qq.com/private",
    "https://novac2c.cdn.weixin.qq.com.example.org/private",
  ]) {
    const media = { full_url, encrypt_query_param: "fallback" }
    const item = { type: 2, image_item: { media } }
    await expect(client.downloadMedia({ item, maxBytes: 10 })).rejects.toThrow(
      /Untrusted/,
    )
  }
  await expect(
    client.uploadMedia({
      ...destination,
      kind: "file",
      fileName: "test",
      bytes,
    }),
  ).rejects.toThrow(/Untrusted/)
  expect(urls).toEqual([`${destination.baseUrl}/ilink/bot/getuploadurl`])
})

it("rejects decrypted overflow even when padding makes the wire size fit", async () => {
  // These 17 plaintext bytes occupy the same two blocks as a 16-byte file.
  const client = createILinkClient({
    fetchFn: async () =>
      new Response(
        Buffer.from("D6+MxJ/CNhMmFXEHKGD54p16F7TnaUCdC2H/sqieBQQ=", "base64"),
      ),
  })
  const media = {
    encrypt_query_param: "file",
    aes_key: "ABEiM0RVZneImaq7zN3u/w==",
  }
  const item = { type: 4, file_item: { media, len: "16" } }
  await expect(client.downloadMedia({ item, maxBytes: 16 })).rejects.toThrow(
    /size limit/,
  )
})

it("stops reading unbounded plain images on overflow or cancellation", async () => {
  const item = {
    type: 2,
    image_item: { media: { encrypt_query_param: "plain" } },
  }
  for (const overflow of [true, false]) {
    const controller = new AbortController()
    const reading = Promise.withResolvers<void>()
    let cancelled = false
    const client = createILinkClient({
      fetchFn: async () =>
        new Response(
          new ReadableStream({
            start(stream) {
              stream.enqueue(bytes)
            },
            pull(stream) {
              reading.resolve()
              if (overflow) stream.enqueue(bytes)
            },
            cancel() {
              cancelled = true
            },
          }),
        ),
    })
    const result = client.downloadMedia({
      item,
      maxBytes: 16,
      signal: controller.signal,
    })
    await reading.promise
    if (!overflow) controller.abort()
    await expect(result).rejects.toThrow(overflow ? /size limit/ : /abort/i)
    expect(cancelled).toBe(true)
  }
})
