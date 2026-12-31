// Minimal ISO/IEC 18004 QR Code encoder (Byte mode, Error Correction Level M,
// Versions 1–12, up to 287 UTF-8 bytes) for rendering scannable login QR codes
// as inline SVG with zero external runtime dependencies.

type VersionSpec = Readonly<{
  version: number
  totalCodewords: number
  ecPerBlock: number
  group1Blocks: number
  group1Data: number
  group2Blocks: number
  group2Data: number
  alignment: readonly number[]
}>

// ISO/IEC 18004 Table 9 — Error Correction Level M, Versions 1–12.
const VERSION_SPECS: readonly VersionSpec[] = [
  { version: 1, totalCodewords: 26, ecPerBlock: 10, group1Blocks: 1, group1Data: 16, group2Blocks: 0, group2Data: 0, alignment: [] },
  { version: 2, totalCodewords: 44, ecPerBlock: 16, group1Blocks: 1, group1Data: 28, group2Blocks: 0, group2Data: 0, alignment: [6, 18] },
  { version: 3, totalCodewords: 70, ecPerBlock: 26, group1Blocks: 1, group1Data: 44, group2Blocks: 0, group2Data: 0, alignment: [6, 22] },
  { version: 4, totalCodewords: 100, ecPerBlock: 18, group1Blocks: 2, group1Data: 32, group2Blocks: 0, group2Data: 0, alignment: [6, 26] },
  { version: 5, totalCodewords: 134, ecPerBlock: 24, group1Blocks: 2, group1Data: 43, group2Blocks: 0, group2Data: 0, alignment: [6, 30] },
  { version: 6, totalCodewords: 172, ecPerBlock: 16, group1Blocks: 4, group1Data: 27, group2Blocks: 0, group2Data: 0, alignment: [6, 34] },
  { version: 7, totalCodewords: 196, ecPerBlock: 18, group1Blocks: 4, group1Data: 31, group2Blocks: 0, group2Data: 0, alignment: [6, 22, 38] },
  { version: 8, totalCodewords: 242, ecPerBlock: 22, group1Blocks: 2, group1Data: 38, group2Blocks: 2, group2Data: 39, alignment: [6, 24, 42] },
  { version: 9, totalCodewords: 292, ecPerBlock: 22, group1Blocks: 3, group1Data: 36, group2Blocks: 2, group2Data: 37, alignment: [6, 26, 46] },
  { version: 10, totalCodewords: 346, ecPerBlock: 26, group1Blocks: 4, group1Data: 43, group2Blocks: 1, group2Data: 44, alignment: [6, 28, 50] },
  { version: 11, totalCodewords: 404, ecPerBlock: 30, group1Blocks: 1, group1Data: 50, group2Blocks: 4, group2Data: 51, alignment: [6, 30, 54] },
  { version: 12, totalCodewords: 466, ecPerBlock: 22, group1Blocks: 6, group1Data: 36, group2Blocks: 2, group2Data: 37, alignment: [6, 32, 58] },
]

// GF(256) tables with primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11d).
const GF_EXP = new Uint8Array(512)
const GF_LOG = new Uint8Array(256)
{
  let x = 1
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x
    GF_LOG[x] = i
    x <<= 1
    if (x & 0x100) x ^= 0x11d
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255] ?? 0
  }
}

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0
  return GF_EXP[(GF_LOG[a] ?? 0) + (GF_LOG[b] ?? 0)] ?? 0
}

function rsGenerator(degree: number): Uint8Array {
  let poly = new Uint8Array([1])
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1)
    const root = GF_EXP[i] ?? 1
    for (let j = 0; j < poly.length; j++) {
      next[j] = (next[j] ?? 0) ^ (poly[j] ?? 0)
      next[j + 1] = (next[j + 1] ?? 0) ^ gfMul(poly[j] ?? 0, root)
    }
    poly = next
  }
  return poly
}

function rsRemainder(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = rsGenerator(ecCount)
  const remainder = new Uint8Array(ecCount)
  for (const byte of data) {
    const factor = byte ^ (remainder[0] ?? 0)
    remainder.copyWithin(0, 1)
    remainder[ecCount - 1] = 0
    for (let j = 0; j < ecCount; j++) {
      remainder[j] = (remainder[j] ?? 0) ^ gfMul(gen[j + 1] ?? 0, factor)
    }
  }
  return remainder
}

function selectVersion(byteLength: number): VersionSpec {
  for (const spec of VERSION_SPECS) {
    const dataCapacity =
      spec.group1Blocks * spec.group1Data + spec.group2Blocks * spec.group2Data
    const charCountBits = spec.version <= 9 ? 8 : 16
    const overheadBits = 4 + charCountBits
    const neededBytes = Math.ceil((overheadBits + byteLength * 8) / 8)
    if (neededBytes <= dataCapacity) return spec
  }
  throw new Error(`QR payload too long (${byteLength} bytes).`)
}

function encodeDataCodewords(bytes: Uint8Array, spec: VersionSpec): Uint8Array {
  const dataCapacity =
    spec.group1Blocks * spec.group1Data + spec.group2Blocks * spec.group2Data
  const bits: number[] = []
  const pushBits = (value: number, count: number) => {
    for (let i = count - 1; i >= 0; i--) {
      bits.push((value >>> i) & 1)
    }
  }
  // Mode indicator 0100 (Byte mode)
  pushBits(0b0100, 4)
  pushBits(bytes.length, spec.version <= 9 ? 8 : 16)
  for (const byte of bytes) pushBits(byte, 8)
  // Terminator up to 4 zero bits
  const totalBits = dataCapacity * 8
  const terminator = Math.min(4, totalBits - bits.length)
  for (let i = 0; i < terminator; i++) bits.push(0)
  // Pad to byte boundary
  while (bits.length % 8 !== 0) bits.push(0)

  const out = new Uint8Array(dataCapacity)
  let byteIdx = 0
  for (let i = 0; i < bits.length; i += 8) {
    let val = 0
    for (let j = 0; j < 8; j++) val = (val << 1) | (bits[i + j] ?? 0)
    out[byteIdx++] = val
  }
  const padBytes = [0xec, 0x11]
  let padIdx = 0
  while (byteIdx < dataCapacity) {
    out[byteIdx++] = padBytes[padIdx++ % 2] ?? 0xec
  }
  return out
}

function interleaveBlocks(
  dataCodewords: Uint8Array,
  spec: VersionSpec,
): Uint8Array {
  const dataBlocks: Uint8Array[] = []
  const ecBlocks: Uint8Array[] = []
  let offset = 0
  for (let i = 0; i < spec.group1Blocks; i++) {
    const block = dataCodewords.slice(offset, offset + spec.group1Data)
    offset += spec.group1Data
    dataBlocks.push(block)
    ecBlocks.push(rsRemainder(block, spec.ecPerBlock))
  }
  for (let i = 0; i < spec.group2Blocks; i++) {
    const block = dataCodewords.slice(offset, offset + spec.group2Data)
    offset += spec.group2Data
    dataBlocks.push(block)
    ecBlocks.push(rsRemainder(block, spec.ecPerBlock))
  }

  const maxDataLen = Math.max(spec.group1Data, spec.group2Data)
  const result = new Uint8Array(spec.totalCodewords)
  let writeIdx = 0
  for (let i = 0; i < maxDataLen; i++) {
    for (const block of dataBlocks) {
      if (i < block.length) result[writeIdx++] = block[i] ?? 0
    }
  }
  for (let i = 0; i < spec.ecPerBlock; i++) {
    for (const block of ecBlocks) {
      if (i < block.length) result[writeIdx++] = block[i] ?? 0
    }
  }
  return result
}

function bchFormatBits(maskPattern: number): number {
  // EC Level M = 00 in format bits
  const data = (0b00 << 3) | (maskPattern & 0b111)
  let rem = data << 10
  for (let i = 14; i >= 10; i--) {
    if ((rem >>> i) & 1) rem ^= 0x537 << (i - 10)
  }
  return ((data << 10) | rem) ^ 0x5412
}

function bchVersionBits(version: number): number {
  let rem = version << 12
  for (let i = 17; i >= 12; i--) {
    if ((rem >>> i) & 1) rem ^= 0x1f25 << (i - 12)
  }
  return (version << 12) | rem
}

function maskMatches(mask: number, row: number, col: number): boolean {
  switch (mask) {
    case 0:
      return (row + col) % 2 === 0
    case 1:
      return row % 2 === 0
    case 2:
      return col % 3 === 0
    case 3:
      return (row + col) % 3 === 0
    case 4:
      return (Math.floor(row / 2) + Math.floor(col / 3)) % 2 === 0
    case 5:
      return ((row * col) % 2) + ((row * col) % 3) === 0
    case 6:
      return (((row * col) % 2) + ((row * col) % 3)) % 2 === 0
    default:
      return (((row + col) % 2) + ((row * col) % 3)) % 2 === 0
  }
}

function penaltyScore(modules: Uint8Array, size: number): number {
  const at = (r: number, c: number) => modules[r * size + c] ?? 0
  let score = 0

  // Rule 1: adjacent runs of 5+ same color in rows and columns
  for (let r = 0; r < size; r++) {
    let run = 1
    for (let c = 1; c < size; c++) {
      if (at(r, c) === at(r, c - 1)) {
        run++
      } else {
        if (run >= 5) score += 3 + (run - 5)
        run = 1
      }
    }
    if (run >= 5) score += 3 + (run - 5)
  }
  for (let c = 0; c < size; c++) {
    let run = 1
    for (let r = 1; r < size; r++) {
      if (at(r, c) === at(r - 1, c)) {
        run++
      } else {
        if (run >= 5) score += 3 + (run - 5)
        run = 1
      }
    }
    if (run >= 5) score += 3 + (run - 5)
  }

  // Rule 2: 2x2 blocks of same color
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = at(r, c)
      if (v === at(r, c + 1) && v === at(r + 1, c) && v === at(r + 1, c + 1)) {
        score += 3
      }
    }
  }

  // Rule 3: finder-like 1:1:3:1:1 patterns
  const matchFinder = (arr: number[]) => {
    const p1 = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0]
    const p2 = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1]
    for (let i = 0; i <= arr.length - 11; i++) {
      let m1 = true
      let m2 = true
      for (let j = 0; j < 11; j++) {
        if (arr[i + j] !== p1[j]) m1 = false
        if (arr[i + j] !== p2[j]) m2 = false
      }
      if (m1 || m2) score += 40
    }
  }
  for (let r = 0; r < size; r++) {
    const row: number[] = []
    for (let c = 0; c < size; c++) row.push(at(r, c))
    matchFinder(row)
  }
  for (let c = 0; c < size; c++) {
    const col: number[] = []
    for (let r = 0; r < size; r++) col.push(at(r, c))
    matchFinder(col)
  }

  // Rule 4: balance of dark modules
  let dark = 0
  for (let i = 0; i < modules.length; i++) dark += modules[i] ?? 0
  const percent = (dark * 100) / (size * size)
  const k = Math.floor(Math.abs(percent - 50) / 5)
  score += k * 10
  return score
}

export type QrMatrix = Readonly<{
  size: number
  version: number
  modules: readonly boolean[]
}>

export function encodeQrMatrix(text: string): QrMatrix {
  const bytes = new TextEncoder().encode(text)
  const spec = selectVersion(bytes.length)
  const size = spec.version * 4 + 17
  const codewords = interleaveBlocks(encodeDataCodewords(bytes, spec), spec)

  const base = new Uint8Array(size * size)
  const isFunction = new Uint8Array(size * size)

  const setFn = (r: number, c: number, dark: boolean) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return
    const idx = r * size + c
    base[idx] = dark ? 1 : 0
    isFunction[idx] = 1
  }

  // Finder patterns + separators
  const drawFinder = (top: number, left: number) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = top + dr
        const c = left + dc
        if (r < 0 || r >= size || c < 0 || c >= size) continue
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6
        const onBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6
        const inCenter = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4
        setFn(r, c, inOuter && (onBorder || inCenter))
      }
    }
  }
  drawFinder(0, 0)
  drawFinder(0, size - 7)
  drawFinder(size - 7, 0)

  // Alignment patterns
  for (const rCenter of spec.alignment) {
    for (const cCenter of spec.alignment) {
      const overlapsFinder =
        (rCenter <= 8 && cCenter <= 8) ||
        (rCenter <= 8 && cCenter >= size - 9) ||
        (rCenter >= size - 9 && cCenter <= 8)
      if (overlapsFinder) continue
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc))
          setFn(rCenter + dr, cCenter + dc, dist !== 1)
        }
      }
    }
  }

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    setFn(6, i, i % 2 === 0)
    setFn(i, 6, i % 2 === 0)
  }

  // Dark module & reserve format areas
  setFn(size - 8, 8, true)
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      setFn(8, i, false)
      setFn(i, 8, false)
    }
  }
  for (let i = 0; i < 8; i++) {
    setFn(8, size - 1 - i, false)
    if (i < 7) setFn(size - 1 - i, 8, false)
  }

  // Version information for versions >= 7
  if (spec.version >= 7) {
    const vBits = bchVersionBits(spec.version)
    for (let i = 0; i < 18; i++) {
      const dark = ((vBits >>> i) & 1) === 1
      const a = Math.floor(i / 3)
      const b = size - 11 + (i % 3)
      setFn(a, b, dark)
      setFn(b, a, dark)
    }
  }

  // Place data bits in upward/downward 2-column zigzag
  let bitIdx = 0
  const totalBits = codewords.length * 8
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    const upward = ((size - 1 - right) / 2) % 2 === 0
    for (let vert = 0; vert < size; vert++) {
      const r = upward ? size - 1 - vert : vert
      for (let j = 0; j < 2; j++) {
        const c = right - j
        const idx = r * size + c
        if (isFunction[idx]) continue
        let dark = false
        if (bitIdx < totalBits) {
          const byte = codewords[bitIdx >>> 3] ?? 0
          dark = ((byte >>> (7 - (bitIdx & 7))) & 1) === 1
          bitIdx++
        }
        base[idx] = dark ? 1 : 0
      }
    }
  }

  // Evaluate all 8 masks and choose minimum penalty
  let bestMask = 0
  let bestScore = Number.POSITIVE_INFINITY
  let bestModules = new Uint8Array(size * size)

  const writeFormat = (target: Uint8Array, mask: number) => {
    const bits = bchFormatBits(mask)
    const getBit = (i: number) => (bits >>> i) & 1
    // Around top-left finder
    for (let i = 0; i <= 5; i++) target[8 * size + i] = getBit(14 - i)
    target[8 * size + 7] = getBit(8)
    target[8 * size + 8] = getBit(7)
    target[7 * size + 8] = getBit(6)
    for (let i = 0; i <= 5; i++) target[(5 - i) * size + 8] = getBit(5 - i)
    // Split across top-right and bottom-left
    for (let i = 0; i < 7; i++) target[(size - 1 - i) * size + 8] = getBit(14 - i)
    for (let i = 0; i < 8; i++) target[8 * size + (size - 8 + i)] = getBit(7 - i)
  }

  for (let mask = 0; mask < 8; mask++) {
    const candidate = new Uint8Array(base)
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        const idx = r * size + c
        if (!isFunction[idx] && maskMatches(mask, r, c)) {
          candidate[idx] = (candidate[idx] ?? 0) ^ 1
        }
      }
    }
    writeFormat(candidate, mask)
    const score = penaltyScore(candidate, size)
    if (score < bestScore) {
      bestScore = score
      bestMask = mask
      bestModules = candidate
    }
  }

  void bestMask
  return {
    size,
    version: spec.version,
    modules: Array.from(bestModules, (v) => v === 1),
  }
}
