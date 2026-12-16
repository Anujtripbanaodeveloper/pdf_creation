/**
 * The text of a Word file (.docx), for the Claude reader and the checks. A .docx is a zip of XML
 * files: this reads the zip with Node's own zlib (no packages) and turns the body, headers and
 * footers into plain text, one paragraph per line and table cells split by tabs.
 * Old Word files (.doc) are a different format and are not read.
 */
import zlib from 'node:zlib';

export const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const MAX_XML = 40 * 1024 * 1024; // a guard against zip bombs

export class DocxError extends Error {}

/** name → bytes of the zip's files whose names pass want(). */
function unzip(buf, want) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new DocxError('This is not a Word (.docx) file.');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const files = new Map();
  for (let n = 0; n < count; n += 1) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw new DocxError('This Word file is damaged.');
    const method = buf.readUInt16LE(p + 10);
    const size = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const skip = nameLen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    p += 46 + skip;
    if (!want(name)) continue;
    if (local + 30 > buf.length || buf.readUInt32LE(local) !== 0x04034b50) throw new DocxError('This Word file is damaged.');
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const data = buf.subarray(start, start + size);
    if (method === 0) files.set(name, data);
    else if (method === 8) files.set(name, zlib.inflateRawSync(data, { maxOutputLength: MAX_XML }));
    else throw new DocxError('This Word file uses a compression that cannot be read. Save it as PDF and try again.');
  }
  return files;
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function xmlText(xml) {
  return xml
    // Field codes (HYPERLINK "…") and deleted tracked changes are not visible text.
    .replace(/<w:(instrText|delText)\b[^>]*>[\s\S]*?<\/w:\1>/g, '')
    // A cell's last paragraph and a row's last cell end the cell or row, not a line of their own.
    .replace(/<\/w:p>\s*<\/w:tc>/g, '</w:tc>')
    .replace(/<\/w:tc>\s*<\/w:tr>/g, '</w:tr>')
    .replace(/<w:tab\/>/g, '\t')
    .replace(/<w:(?:br|cr)\b[^>]*\/>/g, '\n')
    .replace(/<\/w:tc>/g, '\t')
    .replace(/<\/w:(?:p|tr)>/g, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) => {
      if (e[0] === '#') return String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1)));
      return ENTITIES[e] ?? m;
    })
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** The text of a .docx: its body first, then its headers and footers. */
export function docxText(bytes) {
  const buf = Buffer.from(bytes);
  if (buf.subarray(0, 2).toString('latin1') !== 'PK') throw new DocxError('This is not a Word (.docx) file. Old .doc files cannot be read: save it as .docx or PDF.');
  const files = unzip(buf, (n) => n === 'word/document.xml' || /^word\/(header|footer)\d*\.xml$/.test(n));
  const body = files.get('word/document.xml');
  if (!body) throw new DocxError('This is not a Word document (.docx).');
  const parts = [xmlText(body.toString('utf8'))];
  const extra = [...files.keys()].filter((n) => n !== 'word/document.xml').sort();
  for (const n of extra) {
    const t = xmlText(files.get(n).toString('utf8'));
    if (t) parts.push(`--- ${n.includes('header') ? 'page header' : 'page footer'} ---\n${t}`);
  }
  return parts.join('\n\n');
}
