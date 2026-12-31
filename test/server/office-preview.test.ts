import { buffer } from "node:stream/consumers"
import { expect, it } from "vitest"
import { ZipFile } from "yazl"
import { inspectImageBytes } from "../../src/kernel/image-metadata.ts"
import { parseOfficePreview } from "../../src/server/office-preview.ts"

const rel =
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAGUlEQVQokWP4z8BAEmIY1cAwGkr/h2vSAACQ+f8BxdOlvwAAAABJRU5ErkJggg==",
  "base64",
)

async function preview(
  kind: "docx" | "pptx",
  parts: Record<string, string | Buffer>,
) {
  const zip = new ZipFile()
  for (const [name, data] of Object.entries(parts))
    zip.addBuffer(Buffer.from(data), name)
  zip.end()
  const bytes = await buffer(zip.outputStream)
  return parseOfficePreview({ bytes, path: `sample.${kind}`, kind })
}

it("keeps Word style spans and pictures in reading order and shares repeated media", async () => {
  const result = await preview("docx", {
    "word/document.xml": `<w:document xmlns:w="word" xmlns:a="drawing" xmlns:wp="wp" xmlns:v="vml" xmlns:rel="${rel}"><w:body>
      <w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr>
        <w:r><w:rPr><w:b/><w:color w:val="0033cc"/><w:sz w:val="32"/></w:rPr><w:t>A &amp; B</w:t></w:r>
        <w:r><w:drawing><wp:inline><wp:extent cx="914400"/><wp:docPr descr="Badge"/>
          <a:graphic><a:blip rel:embed="logo"/></a:graphic></wp:inline></w:drawing></w:r>
        <w:r><w:rPr><w:b w:val="off"/><w:i/><w:u/><w:color w:val="url(https://example.invalid)"/></w:rPr><w:t>C</w:t></w:r>
      </w:p>
      <w:tbl><w:tr><w:tc><w:p><w:r><w:pict><v:imagedata id="shape" rel:id="logo"/></w:pict></w:r></w:p></w:tc></w:tr></w:tbl>
    </w:body></w:document>`,
    "word/_rels/document.xml.rels": `<Relationships><Relationship Id="logo" Type="${rel}/image" Target="media/logo.png"/></Relationships>`,
    "word/media/logo.png": png,
  })
  if (result.kind !== "docx") throw new Error("Expected Word preview")
  expect(result.truncated).toBe(false)
  expect(result.blocks).toEqual([
    {
      kind: "paragraph",
      heading: 2,
      text: "A & BC",
      runs: [
        { start: 0, end: 5, bold: true, color: "#0033cc", sizePt: 16 },
        { start: 5, image: 0, width: 96, alt: "Badge" },
        { start: 5, end: 6, italic: true, underline: true },
      ],
    },
    { kind: "table", rows: [[[{ text: "", runs: [{ start: 0, image: 0 }] }]]] },
  ])
  expect(result.images).toHaveLength(1)
  expect(
    inspectImageBytes(Buffer.from(result.images?.[0] ?? "", "base64")),
  ).toEqual({
    mediaType: "image/webp",
    width: 16,
    height: 16,
  })
})

it("omits linked, unsafe, oversized and malformed pictures without losing document text", async () => {
  const result = await preview("docx", {
    "word/document.xml": `<document xmlns:r="${rel}"><body><p><r><t>Keep me</t>
      <blip r:link="local"/><blip r:embed="external"/><blip r:embed="outside"/>
      <blip r:embed="vector"/><blip r:embed="short"/><blip r:embed="large"/>
    </r></p></body></document>`,
    "word/_rels/document.xml.rels": `<Relationships>
      <Relationship Id="local" Type="${rel}/image" Target="media/logo.png"/>
      <Relationship Id="external" Type="${rel}/image" TargetMode="External" Target="media/logo.png"/>
      <Relationship Id="outside" Type="${rel}/image" Target="../../word/media/logo.png"/>
      <Relationship Id="vector" Type="${rel}/image" Target="media/vector.png"/>
      <Relationship Id="short" Type="${rel}/image" Target="media/short.png"/>
      <Relationship Id="large" Type="${rel}/image" Target="media/large.png"/>
    </Relationships>`,
    "word/media/logo.png": png,
    "word/media/vector.png": `<svg><image href="https://example.invalid"/></svg>`,
    "word/media/short.png": png.subarray(0, 32),
    "word/media/large.png": Buffer.concat([png, Buffer.alloc(2 * 1024 * 1024)]),
  })
  expect(result).toMatchObject({
    truncated: true,
    blocks: [{ text: "Keep me" }],
  })
  if (result.kind !== "docx") throw new Error("Expected Word preview")
  expect(result.images?.filter(Boolean) ?? []).toEqual([])
})

it("resolves picture IDs against each slide while preserving picture-only slides", async () => {
  const slide = `<sld xmlns:r="${rel}"><pic><blipFill><blip r:embed="logo"/></blipFill></pic></sld>`
  const result = await preview("pptx", {
    "ppt/presentation.xml": `<presentation xmlns:r="${rel}"><sldId r:id="one"/><sldId r:id="two"/></presentation>`,
    "ppt/_rels/presentation.xml.rels": `<Relationships><Relationship Id="one" Target="slides/first.xml"/>
      <Relationship Id="two" Target="slides/second.xml"/></Relationships>`,
    "ppt/slides/first.xml": slide,
    "ppt/slides/second.xml": slide,
    "ppt/slides/_rels/first.xml.rels": `<Relationships><Relationship Id="logo" Type="${rel}/image" Target="../media/logo.png"/></Relationships>`,
    "ppt/slides/_rels/second.xml.rels": `<Relationships><Relationship Id="logo" Type="${rel}/image" TargetMode="External" Target="https://example.invalid"/></Relationships>`,
    "ppt/media/logo.png": png,
  })
  expect(result).toMatchObject({
    truncated: true,
    images: [expect.any(String)],
    slides: [{ paragraphs: [], images: [0] }, { paragraphs: [] }],
  })
  if (result.kind !== "pptx") throw new Error("Expected slide preview")
  expect(result.slides[1]?.images).toBeUndefined()
})

it("bounds repeated image and style metadata while retaining unformatted text", async () => {
  const run = `<r><rPr><b/></rPr><t>x</t><blip r:embed="logo"/></r>`
  const result = await preview("docx", {
    "word/document.xml": `<document xmlns:r="${rel}"><body><p>${run.repeat(5000)}</p></body></document>`,
    "word/_rels/document.xml.rels": `<Relationships><Relationship Id="logo" Type="${rel}/image" Target="media/logo.png"/></Relationships>`,
    "word/media/logo.png": png,
  })
  expect(result).toMatchObject({
    truncated: true,
    blocks: [{ text: "x".repeat(5000) }],
    images: [expect.any(String)],
  })
  if (result.kind !== "docx" || result.blocks[0]?.kind !== "paragraph")
    throw new Error("Expected Word paragraph")
  const runs = result.blocks[0].runs ?? []
  expect(runs.filter((run) => "image" in run)).toHaveLength(64)
  expect(runs.filter((run) => "bold" in run)).toHaveLength(4096)
})
