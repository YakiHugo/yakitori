import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto"

const CDN_BASE = "https://novac2c.cdn.weixin.qq.com/c2c"
// Bound each whole transfer to Tencent's default CDN inactivity window.
const CDN_TIMEOUT_MS = 30_000

export type WeixinCdnMedia = Readonly<{
  encrypt_query_param?: string
  aes_key?: string
  encrypt_type?: number
  full_url?: string
}>

export type WeixinUploadUrl = Readonly<{
  ret?: number
  upload_param?: string
  upload_full_url?: string
}>

function cdnUrl(
  action: "upload" | "download",
  fullUrl: string | undefined,
  param: string | undefined,
  filekey?: string,
): string {
  if (fullUrl?.trim()) {
    const url = URL.parse(fullUrl)
    if (
      url?.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.port ||
      (url.hostname !== "cdn.weixin.qq.com" &&
        !url.hostname.endsWith(".cdn.weixin.qq.com"))
    ) {
      // The query string may itself authorize access to the media.
      throw new Error("Untrusted Weixin CDN URL.")
    }
    return url.href
  }
  if (!param) throw new Error(`Missing Weixin CDN ${action} URL.`)
  const url = new URL(`${CDN_BASE}/${action}`)
  url.searchParams.set("encrypted_query_param", param)
  if (filekey) url.searchParams.set("filekey", filekey)
  return url.href
}

function transferSignal(signal?: AbortSignal): AbortSignal {
  signal?.throwIfAborted()
  const deadline = AbortSignal.timeout(CDN_TIMEOUT_MS)
  return signal ? AbortSignal.any([signal, deadline]) : deadline
}

function downloadKey(
  media: WeixinCdnMedia,
  image: Readonly<{ aeskey?: string }> | undefined,
): Buffer | undefined {
  // Images can supply a separate hex key, or be sent in the clear. CDN
  // aes_key holds either raw bytes or their ASCII hex representation in base64.
  let hex = image?.aeskey
  if (!hex) {
    if (!media.aes_key && image) return undefined
    const key = Buffer.from(media.aes_key ?? "", "base64")
    if (key.length === 16) return key
    hex = key.toString("latin1")
  }
  if (!/^[0-9a-f]{32}$/i.test(hex)) {
    throw new Error("Missing or invalid Weixin media AES key.")
  }
  return Buffer.from(hex, "hex")
}

export async function downloadCdnMedia(params: {
  fetchFn: typeof fetch
  media: WeixinCdnMedia
  image: Readonly<{ aeskey?: string }> | undefined
  maxBytes: number
  signal: AbortSignal | undefined
}): Promise<Buffer> {
  const { media, maxBytes } = params
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new RangeError("Weixin media maxBytes must be a positive integer.")
  }
  const url = cdnUrl("download", media.full_url, media.encrypt_query_param)
  const key = downloadKey(media, params.image)
  const signal = transferSignal(params.signal)
  const response = await params.fetchFn(url, {
    method: "GET",
    credentials: "omit",
    redirect: "error",
    signal,
  })
  if (response.status !== 200 || !response.body) {
    void response.body?.cancel().catch(() => {})
    throw new Error(`Weixin CDN download failed (HTTP ${response.status}).`)
  }

  // PKCS#7 adds a full block when the plaintext ends on a block boundary.
  const wireLimit = key ? maxBytes + 16 - (maxBytes % 16) : maxBytes
  const decipher = key ? createDecipheriv("aes-128-ecb", key, null) : undefined
  const reader = response.body.getReader()
  const cancel = () => void reader.cancel().catch(() => {})
  signal.addEventListener("abort", cancel, { once: true })
  try {
    signal.throwIfAborted()
    const tooLarge = new Error("Weixin media exceeds the download size limit.")
    if (Number(response.headers.get("content-length")) > wireLimit)
      throw tooLarge
    const chunks: Uint8Array[] = []
    let received = 0
    for (;;) {
      const { value, done } = await reader.read()
      signal.throwIfAborted()
      if (done) break
      received += value.byteLength
      if (received > wireLimit) throw tooLarge
      if (value.byteLength)
        chunks.push(decipher ? decipher.update(value) : value)
    }
    if (decipher) chunks.push(decipher.final())
    const bytes = Buffer.concat(chunks)
    if (bytes.length > maxBytes) throw tooLarge
    return bytes
  } finally {
    signal.removeEventListener("abort", cancel)
    cancel()
    reader.releaseLock()
  }
}

export async function uploadCdnMedia(params: {
  fetchFn: typeof fetch
  bytes: Buffer
  signal: AbortSignal | undefined
  getUploadUrl: (metadata: Record<string, unknown>) => Promise<WeixinUploadUrl>
}): Promise<{ media: WeixinCdnMedia; ciphertextSize: number }> {
  params.signal?.throwIfAborted()
  const { bytes } = params
  const filekey = randomBytes(16).toString("hex")
  const key = randomBytes(16)
  // AES-128-ECB/PKCS#7 and the plaintext MD5 are required by iLink.
  const cipher = createCipheriv("aes-128-ecb", key, null)
  const ciphertext = Buffer.concat([cipher.update(bytes), cipher.final()])
  const ticket = await params.getUploadUrl({
    filekey,
    rawsize: bytes.length,
    rawfilemd5: createHash("md5").update(bytes).digest("hex"),
    filesize: ciphertext.length,
    no_need_thumb: true,
    aeskey: key.toString("hex"),
  })
  if (ticket.ret !== undefined && ticket.ret !== 0) {
    throw new Error(`Weixin getUploadUrl failed (ret=${ticket.ret}).`)
  }
  const url = cdnUrl(
    "upload",
    ticket.upload_full_url,
    ticket.upload_param,
    filekey,
  )
  const signal = transferSignal(params.signal)
  const response = await params.fetchFn(url, {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream" },
    credentials: "omit",
    redirect: "error",
    body: ciphertext,
    signal,
  })
  void response.body?.cancel().catch(() => {})
  signal.throwIfAborted()
  if (response.status !== 200) {
    throw new Error(`Weixin CDN upload failed (HTTP ${response.status}).`)
  }
  const downloadParam = response.headers.get("x-encrypted-param")
  if (!downloadParam)
    throw new Error("Weixin CDN upload missing x-encrypted-param.")
  return {
    ciphertextSize: ciphertext.length,
    media: {
      encrypt_query_param: downloadParam,
      aes_key: Buffer.from(key.toString("hex")).toString("base64"),
      encrypt_type: 1,
    },
  }
}
