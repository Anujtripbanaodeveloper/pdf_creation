// The text of a Word file (.docx), read in the browser. A .docx is a zip of XML files: the body, headers and
// footers become plain text, one paragraph per line, with table cells split by tabs.
const MAX_XML = 40 * 1024 * 1024; // a guard against zip bombs
const DAMAGED = 'This Word file is damaged.';
const NOT_WORD = 'This is not a Word (.docx) file. Save old .doc files as .docx or PDF first.';

async function inflate(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > MAX_XML) throw new Error(DAMAGED);
    chunks.push(chunk);
  }
  return new Blob(chunks).text();
}

/** The zip's files whose names pass want(): [[name, text], …]. */
async function unzip(buffer, want) {
  const view = new DataView(buffer);
  let end = -1;
  for (let i = buffer.byteLength - 22; i >= Math.max(0, buffer.byteLength - 22 - 65535); i -= 1) {
    if (view.getUint32(i, true) === 0x06054b50) {
      end = i;
      break;
    }
  }
  if (end < 0) throw new Error(NOT_WORD);
  const files = [];
  let p = view.getUint32(end + 16, true);
  for (let n = view.getUint16(end + 10, true); n > 0; n -= 1) {
    if (p + 46 > buffer.byteLength || view.getUint32(p, true) !== 0x02014b50) throw new Error(DAMAGED);
    const method = view.getUint16(p + 10, true);
    const size = view.getUint32(p + 20, true);
    const nameLength = view.getUint16(p + 28, true);
    const local = view.getUint32(p + 42, true);
    const name = new TextDecoder().decode(new Uint8Array(buffer, p + 46, nameLength));
    p += 46 + nameLength + view.getUint16(p + 30, true) + view.getUint16(p + 32, true);
    if (!want(name)) continue;
    const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
    const data = new Uint8Array(buffer, start, size);
    files.push([name, method === 0 ? new TextDecoder().decode(data) : await inflate(data)]);
  }
  return files;
}

/** Paragraphs and table rows of one XML part, in reading order. */
function textOf(xml) {
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  const line = (node) => {
    let out = '';
    for (const child of node.childNodes) {
      const tag = child.localName;
      if (tag === 't') out += child.textContent;
      else if (tag === 'tab') out += '\t';
      else if (tag === 'br' || tag === 'cr') out += '\n';
      else if (tag === 'tc') out += `${line(child).trim().replace(/\n+/g, ' ')}\t`;
      else if (tag === 'p' || tag === 'tr') out += `${line(child)}\n`;
      else if (tag !== 'delText' && tag !== 'instrText') out += line(child);
    }
    return out;
  };
  return line(doc);
}

export async function docxText(file) {
  const parts = await unzip(await file.arrayBuffer(), (n) => /^word\/(?:document|header\d*|footer\d*)\.xml$/.test(n));
  if (!parts.some(([n]) => n === 'word/document.xml')) throw new Error(NOT_WORD);
  const rank = (n) => (n.includes('header') ? 0 : n.includes('document') ? 1 : 2);
  return parts.sort((a, b) => rank(a[0]) - rank(b[0])).map(([, xml]) => textOf(xml)).join('\n').replace(/\n{3,}/g, '\n\n').trim();
}
