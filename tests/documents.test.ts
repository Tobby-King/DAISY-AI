import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { afterAll, describe, expect, it } from 'vitest';
import { extractPdfText, isDocumentPath, parseBlocks, readDocument, renderPdf, writeDocument } from '../src/core/documents';

const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'daisy-docs-'));
afterAll(() => fs.rm(dir, { recursive: true, force: true }));

const SOURCE = `# Findings

The parser drops the final row when the file has no trailing newline.

## Evidence
- reproduced on three fixtures
- only affects CSV input

\`\`\`
parse("a,b") // => [["a"]]
\`\`\`
`;

describe('parseBlocks', () => {
  it('recognises headings, bullets, code and prose', () => {
    expect(parseBlocks(SOURCE).map((b) => b.kind)).toEqual([
      'heading', 'paragraph', 'heading', 'bullet', 'bullet', 'code',
    ]);
  });

  it('records heading depth', () => {
    const blocks = parseBlocks('# One\n## Two\n### Three');
    expect(blocks.map((b) => b.level)).toEqual([1, 2, 3]);
  });

  it('joins wrapped prose into a single paragraph', () => {
    const blocks = parseBlocks('one line\nstill the same paragraph\n\na new one');
    expect(blocks).toHaveLength(2);
    expect(blocks[0].text).toBe('one line still the same paragraph');
  });
});

describe('renderPdf', () => {
  it('produces a structurally valid PDF', () => {
    const pdf = renderPdf(parseBlocks(SOURCE), 'Report');
    expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    expect(pdf.toString('latin1')).toContain('/Type /Catalog');
    expect(pdf.toString('latin1')).toMatch(/startxref\n\d+\n%%EOF/);
  });

  it('paginates instead of running off the page', () => {
    const many = Array.from({ length: 400 }, (_, i) => `Line number ${i} of a very long document.`).join('\n\n');
    const pdf = renderPdf(parseBlocks(many)).toString('latin1');
    const pages = (pdf.match(/\/Type \/Page[^s]/g) ?? []).length;
    expect(pages).toBeGreaterThan(1);
  });

  it('escapes characters that would corrupt a PDF string', () => {
    const pdf = renderPdf(parseBlocks('a (paren) and a \\backslash')).toString('latin1');
    expect(pdf).not.toMatch(/\(a \(paren\)/);
  });
});

describe('round trip', () => {
  it('writes a PDF whose text can be read back', async () => {
    const file = path.join(dir, 'report.pdf');
    const bytes = await writeDocument({ absolutePath: file, format: 'pdf', title: 'Quarterly Report', content: SOURCE });
    expect(bytes).toBeGreaterThan(500);

    const text = await readDocument(file);
    expect(text).toContain('Quarterly Report');
    expect(text).toContain('Findings');
    expect(text).toContain('reproduced on three fixtures');
  }, 30_000);

  it('writes a Word document whose text can be read back', async () => {
    const file = path.join(dir, 'report.docx');
    await writeDocument({ absolutePath: file, format: 'docx', title: 'Quarterly Report', content: SOURCE });

    const text = await readDocument(file);
    expect(text).toContain('Quarterly Report');
    expect(text).toContain('only affects CSV input');
  }, 30_000);

  it('creates missing directories on the way', async () => {
    const file = path.join(dir, 'nested', 'deeper', 'note.pdf');
    await writeDocument({ absolutePath: file, format: 'pdf', content: 'hello' });
    await expect(fs.access(file)).resolves.toBeUndefined();
  }, 30_000);
});

describe('isDocumentPath', () => {
  it('claims only the formats it can actually extract', () => {
    expect(isDocumentPath('a/b/report.pdf')).toBe(true);
    expect(isDocumentPath('REPORT.DOCX')).toBe(true);
    expect(isDocumentPath('notes.md')).toBe(false);
    expect(isDocumentPath('legacy.doc')).toBe(false);   // old binary Word, not supported
    expect(isDocumentPath('image.png')).toBe(false);
  });
});

describe('extractPdfText', () => {
  /** A minimal uncompressed PDF, so the non-Flate branch is covered too. */
  const rawPdf = (streamBody: string) => {
    const body = `1 0 obj\n<< /Length ${streamBody.length} >>\nstream\n${streamBody}\nendstream\nendobj\n`;
    return Buffer.from(`%PDF-1.4\n${body}trailer\n<< /Size 2 >>\n%%EOF\n`, 'latin1');
  };

  it('reads text from an uncompressed stream', () => {
    expect(extractPdfText(rawPdf('BT (Hello world) Tj ET'))).toBe('Hello world');
  });

  it('joins the pieces of a TJ array and turns wide kerning into a space', () => {
    expect(extractPdfText(rawPdf('BT [(Hel) -20 (lo) -400 (world)] TJ ET'))).toBe('Hello world');
  });

  it('decodes escaped characters', () => {
    expect(extractPdfText(rawPdf('BT (a \\(b\\) c) Tj ET'))).toBe('a (b) c');
    expect(extractPdfText(rawPdf('BT (caf\\351) Tj ET'))).toContain('caf');
  });

  it('separates runs split by positioning operators', () => {
    expect(extractPdfText(rawPdf('BT (first) Tj T* (second) Tj ET'))).toBe('first\nsecond');
  });

  it('says so plainly when there is nothing to extract', () => {
    const text = extractPdfText(Buffer.from('%PDF-1.4\ntrailer\n%%EOF', 'latin1'));
    expect(text).toMatch(/no extractable text/);
  });

  it('survives a stream it cannot inflate instead of throwing', () => {
    const broken = Buffer.from('%PDF-1.4\n<< /Filter /FlateDecode >>\nstream\nnot-really-deflate\nendstream\n%%EOF', 'latin1');
    expect(() => extractPdfText(broken)).not.toThrow();
  });
});
