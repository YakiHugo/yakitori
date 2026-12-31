// Classify the stored container, never the client-supplied MIME or extension.
// The composer must additionally decode actual frames from this same snapshot.
export function videoContainer(
  bytes: Buffer,
): "video/webm" | "video/quicktime" | "video/mp4" | undefined {
  if (bytes.length < 32) return
  if (
    bytes.readUInt32BE(0) === 0x1a45dfa3 &&
    bytes
      .subarray(4, 128)
      .includes(Buffer.from([0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d])) &&
    bytes.subarray(4, 256).includes(Buffer.from([0x18, 0x53, 0x80, 0x67]))
  )
    return "video/webm"
  if (bytes.toString("latin1", 4, 8) !== "ftyp") return
  const size = bytes.readUInt32BE(0)
  if (size < 16 || size % 4 || size + 8 > bytes.length) return
  const brand = bytes.toString("latin1", 8, 12)
  if (brand === "qt  ") return "video/quicktime"
  if (/^(isom|iso[2-9]|mp4[12]|avc1|M4V |dash|MSNV|F4V )$/.test(brand))
    return "video/mp4"
}
