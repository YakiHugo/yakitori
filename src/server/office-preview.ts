import { posix } from "node:path"
import { SaxesParser } from "saxes"
import { type Entry, fromBufferPromise, type ZipFile } from "yauzl"
import {
  inspectImageBytes,
  InvalidImageDataError,
} from "../kernel/image-metadata.ts"
import type {
  OfficeParagraph,
  OfficeTextStyle,
  WorkspaceReadOfficeResponse,
} from "../protocol/workspace.ts"

export type { WorkspaceReadOfficeResponse } from "../protocol/workspace.ts"

export class OfficePreviewError extends Error {}

const OFFICE_RELATIONSHIPS_NAMESPACE =
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
const MARKUP_COMPATIBILITY_NAMESPACE =
  "http://schemas.openxmlformats.org/markup-compatibility/2006"

// Implementation safety bounds: ZIP metadata, expanded parts and returned
// structures must fit comfortably inside one server request.
const MAX_ENTRIES = 2_048
const MAX_ENTRY_BYTES = 2 * 1024 * 1024
const MAX_TOTAL_BYTES = 12 * 1024 * 1024
const MAX_BLOCKS = 300
const MAX_SHEETS = 12
const MAX_ROWS = 200
const MAX_COLUMNS = 64
const MAX_SLIDES = 100
const MAX_PARAGRAPHS = 100
const MAX_XML_DEPTH = 128
const MAX_XML_NODES = 100_000
const MAX_OUTPUT_CHARACTERS = 256 * 1024
// Bound metadata independently of text, including repeated references. Cap
// decoded RGBA at ~64 MB per picture and in total in the viewer. Allow four
// times that pixel count as input for downsampling, one part at a time.
const MAX_STYLED_RUNS = 4_096
const MAX_IMAGE_REFERENCES = 64
const MAX_IMAGE_PIXELS = 16_000_000
const MAX_IMAGE_BASE64 = 4 * 1024 * 1024

class OutputBudget {
  truncated = false
  private remaining = MAX_OUTPUT_CHARACTERS

  take(value: string): string {
    const part = value.slice(0, this.remaining)
    this.remaining -= part.length
    if (part.length !== value.length) this.truncated = true
    return part
  }
}

type XmlNode = {
  name: string
  namespace: string
  attributes: Record<string, string>
  children: XmlNode[]
  text: string
}

function parseXml(xml: string): XmlNode {
  const root: XmlNode = {
    name: "",
    namespace: "",
    attributes: {},
    children: [],
    text: "",
  }
  const stack = [root]
  let nodeCount = 0
  const parser = new SaxesParser({ xmlns: true })
  parser.on("doctype", () => {
    throw new OfficePreviewError("Office XML must not contain a document type.")
  })
  parser.on("opentag", (tag) => {
    if (stack.length > MAX_XML_DEPTH || ++nodeCount > MAX_XML_NODES)
      throw new OfficePreviewError(
        "Office XML exceeds the structure safety limit.",
      )
    const attributes: Record<string, string> = {}
    for (const attribute of Object.values(tag.attributes)) {
      attributes[attribute.name] = attribute.value
      if (attribute.uri)
        attributes[`{${attribute.uri}}${attribute.local}`] = attribute.value
    }
    const node: XmlNode = {
      name: tag.local,
      namespace: tag.uri,
      attributes,
      children: [],
      text: "",
    }
    stack.at(-1)?.children.push(node)
    stack.push(node)
  })
  parser.on("closetag", () => {
    stack.pop()
  })
  parser.on("text", (text) => {
    const node = stack.at(-1)
    if (node) node.text += text
  })
  try {
    parser.write(xml).close()
  } catch (error) {
    if (error instanceof OfficePreviewError) throw error
    if (error instanceof Error)
      throw new OfficePreviewError(`Malformed Office XML: ${error.message}`)
    throw error
  }
  return root.children[0] ?? root
}

function children(node: XmlNode, name: string): XmlNode[] {
  return node.children.filter((child) => child.name === name)
}

function child(node: XmlNode, name: string): XmlNode | undefined {
  return node.children.find((entry) => entry.name === name)
}

function descendants(node: XmlNode, name: string): XmlNode[] {
  return node.children.flatMap((entry) => [
    ...(entry.name === name ? [entry] : []),
    ...descendants(entry, name),
  ])
}

function text(node: XmlNode): string {
  return node.text + node.children.map(text).join("")
}

function attr(node: XmlNode, name: string): string | undefined {
  return Object.entries(node.attributes).find(
    ([key]) => key === name || key.endsWith(`:${name}`),
  )?.[1]
}

function relationshipId(node: XmlNode): string | undefined {
  return node.attributes[`{${OFFICE_RELATIONSHIPS_NAMESPACE}}id`]
}

function wordContent(nodes: XmlNode[]): XmlNode[] {
  return nodes.flatMap((node) => {
    if (
      node.namespace !== MARKUP_COMPATIBILITY_NAMESPACE ||
      node.name !== "AlternateContent"
    )
      return [node]
    // Prefer the broadly readable fallback when the Choice's Requires
    // namespaces depend on Word extensions this preview does not implement.
    const branch = child(node, "Fallback") ?? child(node, "Choice")
    return branch ? wordContent(branch.children) : []
  })
}

function resolvePart(owner: string, target: string): string {
  if (!target || target.includes("\\") || target.includes("\0"))
    throw new OfficePreviewError("Invalid Office relationship target.")
  const path = posix.normalize(
    target.startsWith("/")
      ? target.slice(1)
      : posix.join(posix.dirname(owner), target),
  )
  if (path === ".." || path.startsWith("../") || path.startsWith("/"))
    throw new OfficePreviewError("Office relationship escapes the archive.")
  return path
}

function relationships(
  node: XmlNode | undefined,
  owner: string,
  kind: "document" | "image" = "document",
): Map<string, string> {
  const results = new Map<string, string>()
  if (!node) return results
  for (const rel of children(node, "Relationship")) {
    const {
      Id: id,
      Target: target,
      Type: type,
      TargetMode: mode,
    } = rel.attributes
    if (!id || !target || (mode !== undefined && mode !== "Internal")) continue
    const image =
      type === `${OFFICE_RELATIONSHIPS_NAMESPACE}/image` || type === "image"
    if (image !== (kind === "image")) continue
    if (!image) results.set(id, resolvePart(owner, target))
    else {
      // A broken picture must not hide the text. Only address media inside
      // this package, never URL schemes, network paths or external targets.
      if (/[:?#]/.test(target) || target.startsWith("//")) continue
      try {
        const part = resolvePart(owner, target)
        if (part.startsWith(`${owner.split("/")[0]}/media/`))
          results.set(id, part)
      } catch (error) {
        if (!(error instanceof OfficePreviewError)) throw error
      }
    }
  }
  return results
}

class OfficeArchive {
  private readonly entries = new Map<string, Entry>()
  private expandedBytes = 0
  private readonly zip: ZipFile

  constructor(zip: ZipFile) {
    this.zip = zip
  }

  async index(): Promise<void> {
    if (this.zip.entryCount > MAX_ENTRIES)
      throw new OfficePreviewError("Office archive has too many entries.")
    try {
      for await (const entry of this.zip.eachEntry()) {
        const name = entry.fileName
        if (
          name.startsWith("/") ||
          name.includes("\\") ||
          name.split("/").includes("..") ||
          this.entries.has(name)
        )
          throw new OfficePreviewError(
            "Office archive contains an unsafe entry.",
          )
        this.entries.set(name, entry)
      }
    } catch (error) {
      if (error instanceof OfficePreviewError) throw error
      if (error instanceof Error)
        throw new OfficePreviewError(`Invalid Office archive: ${error.message}`)
      throw error
    }
  }

  async bytes(name: string, optional = false): Promise<Buffer | undefined> {
    const entry = this.entries.get(name)
    if (!entry) {
      if (optional) return
      throw new OfficePreviewError(`Office archive is missing ${name}.`)
    }
    if (entry.uncompressedSize > MAX_ENTRY_BYTES)
      throw new OfficePreviewError(
        "Office part exceeds the entry safety limit.",
      )
    if (this.expandedBytes + entry.uncompressedSize > MAX_TOTAL_BYTES)
      throw new OfficePreviewError(
        "Office part exceeds the request safety limit.",
      )
    const chunks: Buffer[] = []
    let size = 0
    try {
      const stream = await this.zip.openReadStreamPromise(entry)
      for await (const chunk of stream) {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        size += bytes.length
        this.expandedBytes += bytes.length
        if (size > MAX_ENTRY_BYTES || this.expandedBytes > MAX_TOTAL_BYTES) {
          stream.destroy()
          throw new OfficePreviewError("Office part exceeds the safety limit.")
        }
        chunks.push(bytes)
      }
    } catch (error) {
      if (error instanceof OfficePreviewError) throw error
      if (error instanceof Error)
        throw new OfficePreviewError(
          `Invalid Office ZIP entry: ${error.message}`,
        )
      throw error
    }
    return Buffer.concat(chunks, size)
  }

  async xml(name: string, optional = false): Promise<XmlNode | undefined> {
    const bytes = await this.bytes(name, optional)
    if (!bytes) return
    let xml: string
    try {
      xml = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
    } catch (error) {
      if (error instanceof TypeError)
        throw new OfficePreviewError("Office XML is not valid UTF-8.")
      throw error
    }
    return parseXml(xml)
  }
}

class DrawingOutput extends OutputBudget {
  styledRuns = 0
  private readonly parts = new Map<string, number>()
  private references = 0
  private inputPixels = 4 * MAX_IMAGE_PIXELS

  private async rasterPreview(archive: OfficeArchive, part: string) {
    let bytes: Buffer | undefined
    try {
      bytes = await archive.bytes(part, true)
      if (!bytes) return
      // Never pass a vector, HTML or XML part to a general-purpose decoder.
      const { width, height } = inspectImageBytes(bytes)
      const pixels = width * height
      if (pixels > MAX_IMAGE_PIXELS || pixels > this.inputPixels) return
      this.inputPixels -= pixels
    } catch (error) {
      if (
        error instanceof OfficePreviewError ||
        error instanceof InvalidImageDataError
      )
        return
      throw error
    }
    const { default: sharp } = await import("sharp")
    // Decode a single frame, strip metadata and send only fresh raster bytes.
    // Twice the document page width keeps text in screenshots legible.
    return sharp(bytes, { limitInputPixels: MAX_IMAGE_PIXELS })
      .autoOrient()
      .resize(1480, 1480, { fit: "inside", withoutEnlargement: true })
      .webp({ quality: 88 })
      .toBuffer({ resolveWithObject: true })
      .catch(() => undefined)
  }

  image(node: XmlNode, rels: Map<string, string>): number | undefined {
    const id =
      node.name === "imagedata"
        ? relationshipId(node)
        : node.attributes[`{${OFFICE_RELATIONSHIPS_NAMESPACE}}embed`]
    const part = id && rels.get(id)
    if (!part || ++this.references > MAX_IMAGE_REFERENCES) {
      this.truncated = true
      return
    }
    if (!this.parts.has(part)) this.parts.set(part, this.parts.size)
    return this.parts.get(part)
  }

  // Read pictures last so optional media cannot exhaust the ZIP expansion
  // budget before later slides and notes. One part always has one slot.
  async images(archive: OfficeArchive) {
    if (!this.parts.size) return {}
    const images: (string | null)[] = []
    let pixels = MAX_IMAGE_PIXELS
    let remaining = MAX_IMAGE_BASE64
    for (const part of this.parts.keys()) {
      const preview = await this.rasterPreview(archive, part)
      if (preview) {
        const { data, info } = preview
        const size = 4 * Math.ceil(data.length / 3)
        if (size <= remaining && info.width * info.height <= pixels) {
          pixels -= info.width * info.height
          remaining -= size
          images.push(data.toString("base64"))
          continue
        }
      }
      this.truncated = true
      images.push(null)
    }
    return { images }
  }
}

function property(node: XmlNode, name: string): string | undefined {
  const element = child(node, name)
  return element && attr(element, "val")
}

function runStyle(properties: XmlNode): OfficeTextStyle | undefined {
  function enabled(name: string) {
    const node = child(properties, name)
    return node && !/^(0|false|off|none)$/i.test(attr(node, "val") ?? "")
  }
  const color = property(properties, "color")
  const size = Number(property(properties, "sz")) / 2
  const style = {
    ...(enabled("b") && { bold: true }),
    ...(enabled("i") && { italic: true }),
    ...(enabled("u") && { underline: true }),
    ...(enabled("strike") && { strike: true }),
    ...(color && /^[a-f0-9]{6}$/i.test(color) && { color: `#${color}` }),
    ...(size >= 8 && size <= 48 && { sizePt: size }),
  }
  return Object.keys(style).length ? style : undefined
}

function documentParagraph(
  node: XmlNode,
  rels: Map<string, string>,
  output: DrawingOutput,
): OfficeParagraph {
  const paragraph: OfficeParagraph = { text: "" }
  const runs: NonNullable<OfficeParagraph["runs"]> = []
  const properties = child(node, "pPr")
  if (properties) {
    const style = property(properties, "pStyle") ?? ""
    const heading = /^heading\s*([1-9])$/i.exec(style)
    const outline = heading
      ? Number(heading[1]) - 1
      : Number(property(properties, "outlineLvl"))
    const level = ([1, 2, 3, 4, 5, 6, 6, 6, 6] as const)[outline]
    if (/^title$/i.test(style)) paragraph.heading = 1
    else if (level) paragraph.heading = level
  }
  function visit(
    current: XmlNode,
    style?: OfficeTextStyle,
    drawing?: XmlNode,
  ): void {
    const start = paragraph.text.length
    if (
      current.name === "t" ||
      current.name === "tab" ||
      current.name === "br" ||
      current.name === "cr"
    ) {
      paragraph.text += output.take(
        current.name === "t"
          ? text(current)
          : current.name === "tab"
            ? "\t"
            : "\n",
      )
      if (style && paragraph.text.length > start) {
        if (++output.styledRuns > MAX_STYLED_RUNS) output.truncated = true
        else runs.push({ start, end: paragraph.text.length, ...style })
      }
      return
    }
    if (current.name === "blip" || current.name === "imagedata") {
      const image = output.image(current, rels)
      if (image === undefined) return
      const extent = drawing && child(drawing, "extent")
      const docPr = drawing && child(drawing, "docPr")
      // DrawingML uses 914,400 English Metric Units per inch (96 CSS px).
      const width = Math.round(Number(extent && attr(extent, "cx")) / 9_525)
      const alt = docPr && attr(docPr, "descr")
      runs.push({
        start,
        image,
        ...(width > 0 && width <= 10_000 && { width }),
        ...(alt && { alt: output.take(alt.slice(0, 256)) }),
      })
      return
    }
    if (current.name === "pPr" || current.name === "rPr") return
    if (current.name === "r") {
      const rPr = child(current, "rPr")
      style = rPr && runStyle(rPr)
    }
    if (current.name === "inline" || current.name === "anchor")
      drawing = current
    for (const part of wordContent(current.children))
      visit(part, style, drawing)
  }
  visit(node)
  if (runs.length) paragraph.runs = runs
  return paragraph
}

async function docx(
  archive: OfficeArchive,
  path: string,
): Promise<WorkspaceReadOfficeResponse> {
  const output = new DrawingOutput()
  const document = await archive.xml("word/document.xml")
  if (!document) throw new OfficePreviewError("Missing Word document.")
  const body = child(document, "body")
  if (!body) throw new OfficePreviewError("Missing Word document body.")
  const relXml = await archive.xml("word/_rels/document.xml.rels", true)
  const rels = relationships(relXml, "word/document.xml", "image")
  const blocks: Extract<
    WorkspaceReadOfficeResponse,
    { kind: "docx" }
  >["blocks"] = []
  let truncated = false
  for (const block of wordContent(body.children)) {
    if (block.name !== "p" && block.name !== "tbl") continue
    if (blocks.length === MAX_BLOCKS) {
      truncated = true
      break
    }
    if (block.name === "p")
      blocks.push({
        kind: "paragraph",
        ...documentParagraph(block, rels, output),
      })
    else {
      const rows = children(block, "tr")
        .slice(0, MAX_ROWS)
        .map((row) =>
          children(row, "tc")
            .slice(0, MAX_COLUMNS)
            .map((cell) => {
              const paragraphs: OfficeParagraph[] = []
              for (const node of wordContent(cell.children)) {
                if (node.name !== "p") continue
                if (paragraphs.length === MAX_PARAGRAPHS) {
                  output.truncated = true
                  break
                }
                if (paragraphs.length && !output.take("\n")) break
                paragraphs.push(documentParagraph(node, rels, output))
              }
              if (paragraphs.some((p) => p.heading || p.runs)) return paragraphs
              return paragraphs.map((p) => p.text).join("\n")
            }),
        )
      if (
        children(block, "tr").length > MAX_ROWS ||
        children(block, "tr").some(
          (row) => children(row, "tc").length > MAX_COLUMNS,
        )
      )
        truncated = true
      blocks.push({ kind: "table", rows })
    }
  }
  return {
    path,
    kind: "docx",
    blocks,
    ...(await output.images(archive)),
    truncated: truncated || output.truncated,
  }
}

async function xlsx(
  archive: OfficeArchive,
  path: string,
): Promise<WorkspaceReadOfficeResponse> {
  const output = new OutputBudget()
  const workbook = await archive.xml("xl/workbook.xml")
  const rels = await archive.xml("xl/_rels/workbook.xml.rels")
  if (!workbook || !rels)
    throw new OfficePreviewError("Missing Excel workbook.")
  const sheetRels = relationships(rels, "xl/workbook.xml")
  const sharedXml = await archive.xml("xl/sharedStrings.xml", true)
  const shared = sharedXml
    ? children(sharedXml, "si").map((item) =>
        descendants(item, "t").map(text).join(""),
      )
    : []
  const sheetNodes = descendants(workbook, "sheet")
  const sheets: Extract<
    WorkspaceReadOfficeResponse,
    { kind: "xlsx" }
  >["sheets"] = []
  let truncated = sheetNodes.length > MAX_SHEETS
  for (const sheet of sheetNodes.slice(0, MAX_SHEETS)) {
    const id = relationshipId(sheet)
    const target = id && sheetRels.get(id)
    if (!target)
      throw new OfficePreviewError("Excel worksheet relationship is missing.")
    const worksheet = await archive.xml(target)
    if (!worksheet) throw new OfficePreviewError("Missing Excel worksheet.")
    const rowNodes = descendants(worksheet, "sheetData").flatMap((data) =>
      children(data, "row"),
    )
    const rows: string[][] = []
    let previousRow = 0
    for (const row of rowNodes) {
      const rowIndex = Number(attr(row, "r"))
      if (!Number.isSafeInteger(rowIndex) || rowIndex <= previousRow)
        throw new OfficePreviewError(
          "Invalid or out-of-order Excel row reference.",
        )
      previousRow = rowIndex
      if (rowIndex > MAX_ROWS) {
        truncated = true
        continue
      }
      while (rows.length < rowIndex - 1) rows.push([])
      const values: string[] = []
      const seenColumns = new Set<number>()
      for (const cell of children(row, "c")) {
        const reference = attr(cell, "r")
        const match = reference?.match(/^([A-Z]+)([1-9][0-9]*)$/)
        if (!match || Number(match[2]) !== rowIndex)
          throw new OfficePreviewError("Invalid Excel cell reference.")
        let index = 0
        for (const letter of match[1] ?? "")
          index = index * 26 + letter.charCodeAt(0) - 64
        if (seenColumns.has(index))
          throw new OfficePreviewError("Duplicate Excel cell reference.")
        seenColumns.add(index)
        if (index > MAX_COLUMNS) {
          truncated = true
          continue
        }
        const type = attr(cell, "t")
        const raw = child(cell, "v")
        let value =
          type === "inlineStr"
            ? descendants(cell, "is")
                .flatMap((item) => descendants(item, "t"))
                .map(text)
                .join("")
            : raw
              ? text(raw)
              : ""
        if (type === "s") {
          const sharedIndex = Number(value)
          if (
            !Number.isSafeInteger(sharedIndex) ||
            sharedIndex < 0 ||
            sharedIndex >= shared.length
          )
            throw new OfficePreviewError("Invalid Excel shared string index.")
          value = shared[sharedIndex] ?? ""
        }
        if (type === "b") {
          if (value !== "0" && value !== "1")
            throw new OfficePreviewError("Invalid Excel boolean cell.")
          value = value === "1" ? "TRUE" : "FALSE"
        }
        values[index - 1] = output.take(value)
      }
      rows.push(
        Array.from(
          { length: values.length },
          (_, index) => values[index] ?? "",
        ),
      )
    }
    sheets.push({ name: output.take(attr(sheet, "name") ?? ""), rows })
  }
  return {
    path,
    kind: "xlsx",
    sheets,
    truncated: truncated || output.truncated,
  }
}

function drawingParagraphs(node: XmlNode): string[] {
  return descendants(node, "p")
    .map((paragraph) => descendants(paragraph, "t").map(text).join(""))
    .filter((value) => value.length > 0)
}

async function pptx(
  archive: OfficeArchive,
  path: string,
): Promise<WorkspaceReadOfficeResponse> {
  const output = new DrawingOutput()
  const presentation = await archive.xml("ppt/presentation.xml")
  const rels = await archive.xml("ppt/_rels/presentation.xml.rels")
  if (!presentation || !rels)
    throw new OfficePreviewError("Missing PowerPoint presentation.")
  const slideRels = relationships(rels, "ppt/presentation.xml")
  const slideNodes = descendants(presentation, "sldId")
  const slides: Extract<
    WorkspaceReadOfficeResponse,
    { kind: "pptx" }
  >["slides"] = []
  let truncated = slideNodes.length > MAX_SLIDES
  for (const slideNode of slideNodes.slice(0, MAX_SLIDES)) {
    const id = relationshipId(slideNode)
    const target = id && slideRels.get(id)
    if (!target)
      throw new OfficePreviewError("PowerPoint slide relationship is missing.")
    const slide = await archive.xml(target)
    if (!slide) throw new OfficePreviewError("Missing PowerPoint slide.")
    const paragraphs = drawingParagraphs(slide)
    const relPath = posix.join(
      posix.dirname(target),
      "_rels",
      `${posix.basename(target)}.rels`,
    )
    const slideRelXml = await archive.xml(relPath, true)
    const imageRels = relationships(slideRelXml, target, "image")
    const images: number[] = []
    for (const blip of descendants(slide, "blip")) {
      const image = output.image(blip, imageRels)
      if (image !== undefined) images.push(image)
    }
    const notesPart = slideRelXml
      ? [...relationships(slideRelXml, target).values()].find((part) =>
          /^ppt\/notesSlides\/notesSlide[^/]*\.xml$/.test(part),
        )
      : undefined
    const notesXml = notesPart ? await archive.xml(notesPart) : undefined
    const notes = notesXml
      ? descendants(notesXml, "sp")
          .filter((shape) =>
            descendants(shape, "ph").some((ph) => attr(ph, "type") === "body"),
          )
          .flatMap(drawingParagraphs)
      : []
    if (paragraphs.length > MAX_PARAGRAPHS || notes.length > MAX_PARAGRAPHS)
      truncated = true
    slides.push({
      number: slides.length + 1,
      ...(images.length && { images }),
      paragraphs: paragraphs
        .slice(0, MAX_PARAGRAPHS)
        .map((value) => output.take(value)),
      notes: notes.slice(0, MAX_PARAGRAPHS).map((value) => output.take(value)),
    })
  }
  return {
    path,
    kind: "pptx",
    slides,
    ...(await output.images(archive)),
    truncated: truncated || output.truncated,
  }
}

export async function parseOfficePreview(input: {
  bytes: Buffer
  path: string
  kind: WorkspaceReadOfficeResponse["kind"]
}): Promise<WorkspaceReadOfficeResponse> {
  // yauzl validates ZIP directory records and entry sizes while lazily
  // streaming only the parts selected by the workbook/presentation metadata.
  let zip: ZipFile
  try {
    zip = await fromBufferPromise(input.bytes, {
      lazyEntries: true,
      autoClose: false,
      validateEntrySizes: true,
    })
  } catch (error) {
    if (error instanceof Error)
      throw new OfficePreviewError(`Invalid Office archive: ${error.message}`)
    throw error
  }
  try {
    const archive = new OfficeArchive(zip)
    await archive.index()
    switch (input.kind) {
      case "docx":
        return await docx(archive, input.path)
      case "xlsx":
        return await xlsx(archive, input.path)
      case "pptx":
        return await pptx(archive, input.path)
    }
  } finally {
    zip.close()
  }
}
