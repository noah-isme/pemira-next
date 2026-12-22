import "server-only";
import { Zip, ZipDeflate } from "fflate";

/**
 * Streaming XLSX writer for the exports (plan step 26): one sheet, typed cells, optional PNG pictures.
 *
 * Built on fflate's streaming `Zip` because neither candidate library streams what the exports need: exceljs has
 * no pictures in its streaming mode (and no release since 2023), write-excel-file takes the whole sheet as an array.
 *
 * - Bytes are produced only as the consumer pulls them: rows and pictures are iterated lazily, nothing is kept.
 * - Text is always an inline string, which a spreadsheet never evaluates: a name like `=1+1` stays text, and an
 *   identifier keeps its leading zeros.
 */
export type Cell = string | number | null;
export type Column = { header: string; width: number };
export type Picture = { row: number; column: number; png: Uint8Array };
export type Sheet = {
  name: string;
  columns: Column[];
  /** Data rows, below the header row. Iterated after the pictures. */
  rows: Iterable<Cell[]>;
  /** Pictures anchored to a cell: `row` counts data rows from 0, `column` from 0. */
  pictures?: AsyncIterable<Picture>;
  /** Height of the data rows, in points. */
  rowHeight?: number;
};

export const XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const PKG = "http://schemas.openxmlformats.org/package/2006";
const DRAWING = "http://schemas.openxmlformats.org/drawingml/2006";
const EMU_PER_PIXEL = 9525;
/** The box a picture is scaled into, in pixels. */
const PICTURE_BOX = { width: 200, height: 72 };
const ROWS_PER_CHUNK = 200;
const MAX_CELL_CHARS = 32_767;

const ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };

/** Cell text as XML. Characters XML cannot hold become OOXML's `_xHHHH_`; a literal `_xHHHH_` is escaped as Excel does. */
export function xmlText(s: string): string {
  return s
    .slice(0, MAX_CELL_CHARS)
    .replace(/_(?=x[0-9A-Fa-f]{4}_)/g, "_x005F_")
    .replace(/[\u0000-\u0008\u000b\u000c\u000d\u000e-\u001f\ufffe\uffff]/g, (c) => `_x${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}_`)
    .replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, "\ufffd")
    .replace(/[&<>"]/g, (c) => ENTITIES[c]);
}

function columnName(i: number): string {
  let s = "";
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

function rowXml(cells: Cell[], n: number, style: string, height?: number): string {
  const body = cells.map((v, i) => {
    if (v === null || v === "") return "";
    const at = `<c r="${columnName(i)}${n}"${style}`;
    return typeof v === "number" ? `${at}><v>${v}</v></c>` : `${at} t="inlineStr"><is><t xml:space="preserve">${xmlText(v)}</t></is></c>`;
  });
  return `<row r="${n}"${height ? ` ht="${height}" customHeight="1"` : ""}>${body.join("")}</row>`;
}

const EDGE = (side: string) => `<${side} style="thin"><color rgb="FF000000"/></${side}>`;
/** Style 1 is Go's header: bold white on blue, centred, thin borders. */
const STYLES = `${XML}<styleSheet xmlns="${MAIN}"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF4472C4"/></patternFill></fill></fills><borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border><border>${EDGE("left")}${EDGE("right")}${EDGE("top")}${EDGE("bottom")}<diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;

const relationships = (items: { type: string; target: string }[]) =>
  `${XML}<Relationships xmlns="${PKG}/relationships">${items.map((r, i) => `<Relationship Id="rId${i + 1}" Type="${REL}/${r.type}" Target="${r.target}"/>`).join("")}</Relationships>`;

function contentTypes(pictures: boolean): string {
  const part = (name: string, type: string) => `<Override PartName="${name}" ContentType="application/vnd.openxmlformats-officedocument.${type}+xml"/>`;
  return `${XML}<Types xmlns="${PKG}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/>${part("/xl/workbook.xml", "spreadsheetml.sheet.main")}${part("/xl/worksheets/sheet1.xml", "spreadsheetml.worksheet")}${part("/xl/styles.xml", "spreadsheetml.styles")}${pictures ? part("/xl/drawings/drawing1.xml", "drawing") : ""}</Types>`;
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** Pixel size from a PNG's header, or null when the bytes are not a PNG. */
export function pngSize(b: Uint8Array): { width: number; height: number } | null {
  if (b.byteLength < 33 || PNG_SIGNATURE.some((x, i) => b[i] !== x)) return null;
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const [width, height] = [v.getUint32(16), v.getUint32(20)];
  return width > 0 && height > 0 ? { width, height } : null;
}

type Placed = { row: number; column: number; width: number; height: number };

function anchorXml(p: Placed, i: number): string {
  const size = `cx="${p.width * EMU_PER_PIXEL}" cy="${p.height * EMU_PER_PIXEL}"`;
  // Sheet row 0 is the header.
  return `<xdr:oneCellAnchor><xdr:from><xdr:col>${p.column}</xdr:col><xdr:colOff>38100</xdr:colOff><xdr:row>${p.row + 1}</xdr:row><xdr:rowOff>38100</xdr:rowOff></xdr:from><xdr:ext ${size}/><xdr:pic><xdr:nvPicPr><xdr:cNvPr id="${i + 1}" name="Picture ${i + 1}"/><xdr:cNvPicPr><a:picLocks noChangeAspect="1"/></xdr:cNvPicPr></xdr:nvPicPr><xdr:blipFill><a:blip xmlns:r="${REL}" r:embed="rId${i + 1}"/><a:stretch><a:fillRect/></a:stretch></xdr:blipFill><xdr:spPr><a:xfrm><a:off x="0" y="0"/><a:ext ${size}/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></xdr:spPr></xdr:pic><xdr:clientData/></xdr:oneCellAnchor>`;
}

/** The workbook as chunks of bytes, in order. */
export async function* writeXlsx(sheet: Sheet): AsyncGenerator<Uint8Array> {
  let out: Uint8Array[] = [];
  let failure: Error | null = null;
  const zip = new Zip((err, chunk) => {
    if (err) failure = err;
    else out.push(chunk);
  });
  const encoder = new TextEncoder();
  function* drain() {
    if (failure) throw failure;
    const ready = out;
    out = [];
    yield* ready;
  }
  const add = (name: string, xml: string) => {
    const f = new ZipDeflate(name, { level: 6 });
    zip.add(f);
    f.push(encoder.encode(xml), true);
  };

  const withPictures = sheet.pictures !== undefined;
  add("[Content_Types].xml", contentTypes(withPictures));
  add("_rels/.rels", relationships([{ type: "officeDocument", target: "xl/workbook.xml" }]));
  add("xl/workbook.xml", `${XML}<workbook xmlns="${MAIN}" xmlns:r="${REL}"><sheets><sheet name="${xmlText(sheet.name)}" sheetId="1" r:id="rId1"/></sheets></workbook>`);
  add("xl/_rels/workbook.xml.rels", relationships([{ type: "worksheet", target: "worksheets/sheet1.xml" }, { type: "styles", target: "styles.xml" }]));
  add("xl/styles.xml", STYLES);
  yield* drain();

  if (sheet.pictures) {
    const placed: Placed[] = [];
    for await (const p of sheet.pictures) {
      const size = pngSize(p.png);
      if (!size) throw new TypeError(`picture of row ${p.row} is not a PNG`);
      const scale = Math.min(1, PICTURE_BOX.width / size.width, PICTURE_BOX.height / size.height);
      placed.push({ row: p.row, column: p.column, width: Math.max(1, Math.round(size.width * scale)), height: Math.max(1, Math.round(size.height * scale)) });
      // Level 0: a PNG is compressed already. Deflate all the same, as "stored" with a trailing size trips some readers.
      const f = new ZipDeflate(`xl/media/image${placed.length}.png`, { level: 0 });
      zip.add(f);
      f.push(p.png, true);
      yield* drain();
    }
    add("xl/drawings/drawing1.xml", `${XML}<xdr:wsDr xmlns:xdr="${DRAWING}/spreadsheetDrawing" xmlns:a="${DRAWING}/main">${placed.map(anchorXml).join("")}</xdr:wsDr>`);
    add("xl/drawings/_rels/drawing1.xml.rels", relationships(placed.map((_, i) => ({ type: "image", target: `../media/image${i + 1}.png` }))));
    add("xl/worksheets/_rels/sheet1.xml.rels", relationships([{ type: "drawing", target: "../drawings/drawing1.xml" }]));
  }

  const f = new ZipDeflate("xl/worksheets/sheet1.xml", { level: 6 });
  zip.add(f);
  const push = (xml: string, last = false) => f.push(encoder.encode(xml), last);
  const cols = sheet.columns.map((c, i) => `<col min="${i + 1}" max="${i + 1}" width="${c.width}" customWidth="1"/>`).join("");
  push(`${XML}<worksheet xmlns="${MAIN}" xmlns:r="${REL}"><cols>${cols}</cols><sheetData>${rowXml(sheet.columns.map((c) => c.header), 1, ' s="1"')}`);
  let n = 1;
  let pending: string[] = [];
  for (const cells of sheet.rows) {
    pending.push(rowXml(cells, ++n, "", sheet.rowHeight));
    if (pending.length < ROWS_PER_CHUNK) continue;
    push(pending.join(""));
    pending = [];
    yield* drain();
  }
  push(`${pending.join("")}</sheetData>${withPictures ? '<drawing r:id="rId1"/>' : ""}</worksheet>`, true);
  zip.end();
  yield* drain();
}

/** A download response that pulls the workbook as the client reads it. An error on the way breaks the download off. */
export function xlsxResponse(sheet: Sheet, filename: string): Response {
  const chunks = writeXlsx(sheet);
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await chunks.next();
        if (next.done) controller.close();
        else controller.enqueue(next.value);
      } catch (e) {
        console.error(`[export] ${filename} broken off: ${e instanceof Error ? e.message : String(e)}`);
        controller.error(e);
      }
    },
    async cancel() {
      await chunks.return(undefined);
    },
  });
  return new Response(body, { headers: { "Content-Type": XLSX_TYPE, "Content-Disposition": `attachment; filename="${filename}"` } });
}
