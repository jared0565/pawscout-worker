// The sales invoice is a PDF the worker writes itself (no library): one or
// more A4 pages of Helvetica text and rules. These tests pin the parts a PDF
// reader depends on, so a broken file is caught here and not by a customer.
import { describe, it, expect } from 'vitest';
import { PdfDoc, textWidth, wrapText } from '../src/pdf';

const POUND = String.fromCharCode(0xa3);

function ascii(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return s;
}

describe('textWidth and wrapText', () => {
  it('measures with the Helvetica widths: a digit is 556 units, a space 278', () => {
    expect(textWidth('0', 10)).toBeCloseTo(5.56, 5);
    expect(textWidth('00 0', 10)).toBeCloseTo(5.56 * 3 + 2.78, 5);
    expect(textWidth(POUND + '39.95', 10)).toBeCloseTo(5.56 * 5 + 2.78, 5);
  });

  it('wraps on spaces so no line is wider than the limit, and keeps one over-long word whole', () => {
    const lines = wrapText('Stainless Steel Cat Water Fountain with Window 3.2L and a very long name', 120, 9);
    expect(lines.length).toBeGreaterThan(1);
    for (const l of lines) expect(textWidth(l, 9)).toBeLessThanOrEqual(120);
    expect(lines.join(' ')).toBe('Stainless Steel Cat Water Fountain with Window 3.2L and a very long name');
    expect(wrapText('Supercalifragilisticexpialidocious', 20, 9)).toEqual(['Supercalifragilisticexpialidocious']);
    expect(wrapText('', 100, 9)).toEqual(['']);
  });
});

describe('PdfDoc', () => {
  it('writes a file a reader can open: header, pages, fonts, and a cross-reference table whose offsets are right', () => {
    const doc = new PdfDoc();
    const p = doc.addPage();
    p.text(50, 780, 'Hello (world)');
    p.line(50, 770, 545, 770);
    const out = ascii(doc.bytes());

    expect(out.startsWith('%PDF-1.4\n')).toBe(true);
    expect(out.trimEnd().endsWith('%%EOF')).toBe(true);
    expect(out).toContain('/Type /Catalog');
    expect(out).toContain('/Count 1');
    expect(out).toContain('/BaseFont /Helvetica ');
    expect(out).toContain('/BaseFont /Helvetica-Bold ');
    expect(out).toContain('/MediaBox [0 0 595 842]');
    // Brackets are escaped, or the string would end early.
    expect(out).toContain('(Hello \\(world\\)) Tj');

    const start = Number(/startxref\n(\d+)\n/.exec(out)![1]);
    expect(out.slice(start, start + 4)).toBe('xref');
    const entries = [...out.slice(start).matchAll(/(\d{10}) 00000 n /g)].map((m) => Number(m[1]));
    expect(entries.length).toBe(6);
    entries.forEach((offset, i) => {
      expect(out.slice(offset, offset + `${i + 1} 0 obj`.length)).toBe(`${i + 1} 0 obj`);
    });
    // The stream length is the stream's real length.
    const m = /\/Length (\d+) >>\nstream\n([\s\S]*?)\nendstream/.exec(out)!;
    expect(m[2].length).toBe(Number(m[1]));
  });

  it('keeps the file 7-bit: a pound sign is an octal escape, an unknown character a question mark, a long dash a hyphen', () => {
    const doc = new PdfDoc();
    const p = doc.addPage();
    p.text(50, 780, POUND + '5 ' + String.fromCharCode(0x4e2d) + ' a' + String.fromCharCode(0x2014) + 'b');
    const bytes = doc.bytes();
    for (const b of bytes) expect(b).toBeLessThan(128);
    expect(ascii(bytes)).toContain('(\\2435 ? a-b) Tj');
  });

  it('right-aligns by the measured width and picks the bold font when asked', () => {
    const doc = new PdfDoc();
    const p = doc.addPage();
    p.text(545, 700, '00', { align: 'right', size: 10, font: 'bold' });
    expect(ascii(doc.bytes())).toContain('BT /F2 10 Tf 533.88 700 Td (00) Tj ET');
  });

  it('counts every page', () => {
    const doc = new PdfDoc();
    doc.addPage().text(50, 780, 'one');
    doc.addPage().text(50, 780, 'two');
    const out = ascii(doc.bytes());
    expect(out).toContain('/Count 2');
    expect(out.match(/\/Type \/Page /g)!.length).toBe(2);
  });
});
