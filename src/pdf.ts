// A small PDF writer: A4 pages of Helvetica text and straight rules, which is
// all a sales invoice needs. No library: the Worker has no canvas or file
// system, and a document this plain does not justify a dependency.
//
// The file is kept 7-bit. Text is encoded as WinAnsi (the PDF standard fonts'
// Latin encoding), with every byte above 126 written as an octal escape, so
// the file's length in characters is its length in bytes and the
// cross-reference offsets can be counted on the string.

export const PAGE_WIDTH = 595;
export const PAGE_HEIGHT = 842;

/** Helvetica advance widths for characters 32 to 126, in 1/1000 of the font
 *  size (Adobe's AFM). Digits, the full stop, the comma, the hyphen and the
 *  pound sign are the same width in Helvetica-Bold, so a money figure
 *  right-aligns exactly in either font; bold letters are a little wider. */
const WIDTHS = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278,
  556, 556, 556, 556, 556, 556, 556, 556, 556, 556,
  278, 278, 584, 584, 584, 556, 1015,
  667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611,
  278, 278, 278, 469, 556, 333,
  556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500,
  334, 260, 334, 584
];
const DEFAULT_WIDTH = 556;

/** Characters outside Latin-1 that have a WinAnsi byte or a plain stand-in.
 *  Every kind of long dash becomes a hyphen. */
const SPECIAL: Record<number, number> = {
  0x20ac: 0x80, 0x2026: 0x85, 0x2122: 0x99, 0xa0: 0x20,
  0x2018: 0x27, 0x2019: 0x27, 0x201c: 0x22, 0x201d: 0x22,
  0x2010: 0x2d, 0x2011: 0x2d, 0x2012: 0x2d, 0x2013: 0x2d, 0x2014: 0x2d, 0x2212: 0x2d
};

function toBytes(s: string): number[] {
  const out: number[] = [];
  for (const ch of s) {
    const cp = ch.codePointAt(0) ?? 0x3f;
    const special = SPECIAL[cp];
    if (special !== undefined) out.push(special);
    else if ((cp >= 0x20 && cp <= 0x7e) || (cp >= 0xa1 && cp <= 0xff)) out.push(cp);
    else out.push(0x3f);
  }
  return out;
}

function byteWidth(b: number): number {
  return b >= 32 && b <= 126 ? WIDTHS[b - 32] : DEFAULT_WIDTH;
}

/** How wide `s` prints at `size` points, in points. */
export function textWidth(s: string, size: number): number {
  let units = 0;
  for (const b of toBytes(s)) units += byteWidth(b);
  return (units * size) / 1000;
}

/** Break `s` on spaces so that no line is wider than `maxWidth`. A single word
 *  wider than the limit stays whole on its own line. */
export function wrapText(s: string, maxWidth: number, size: number): string[] {
  const words = s.split(/\s+/).filter(Boolean);
  if (!words.length) return [''];
  const lines: string[] = [];
  let line = '';
  for (const w of words) {
    const next = line ? `${line} ${w}` : w;
    if (line && textWidth(next, size) > maxWidth) {
      lines.push(line);
      line = w;
    } else {
      line = next;
    }
  }
  lines.push(line);
  return lines;
}

function pdfString(bytes: number[]): string {
  let s = '(';
  for (const b of bytes) {
    if (b === 0x28 || b === 0x29 || b === 0x5c) s += '\\' + String.fromCharCode(b);
    else if (b > 126) s += '\\' + b.toString(8).padStart(3, '0');
    else s += String.fromCharCode(b);
  }
  return s + ')';
}

/** A coordinate with at most two decimals and no trailing zeros. */
function num(n: number): string {
  return String(Math.round(n * 100) / 100);
}

export interface TextOptions {
  size?: number;
  font?: 'regular' | 'bold';
  align?: 'left' | 'right';
}

export class PdfPage {
  readonly ops: string[] = [];

  /** Text with its baseline at (x, y), measured from the bottom-left corner.
   *  align 'right' ends the text at x. */
  text(x: number, y: number, s: string, o: TextOptions = {}): void {
    const size = o.size ?? 10;
    const bytes = toBytes(s);
    let units = 0;
    for (const b of bytes) units += byteWidth(b);
    const tx = o.align === 'right' ? x - (units * size) / 1000 : x;
    this.ops.push(`BT /${o.font === 'bold' ? 'F2' : 'F1'} ${num(size)} Tf ${num(tx)} ${num(y)} Td ${pdfString(bytes)} Tj ET`);
  }

  line(x1: number, y1: number, x2: number, y2: number, width = 0.5): void {
    this.ops.push(`${num(width)} w ${num(x1)} ${num(y1)} m ${num(x2)} ${num(y2)} l S`);
  }
}

export class PdfDoc {
  private readonly pages: PdfPage[] = [];

  addPage(): PdfPage {
    const p = new PdfPage();
    this.pages.push(p);
    return p;
  }

  bytes(): Uint8Array {
    const pages = this.pages.length ? this.pages : [new PdfPage()];
    // Objects 1 to 4 are the catalog, the page tree and the two fonts; each
    // page then takes two: the page itself and its content stream.
    const pageNo = (i: number) => 5 + i * 2;
    const objects: string[] = [
      '<< /Type /Catalog /Pages 2 0 R >>',
      `<< /Type /Pages /Kids [${pages.map((_, i) => `${pageNo(i)} 0 R`).join(' ')}] /Count ${pages.length} >>`,
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>'
    ];
    pages.forEach((p, i) => {
      const stream = p.ops.join('\n');
      objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_WIDTH} ${PAGE_HEIGHT}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${pageNo(i) + 1} 0 R >>`);
      objects.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
    });

    let out = '%PDF-1.4\n';
    const offsets: number[] = [];
    objects.forEach((body, i) => {
      offsets.push(out.length);
      out += `${i + 1} 0 obj\n${body}\nendobj\n`;
    });
    const xref = out.length;
    out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
    for (const o of offsets) out += `${String(o).padStart(10, '0')} 00000 n \n`;
    out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;

    const bytes = new Uint8Array(out.length);
    for (let i = 0; i < out.length; i++) bytes[i] = out.charCodeAt(i);
    return bytes;
  }
}
