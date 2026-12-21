/**
 * Zero-dependency Excel (.xlsx) & RFC-4180 (.csv) reader for inline Vault table previews.
 * Uses native Web Streams DecompressionStream('deflate-raw') + XML DOMParser.
 */

export interface SheetTab {
  name: string;
  rows: string[][];
}

export function colLetters(idx: number): string {
  let s = '';
  let n = idx + 1;
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

export function parseCsv(text: string): SheetTab[] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cur = '';
  let inQ = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQ) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cur += '"';
          i++;
        } else {
          inQ = false;
        }
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQ = true;
    } else if (ch === ',') {
      if (row.length < 32) row.push(cur);
      cur = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      if (row.length < 32) row.push(cur);
      rows.push(row);
      if (rows.length >= 250) break;
      row = [];
      cur = '';
    } else {
      cur += ch;
    }
  }
  if ((cur || row.length) && rows.length < 250) {
    if (row.length < 32) row.push(cur);
    rows.push(row);
  }
  return [{ name: 'Sheet 1', rows }];
}

export async function parseXlsx(arrayBuf: ArrayBuffer): Promise<SheetTab[]> {
  const bytes = new Uint8Array(arrayBuf);
  const dv = new DataView(arrayBuf);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
    if (bytes[i] === 0x50 && bytes[i + 1] === 0x4b && bytes[i + 2] === 0x05 && bytes[i + 3] === 0x06) {
      eocd = i;
      break;
    }
  }
  if (eocd === -1) throw new Error('Invalid .xlsx ZIP archive.');

  const cdCount = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  const entries = new Map<string, { method: number; compSize: number; lho: number }>();
  const dec = new TextDecoder();

  for (let idx = 0; idx < cdCount && p + 46 <= bytes.length; idx++) {
    if (dv.getUint32(p, true) !== 0x02014b50) break;
    const method = dv.getUint16(p + 10, true);
    const compSize = dv.getUint32(p + 20, true);
    const nameLen = dv.getUint16(p + 28, true);
    const extraLen = dv.getUint16(p + 30, true);
    const commentLen = dv.getUint16(p + 32, true);
    const lho = dv.getUint32(p + 42, true);
    const name = dec.decode(bytes.subarray(p + 46, p + 46 + nameLen));
    entries.set(name, { method, compSize, lho });
    p += 46 + nameLen + extraLen + commentLen;
  }

  async function readXml(entryName: string): Promise<Document | null> {
    const e = entries.get(entryName);
    if (!e) return null;
    const fnLen = dv.getUint16(e.lho + 26, true);
    const exLen = dv.getUint16(e.lho + 28, true);
    const start = e.lho + 30 + fnLen + exLen;
    const slice = bytes.subarray(start, start + e.compSize);
    let txt: string;
    if (e.method === 0) {
      txt = dec.decode(slice);
    } else if (e.method === 8 && typeof DecompressionStream !== 'undefined') {
      const ds = new Blob([slice]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
      txt = await new Response(ds).text();
    } else {
      throw new Error('Unsupported .xlsx compression method.');
    }
    return new DOMParser().parseFromString(txt, 'application/xml');
  }

  const shared: string[] = [];
  const ssDoc = await readXml('xl/sharedStrings.xml');
  ssDoc?.querySelectorAll('si').forEach((si) => {
    let s = '';
    si.querySelectorAll('t').forEach((t) => (s += t.textContent || ''));
    shared.push(s);
  });

  const relMap = new Map<string, string>();
  const relDoc = await readXml('xl/_rels/workbook.xml.rels');
  relDoc?.querySelectorAll('Relationship').forEach((r) => {
    const id = r.getAttribute('Id');
    const target = r.getAttribute('Target') || '';
    if (id && target) {
      relMap.set(id, target.startsWith('/') ? target.slice(1) : 'xl/' + target.replace(/^xl\//, ''));
    }
  });

  const sheetDefs: { name: string; path: string }[] = [];
  const wbDoc = await readXml('xl/workbook.xml');
  wbDoc?.querySelectorAll('sheet').forEach((sh, idx) => {
    const nm = sh.getAttribute('name') || `Sheet ${idx + 1}`;
    const rid =
      sh.getAttribute('r:id') ||
      sh.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'id') ||
      '';
    sheetDefs.push({ name: nm, path: relMap.get(rid) || `xl/worksheets/sheet${idx + 1}.xml` });
  });
  if (!sheetDefs.length) sheetDefs.push({ name: 'Sheet 1', path: 'xl/worksheets/sheet1.xml' });

  const colToIdx = (ref: string | null) => {
    const m = String(ref || '').match(/^[A-Z]+/);
    if (!m) return -1;
    let n = 0;
    for (let i = 0; i < m[0].length; i++) n = n * 26 + (m[0].charCodeAt(i) - 64);
    return n - 1;
  };

  const out: SheetTab[] = [];
  for (const def of sheetDefs.slice(0, 12)) {
    const doc = await readXml(def.path);
    if (!doc) continue;
    const rows: string[][] = [];
    const rowEls = doc.querySelectorAll('row');
    for (let r = 0; r < Math.min(rowEls.length, 250); r++) {
      const rowArr: string[] = [];
      const cells = rowEls[r].querySelectorAll('c');
      for (let c = 0; c < cells.length; c++) {
        const cell = cells[c];
        const ci = colToIdx(cell.getAttribute('r'));
        const col = ci >= 0 && ci < 32 ? ci : rowArr.length;
        if (col >= 32) continue;
        const tp = cell.getAttribute('t') || '';
        let val = '';
        if (tp === 'inlineStr') {
          cell.querySelectorAll('is t').forEach((t) => (val += t.textContent || ''));
        } else {
          const raw = cell.querySelector('v')?.textContent || '';
          if (tp === 's') val = shared[Number(raw)] ?? raw;
          else if (tp === 'b') val = raw === '1' ? 'TRUE' : 'FALSE';
          else val = raw;
        }
        while (rowArr.length <= col) rowArr.push('');
        rowArr[col] = val;
      }
      rows.push(rowArr);
    }
    out.push({ name: def.name, rows });
  }
  return out;
}
