import * as fs from 'fs/promises';
import * as path from 'path';
import * as zlib from 'zlib';

/**
 * Reading and writing PDF and Word documents.
 *
 * The PDF writer is hand-rolled rather than pulled from a library: every PDF
 * toolkit loads font metrics from disk at runtime, which does not survive the
 * esbuild bundle the extension ships. The base-14 fonts are built into every
 * reader, so a text document needs no embedded assets at all.
 */

export type DocumentFormat = 'pdf' | 'docx' | 'md' | 'txt';

export interface DocumentBlock {
  kind: 'heading' | 'paragraph' | 'bullet' | 'code';
  text: string;
  /** 1-3 for headings. */
  level?: number;
}

/* --------------------------------------------------------------- parsing */

/** Turns light markdown into blocks. Anything unrecognised stays a paragraph. */
export function parseBlocks(source: string): DocumentBlock[] {
  const blocks: DocumentBlock[] = [];
  const lines = source.replace(/\r\n/g, '\n').split('\n');
  let paragraph: string[] = [];
  let code: string[] | null = null;

  const flush = () => {
    if (paragraph.length) {
      blocks.push({ kind: 'paragraph', text: paragraph.join(' ').trim() });
      paragraph = [];
    }
  };

  for (const line of lines) {
    if (/^```/.test(line.trim())) {
      if (code) {
        blocks.push({ kind: 'code', text: code.join('\n') });
        code = null;
      } else {
        flush();
        code = [];
      }
      continue;
    }
    if (code) {
      code.push(line);
      continue;
    }

    const heading = /^(#{1,3})\s+(.*)$/.exec(line);
    if (heading) {
      flush();
      blocks.push({ kind: 'heading', level: heading[1].length, text: heading[2].trim() });
      continue;
    }
    const bullet = /^\s*[-*+]\s+(.*)$/.exec(line);
    if (bullet) {
      flush();
      blocks.push({ kind: 'bullet', text: bullet[1].trim() });
      continue;
    }
    if (!line.trim()) {
      flush();
      continue;
    }
    paragraph.push(line.trim());
  }
  if (code) blocks.push({ kind: 'code', text: code.join('\n') });
  flush();
  return blocks;
}

/* ------------------------------------------------------------ PDF writer */

/** Widths of Helvetica at size 1, indexed by char code 32-126. Enough for wrapping. */
const HELVETICA_WIDTHS = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278,
  556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556,
  1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778,
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556,
  333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556,
  556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
];

function textWidth(text: string, size: number): number {
  let total = 0;
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    total += code >= 32 && code <= 126 ? HELVETICA_WIDTHS[code - 32] : 556;
  }
  return (total / 1000) * size;
}

function wrap(text: string, size: number, maxWidth: number): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  if (!words.length) return [''];
  const lines: string[] = [];
  let line = '';
  for (const word of words) {
    const candidate = line ? `${line} ${word}` : word;
    if (textWidth(candidate, size) <= maxWidth || !line) line = candidate;
    else {
      lines.push(line);
      line = word;
    }
  }
  if (line) lines.push(line);
  return lines;
}

/** Escapes the three characters that are special inside a PDF string. */
const pdfEscape = (s: string) =>
  s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)')
   // Base-14 fonts are Latin-1; drop anything outside it rather than emit mojibake.
   .replace(/[^\x20-\x7e]/g, '');

const PAGE = { width: 595.28, height: 841.89, margin: 56 };   // A4 in points

interface PdfLine { text: string; size: number; bold: boolean; gapBefore: number; indent: number }

function layout(blocks: DocumentBlock[], title?: string): PdfLine[][] {
  const usable = PAGE.width - PAGE.margin * 2;
  const lines: PdfLine[] = [];

  if (title) {
    for (const t of wrap(title, 22, usable)) {
      lines.push({ text: t, size: 22, bold: true, gapBefore: 0, indent: 0 });
    }
    lines.push({ text: '', size: 11, bold: false, gapBefore: 8, indent: 0 });
  }

  for (const block of blocks) {
    if (block.kind === 'heading') {
      const size = block.level === 1 ? 17 : block.level === 2 ? 14 : 12;
      for (const [i, t] of wrap(block.text, size, usable).entries()) {
        lines.push({ text: t, size, bold: true, gapBefore: i === 0 ? 14 : 0, indent: 0 });
      }
    } else if (block.kind === 'bullet') {
      const parts = wrap(block.text, 11, usable - 16);
      parts.forEach((t, i) => {
        lines.push({ text: i === 0 ? `•  ${t}` : `    ${t}`, size: 11, bold: false, gapBefore: i === 0 ? 4 : 0, indent: 12 });
      });
    } else if (block.kind === 'code') {
      for (const raw of block.text.split('\n')) {
        lines.push({ text: raw || ' ', size: 9.5, bold: false, gapBefore: 0, indent: 12 });
      }
      lines.push({ text: '', size: 9.5, bold: false, gapBefore: 4, indent: 0 });
    } else {
      for (const [i, t] of wrap(block.text, 11, usable).entries()) {
        lines.push({ text: t, size: 11, bold: false, gapBefore: i === 0 ? 8 : 0, indent: 0 });
      }
    }
  }

  // Break into pages.
  const pages: PdfLine[][] = [];
  let current: PdfLine[] = [];
  let y = PAGE.height - PAGE.margin;
  for (const line of lines) {
    const advance = line.gapBefore + line.size * 1.32;
    if (y - advance < PAGE.margin && current.length) {
      pages.push(current);
      current = [];
      y = PAGE.height - PAGE.margin;
    }
    y -= advance;
    current.push(line);
  }
  if (current.length) pages.push(current);
  return pages.length ? pages : [[]];
}

/** Builds a complete PDF file. No external fonts, no temporary files. */
export function renderPdf(blocks: DocumentBlock[], title?: string): Buffer {
  const pages = layout(blocks, title);
  const objects: Buffer[] = [];
  const add = (body: string | Buffer) => {
    objects.push(Buffer.isBuffer(body) ? body : Buffer.from(body, 'latin1'));
    return objects.length; // 1-based object number
  };

  // 1: catalog, 2: pages tree — reserved so children can reference them.
  add('<< /Type /Catalog /Pages 2 0 R >>');
  add('');                                    // filled in once page ids are known
  const fontRegular = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const fontBold = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');

  const pageIds: number[] = [];
  for (const page of pages) {
    let y = PAGE.height - PAGE.margin;
    let stream = '';
    for (const line of page) {
      y -= line.gapBefore + line.size * 1.32;
      if (!line.text) continue;
      const font = line.bold ? '/F2' : '/F1';
      stream += `BT ${font} ${line.size} Tf 1 0 0 1 ${(PAGE.margin + line.indent).toFixed(2)} ${y.toFixed(2)} Tm (${pdfEscape(line.text)}) Tj ET\n`;
    }
    const compressed = zlib.deflateSync(Buffer.from(stream, 'latin1'));
    const contentId = add(
      Buffer.concat([
        Buffer.from(`<< /Length ${compressed.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'),
        compressed,
        Buffer.from('\nendstream', 'latin1'),
      ]),
    );
    pageIds.push(
      add(
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE.width} ${PAGE.height}] ` +
          `/Resources << /Font << /F1 ${fontRegular} 0 R /F2 ${fontBold} 0 R >> >> /Contents ${contentId} 0 R >>`,
      ),
    );
  }

  objects[1] = Buffer.from(
    `<< /Type /Pages /Count ${pageIds.length} /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] >>`,
    'latin1',
  );

  // Serialise with a cross-reference table.
  const chunks: Buffer[] = [Buffer.from('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
  const offsets: number[] = [];
  let position = chunks[0].length;
  objects.forEach((body, i) => {
    const obj = Buffer.concat([
      Buffer.from(`${i + 1} 0 obj\n`, 'latin1'),
      body,
      Buffer.from('\nendobj\n', 'latin1'),
    ]);
    offsets.push(position);
    position += obj.length;
    chunks.push(obj);
  });

  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) xref += `${String(offset).padStart(10, '0')} 00000 n \n`;
  xref += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${position}\n%%EOF\n`;
  chunks.push(Buffer.from(xref, 'latin1'));

  return Buffer.concat(chunks);
}

/* ----------------------------------------------------------- DOCX writer */

export async function renderDocx(blocks: DocumentBlock[], title?: string): Promise<Buffer> {
  // Required lazily: the CLI should not pay for it on every start-up.
  const { Document, Packer, Paragraph, TextRun, HeadingLevel } = await import('docx');

  const children: any[] = [];
  if (title) children.push(new Paragraph({ text: title, heading: HeadingLevel.TITLE }));

  for (const block of blocks) {
    if (block.kind === 'heading') {
      const heading =
        block.level === 1 ? HeadingLevel.HEADING_1 : block.level === 2 ? HeadingLevel.HEADING_2 : HeadingLevel.HEADING_3;
      children.push(new Paragraph({ text: block.text, heading }));
    } else if (block.kind === 'bullet') {
      children.push(new Paragraph({ text: block.text, bullet: { level: 0 } }));
    } else if (block.kind === 'code') {
      for (const line of block.text.split('\n')) {
        children.push(new Paragraph({ children: [new TextRun({ text: line || ' ', font: 'Courier New', size: 19 })] }));
      }
    } else {
      children.push(new Paragraph({ text: block.text }));
    }
  }

  const doc = new Document({ sections: [{ children }] });
  return Packer.toBuffer(doc);
}

/* --------------------------------------------------------------- writing */

export interface WriteDocumentRequest {
  absolutePath: string;
  format: DocumentFormat;
  title?: string;
  content: string;
}

export async function writeDocument(req: WriteDocumentRequest): Promise<number> {
  const blocks = parseBlocks(req.content);
  let data: Buffer;
  if (req.format === 'pdf') data = renderPdf(blocks, req.title);
  else if (req.format === 'docx') data = await renderDocx(blocks, req.title);
  else data = Buffer.from(req.title ? `# ${req.title}\n\n${req.content}` : req.content, 'utf8');

  await fs.mkdir(path.dirname(req.absolutePath), { recursive: true });
  await fs.writeFile(req.absolutePath, data);
  return data.length;
}

/* --------------------------------------------------------------- reading */

const READABLE_DOCUMENTS = new Set(['.pdf', '.docx']);

export function isDocumentPath(target: string): boolean {
  return READABLE_DOCUMENTS.has(path.extname(target).toLowerCase());
}

/** Extracts plain text from a PDF or Word file. */
export async function readDocument(absolutePath: string): Promise<string> {
  const ext = path.extname(absolutePath).toLowerCase();
  const data = await fs.readFile(absolutePath);

  if (ext === '.pdf') return extractPdfText(data);

  if (ext === '.docx') {
    const mammoth = await import('mammoth');
    const parsed = await mammoth.extractRawText({ buffer: data });
    return parsed.value.replace(/\n{3,}/g, '\n\n').trim() || '(the document is empty)';
  }

  throw new Error(`Not a readable document type: ${ext}`);
}

/* ---------------------------------------------------------- PDF reading */

/** Decodes the escape sequences allowed inside a PDF literal string. */
function decodePdfString(raw: string): string {
  return raw.replace(/\\(?:(\d{1,3})|(.))/g, (_, octal, ch) => {
    if (octal) return String.fromCharCode(parseInt(octal, 8));
    if (ch === 'n') return '\n';
    if (ch === 'r') return '\r';
    if (ch === 't') return '\t';
    return ch;
  });
}

/**
 * Best-effort text extraction, with no dependency.
 *
 * Every PDF library that does this properly carries a font engine, and the
 * ones on npm either need browser globals or load sample files at import time
 * — neither survives the bundle the extension ships as. So this reads the
 * content streams directly: it handles documents whose text is stored as
 * literal strings (including everything DAISY writes) and says so plainly when
 * it cannot, rather than returning silent nonsense.
 */
export function extractPdfText(data: Buffer): string {
  const streams: Buffer[] = [];
  const marker = Buffer.from('stream');
  const endMarker = Buffer.from('endstream');

  let cursor = 0;
  for (;;) {
    const start = data.indexOf(marker, cursor);
    if (start === -1) break;
    const end = data.indexOf(endMarker, start);
    if (end === -1) break;

    // The dictionary immediately before the keyword says how it is encoded.
    const header = data.subarray(Math.max(0, start - 220), start).toString('latin1');
    let body = data.subarray(start + marker.length, end);
    // Skip the EOL that must follow the "stream" keyword.
    if (body[0] === 0x0d) body = body.subarray(1);
    if (body[0] === 0x0a) body = body.subarray(1);

    if (/\/Filter\s*\/FlateDecode/.test(header)) {
      try {
        streams.push(zlib.inflateSync(body));
      } catch {
        /* not inflatable — skip rather than fail the whole document */
      }
    } else if (!/\/Filter/.test(header)) {
      streams.push(body);
    }
    cursor = end + endMarker.length;
  }

  const out: string[] = [];
  for (const stream of streams) {
    const text = stream.toString('latin1');
    let line = '';

    // Text-showing operators: (str) Tj, [(a) -250 (b)] TJ, and the ' / " forms.
    // A trailing \b cannot follow "T*" — the asterisk is not a word character —
    // so the boundary is expressed as "not another letter" instead.
    const operator = /\((?:\\.|[^\\()])*\)\s*(Tj|TJ|'|")|\[((?:[^\][]|\[[^\]]*\])*)\]\s*TJ|\b(T\*|Td|TD|ET)(?![A-Za-z])/g;
    let match: RegExpExecArray | null;
    while ((match = operator.exec(text))) {
      if (match[3]) {
        // A positioning operator ends the current run.
        if (line.trim()) out.push(line.trim());
        line = '';
        continue;
      }
      if (match[2] !== undefined) {
        // TJ array: string pieces interleaved with kerning numbers.
        const pieces = match[2].match(/\((?:\\.|[^\\()])*\)|-?[\d.]+/g) ?? [];
        for (const piece of pieces) {
          if (piece.startsWith('(')) line += decodePdfString(piece.slice(1, -1));
          else if (Number(piece) < -180) line += ' ';   // a wide kern reads as a space
        }
        continue;
      }
      const literal = /\((?:\\.|[^\\()])*\)/.exec(match[0]);
      if (literal) line += decodePdfString(literal[0].slice(1, -1));
    }
    if (line.trim()) out.push(line.trim());
  }

  const joined = out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  if (joined) return joined;
  return '(no extractable text — the PDF may be a scan, or store its text in an embedded font encoding DAISY cannot decode)';
}
