// Production's pure office-preview tests (sheet-cells, sheet-viewport, officeArchive), on node:test with a small
// expect() over node:assert so the cases read as they do upstream.
import assert from 'node:assert/strict'
import { describe, it as nodeIt } from 'node:test'
import JSZip from 'jszip'
import { coverMerges } from '../ui/src/office/sheet-cells.js'
import { bufferedViewport, cachedViewport, retainCachedViewport } from '../ui/src/office/sheet-viewport.js'
import { prepareOffice } from '../ui/src/office/officeArchive.js'
import { officeErrorKey } from '../ui/src/office/officePreviewProtocol.js'

const expect = (actual: unknown) => ({
  toEqual: (expected: unknown) => assert.deepEqual(actual, expected),
  toBe: (expected: unknown) => assert.equal(actual, expected),
  toContain: (part: string) => assert.ok(String(actual).includes(part), `expected to contain ${part.slice(0, 40)}`),
  not: { toContain: (part: string) => assert.ok(!String(actual).includes(part), `expected not to contain ${part.slice(0, 40)}`) },
})
const name = (title: string, row: unknown) =>
  Array.isArray(row) ? row.reduce<string>((t, v) => t.replace('%s', String(v)), title)
    : typeof row === 'object' && row ? title.replace(/\$(\w+)/g, (_, k: string) => String((row as Record<string, unknown>)[k])) : title.replace('%s', String(row))
const it = Object.assign((title: string, fn: () => void | Promise<void>) => nodeIt(title, fn), {
  each: <T,>(rows: readonly T[]) => (title: string, fn: (...args: any[]) => unknown) => {
    for (const row of rows) nodeIt(name(title, row), async () => { await (Array.isArray(row) ? fn(...row) : fn(row)) })
  },
})


describe("coverMerges", () => {
  it.each([false, true])("expands a long merge chain (reversed: %s)", (reversed) => {
    const count = 15_000;
    const merges = Array.from({ length: count }, (_, i) => ({
      top: i,
      bottom: i + 1,
      left: i % 2,
      right: i % 2,
    }));
    if (reversed) merges.reverse();
    const range = { top: count, bottom: count, left: 0, right: 1 };

    expect(coverMerges(range, merges)).toEqual({ ...range, top: 0 });
    expect(range.top).toBe(count);
  });

  it("revisits merges reached through expansion on every edge without including distant merges", () => {
    const merges = [
      { top: 1, bottom: 1, left: 0, right: 2 },
      { top: 1, bottom: 2, left: 3, right: 3 },
      { top: 3, bottom: 3, left: 3, right: 5 },
      { top: 2, bottom: 5, left: 2, right: 2 },
      { top: 6, bottom: 7, left: 6, right: 7 },
    ];
    const range = { top: 3, bottom: 3, left: 2, right: 3 };

    expect(coverMerges(range, merges)).toEqual({ top: 1, bottom: 5, left: 0, right: 5 });
    expect(coverMerges(range, [])).toEqual(range);
    expect(coverMerges({ top: 6, bottom: 6, left: 0, right: 0 }, merges)).toEqual({
      top: 6,
      bottom: 6,
      left: 0,
      right: 0,
    });
  });
});


it.each([
  { x: 150, y: 400, expected: { x: 150, y: 400 } },
  { x: 50, y: 100, expected: { x: 100, y: 300 } },
  { x: 500, y: 1000, expected: { x: 300, y: 700 } },
])("keeps a viewport at ($x, $y) inside the cached bitmap", ({ x, y, expected }) => {
  expect(
    cachedViewport({ x: 100, y: 300, width: 800, height: 1000 }, { x, y, width: 600, height: 600 }),
  ).toEqual(expected);
});

it("keeps the cache origin when a resized viewport is larger than the bitmap", () => {
  expect(
    cachedViewport(
      { x: 100, y: 300, width: 400, height: 400 },
      { x: 50, y: 100, width: 600, height: 600 },
    ),
  ).toEqual({ x: 100, y: 300 });
});

it.each([
  { x: 0, y: 0 },
  { x: 50, y: 100 },
  { x: 1000, y: 2000 },
])("buffers both scroll directions without going past the sheet origin ($x, $y)", (point) => {
  const viewport = { ...point, width: 600, height: 600 };
  const frame = bufferedViewport(viewport);
  expect(frame.x).toBe(Math.max(0, point.x - 128));
  expect(frame.y).toBe(Math.max(0, point.y - 200));
  expect(frame.x + frame.width).toBe(point.x + viewport.width + 128);
  expect(frame.y + frame.height).toBe(point.y + viewport.height + 200);
  expect(cachedViewport(frame, viewport)).toEqual(point);
});

it.each([
  { cachedX: 0, incomingX: 1000, currentX: 0, expected: true },
  { cachedX: 0, incomingX: 1000, currentX: 1000, expected: false },
  { cachedX: 0, incomingX: 1000, currentX: 2000, expected: false },
  { cachedX: 0, incomingX: 100, currentX: 200, expected: false },
])(
  "retains useful cached cells when a distant frame arrives at $currentX",
  ({ cachedX, incomingX, currentX, expected }) => {
    const size = { y: 0, width: 800, height: 800 };
    expect(
      retainCachedViewport(
        { ...size, x: cachedX },
        { ...size, x: incomingX },
        { ...size, x: currentX, width: 400, height: 400 },
      ),
    ).toBe(expected);
  },
);


const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const V = 'xmlns:v="urn:schemas-microsoft-com:vml"';
const R = 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const relationship = (type: string, target: string) =>
  `<Relationship Id="${type}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}" Target="${target}"/>`;
const paragraph = (text: string, properties = "") =>
  `<w:p>${properties}<w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;

async function wordFile(
  body: string,
  parts: Partial<Record<"styles" | "numbering" | "header" | "footer" | "footnotes", string>> = {},
  section = "",
) {
  const zip = new JSZip();
  zip.file(
    "[Content_Types].xml",
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`,
  );
  zip.file(
    "_rels/.rels",
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${relationship("officeDocument", "word/document.xml")}</Relationships>`,
  );
  zip.file(
    "word/_rels/document.xml.rels",
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${Object.keys(
      parts,
    )
      .map((part) => relationship(part, `${part}.xml`))
      .join("")}</Relationships>`,
  );
  for (const [part, xml] of Object.entries(parts)) zip.file(`word/${part}.xml`, xml);
  zip.file(
    "word/document.xml",
    `<w:document ${W} ${V} ${R}><w:body>${body}<w:sectPr>${section}<w:pgSz w:w="12240" w:h="15840"/></w:sectPr></w:body></w:document>`,
  );
  return zip.generateAsync({ type: "arraybuffer" });
}

async function prepared(bytes: ArrayBuffer) {
  const result = await prepareOffice(bytes, "docx");
  const zip = await JSZip.loadAsync(result.bytes);
  return { truncated: result.truncated, part: (path: string) => zip.file(path)?.async("string") };
}

// regression: the budgets sized for a main-thread renderer cut ordinary documents short.
describe("Word preview limits", () => {
  it("keeps a document whose table follows a long one", async () => {
    const rows = Array.from(
      { length: 500 },
      (_, row) =>
        `<w:tr>${Array.from({ length: 5 }, (_, cell) => `<w:tc>${paragraph(`r${row}c${cell}`)}</w:tc>`).join("")}</w:tr>`,
    ).join("");
    const result = await prepared(
      await wordFile(`<w:tbl>${rows}</w:tbl>${paragraph("After the table")}`),
    );
    expect(result.truncated).toBe(false);
    expect(await result.part("word/document.xml")).toContain("After the table");
  });

  it("keeps the list and style definitions of a long document", async () => {
    const levels = Array.from(
      { length: 9 },
      (_, level) =>
        `<w:lvl w:ilvl="${level}"><w:numFmt w:val="decimal"/><w:lvlText w:val="%${level + 1}."/></w:lvl>`,
    ).join("");
    const numbering = `<w:numbering ${W}>${Array.from({ length: 60 }, (_, list) => `<w:abstractNum w:abstractNumId="${list}">${levels}</w:abstractNum>`).join("")}${Array.from({ length: 60 }, (_, list) => `<w:num w:numId="${list + 1}"><w:abstractNumId w:val="${list}"/></w:num>`).join("")}</w:numbering>`;
    const styles = `<w:styles ${W}>${Array.from(
      { length: 1_500 },
      (_, style) =>
        `<w:style w:type="paragraph" w:styleId="S${style}">${style % 10 ? `<w:basedOn w:val="S${style - 1}"/>` : ""}<w:pPr><w:spacing w:after="${style}"/></w:pPr><w:rPr><w:sz w:val="22"/></w:rPr></w:style>`,
    ).join("")}</w:styles>`;
    const result = await prepared(
      await wordFile(
        Array.from({ length: 6_000 }, (_, index) =>
          paragraph(
            `Item ${index}`,
            `<w:pPr><w:pStyle w:val="S${index % 1_500}"/><w:numPr><w:ilvl w:val="0"/><w:numId w:val="${(index % 60) + 1}"/></w:numPr></w:pPr>`,
          ),
        ).join(""),
        { styles, numbering },
      ),
    );
    expect(result.truncated).toBe(false);
    expect(await result.part("word/numbering.xml")).toBe(numbering);
    expect(await result.part("word/styles.xml")).toBe(styles);
    expect(await result.part("word/document.xml")).toContain("Item 5999");
  });

  it("keeps the lists of a document with picture bullets, with their text bullets", async () => {
    const picture = `<w:numPicBullet w:numPicBulletId="0"><w:pict><v:shape style="width:9pt;height:9pt"><v:imagedata r:id="rId1"/></v:shape></w:pict></w:numPicBullet>`;
    const pictured = `<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/><w:lvlText w:val="\uf0b7"/><w:lvlPicBulletId w:val="0"/></w:lvl></w:abstractNum>`;
    const numbered = `<w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum>`;
    const lists = `<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num><w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>`;
    const result = await prepared(
      await wordFile(paragraph("Item", `<w:pPr><w:numPr><w:numId w:val="2"/></w:numPr></w:pPr>`), {
        numbering: `<w:numbering ${W} ${V} ${R}>${picture}${pictured}${numbered}${lists}</w:numbering>`,
      }),
    );
    expect(await result.part("word/numbering.xml")).toBe(
      `<w:numbering ${W} ${V} ${R}>${pictured.replace('<w:lvlPicBulletId w:val="0"/>', "")}${numbered}${lists}</w:numbering>`,
    );
  });

  const text = "x".repeat(140_000);
  it.each([
    ["on its own", `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`],
    [
      "after an empty paragraph in a text box",
      `<w:p><w:r><w:pict><v:shape><v:textbox><w:txbxContent><w:p/></w:txbxContent></v:textbox></v:shape></w:pict></w:r><w:r><w:t>${text}</w:t></w:r></w:p>`,
    ],
    ["written as CDATA", `<w:p><w:r><w:t><![CDATA[${text}]]></w:t></w:r></w:p>`],
  ])("stops before a paragraph too long to lay out %s", async (_, long) => {
    const result = await prepared(
      await wordFile(paragraph("Kept") + long + paragraph("Not reached")),
    );
    expect(result.truncated).toBe(true);
    const document = await result.part("word/document.xml");
    expect(document).toContain("Kept");
    expect(document).not.toContain("Not reached");
  });

  it("counts only the text a paragraph lays out", async () => {
    const formatted = `<w:p>${" ".repeat(140_000)}<w:r><w:instrText>${"x".repeat(140_000)}</w:instrText></w:r><w:r><w:t>${"x".repeat(40_000)}</w:t></w:r></w:p>`;
    const result = await prepared(await wordFile(formatted + paragraph("After")));
    expect(result.truncated).toBe(false);
    expect(await result.part("word/document.xml")).toContain("After");
  });

  it("keeps a long header", async () => {
    const header = `<w:hdr ${W}>${Array.from({ length: 3_000 }, (_, line) => paragraph(`Header line ${line}`)).join("")}</w:hdr>`;
    const footer = `<w:ftr ${W}>${paragraph("Footer")}</w:ftr>`;
    const footnotes = `<w:footnotes ${W}><w:footnote w:id="1">${paragraph("Note")}</w:footnote></w:footnotes>`;
    const result = await prepared(
      await wordFile(
        `<w:p><w:r><w:t>Body</w:t></w:r><w:r><w:footnoteReference w:id="1"/></w:r></w:p>`,
        { header, footer, footnotes },
        `<w:headerReference w:type="default" r:id="header"/><w:footerReference w:type="default" r:id="footer"/>`,
      ),
    );
    expect(result.truncated).toBe(false);
    expect(await result.part("word/header.xml")).toBe(header);
    expect(await result.part("word/footer.xml")).toBe(footer);
    expect(await result.part("word/footnotes.xml")).toBe(footnotes);
    expect(await result.part("word/document.xml")).toContain("Body");
  });
});

it.each([
  ['Preview limited to files under 50 MB.', 'size'],
  ['This document took too long to preview. Open it in another app.', 'slow'],
  ['This workbook has no visible sheets.', 'empty'],
  ['Preview limited: this Word document has too much section markup.', 'limit'],
  ['This file is damaged, encrypted, or not a valid Office document.', 'damaged'],
  ['TypeError: x is undefined', 'other'],
])('a refusal is told in the person\'s language: %s', (message, kind) => assert.equal(officeErrorKey(message), `preview.office.err.${kind}`))
