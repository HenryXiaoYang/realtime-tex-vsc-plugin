/** Extract a LuaTeX face (one-based; 0/absent means the first) from a TTC/OTC.
 * opentype.js accepts standalone sfnt files only. Collection table offsets are absolute,
 * so copying just the face directory is insufficient: shared tables must be relocated.
 * https://learn.microsoft.com/en-us/typography/opentype/spec/otff */
export function standaloneSfnt(data: Uint8Array, subfont?: number | null): Uint8Array {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (data.length < 4 || view.getUint32(0) !== 0x74746366) return data; // ttcf
  const range = (offset: number, length: number) => {
    if (offset > data.length || length > data.length - offset) throw new Error('truncated font collection');
  };
  range(0, 12);
  const version = view.getUint32(4);
  if (version !== 0x00010000 && version !== 0x00020000) throw new Error('unsupported font collection version');
  const count = view.getUint32(8);
  range(12, count * 4 + (version === 0x00020000 ? 12 : 0));
  const face = subfont ?? 0;
  if (!Number.isInteger(face) || face < 0 || !count || face > count) {
    throw new Error(`invalid font collection subfont ${face} (${count} faces)`);
  }
  const start = view.getUint32(12 + Math.max(0, face - 1) * 4);
  return copyFace(data, start);
}

/** Give each glyph its own private character so Canvas can paint the exact glyph selected by TeX. */
export const FIRST_GLYPH_CHAR = 0xf0000; // glyph 1; even a full-size font fits in plane 15

export function glyphIndexedSfnt(data: Uint8Array, glyphCount: number): Uint8Array {
  if (!Number.isInteger(glyphCount) || glyphCount < 2 || glyphCount > 65535) throw new Error('invalid glyph count');
  // One format-12 cmap group maps a contiguous Unicode range onto consecutive glyph IDs.
  const cmap = new Uint8Array(40);
  const view = new DataView(cmap.buffer);
  view.setUint16(2, 1); // one encoding record
  view.setUint16(4, 3); // Windows, full Unicode repertoire
  view.setUint16(6, 10);
  view.setUint32(8, 12);
  view.setUint16(12, 12);
  view.setUint32(16, 28);
  view.setUint32(24, 1);
  view.setUint32(28, FIRST_GLYPH_CHAR);
  view.setUint32(32, FIRST_GLYPH_CHAR + glyphCount - 2);
  view.setUint32(36, 1);
  return copyFace(data, 0, cmap);
}

// Keep monochrome outlines, metrics and native hinting. TeX already applied shaping.
const DRAW_TABLES = new Set(['CFF ', 'OS/2', 'cmap', 'cvt ', 'fpgm', 'gasp', 'glyf', 'head', 'hhea', 'hmtx', 'loca', 'maxp', 'name', 'post', 'prep']);

function copyFace(data: Uint8Array, start: number, cmap?: Uint8Array): Uint8Array {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const range = (offset: number, length: number) => {
    if (offset > data.length || length > data.length - offset) throw new Error('truncated font table');
  };
  range(start, 12);
  const signature = view.getUint32(start);
  if (signature !== 0x00010000 && signature !== 0x4f54544f && signature !== 0x74727565) {
    throw new Error('unsupported font collection outline format');
  }
  const numTables = view.getUint16(start + 4);
  range(start + 12, numTables * 16);
  const tables: { record: number; tag: number; bytes: Uint8Array }[] = [];
  let size = 12;
  for (let i = 0; i < numTables; i++) {
    const record = start + 12 + i * 16;
    const tag = view.getUint32(record);
    const offset = view.getUint32(record + 8);
    const length = view.getUint32(record + 12);
    range(offset, length);
    // A collection's digital signature is invalid for the extracted font.
    if (tag === 0x44534947) continue; // DSIG
    const name = String.fromCharCode(...data.subarray(record, record + 4));
    if (cmap && !DRAW_TABLES.has(name)) continue;
    const bytes = cmap && name === 'cmap' ? cmap : data.subarray(offset, offset + length);
    tables.push({ record, tag, bytes });
    size += 16 + Math.ceil(bytes.length / 4) * 4;
  }
  if (!tables.length) throw new Error('empty font collection face');
  if (cmap && !tables.some(t => t.bytes === cmap)) throw new Error('missing cmap');
  const out = new Uint8Array(size);
  const dest = new DataView(out.buffer);
  dest.setUint32(0, signature);
  dest.setUint16(4, tables.length);
  const power = 2 ** Math.floor(Math.log2(tables.length));
  dest.setUint16(6, power * 16);
  dest.setUint16(8, Math.log2(power));
  dest.setUint16(10, tables.length * 16 - power * 16);
  let offset = 12 + tables.length * 16;
  let head: number | undefined;
  for (const [i, table] of tables.entries()) {
    const record = 12 + i * 16;
    out.set(data.subarray(table.record, table.record + 16), record);
    dest.setUint32(record + 8, offset);
    dest.setUint32(record + 12, table.bytes.length);
    out.set(table.bytes, offset);
    if (cmap && table.bytes === cmap) dest.setUint32(record + 4, checksum(cmap));
    if (table.tag === 0x68656164) { // head
      if (table.bytes.length < 12) throw new Error('truncated font head table');
      head = offset;
      dest.setUint32(head + 8, 0);
      dest.setUint32(record + 4, checksum(out.subarray(offset, offset + Math.ceil(table.bytes.length / 4) * 4)));
    }
    offset += Math.ceil(table.bytes.length / 4) * 4;
  }
  if (head !== undefined) dest.setUint32(head + 8, (0xb1b0afba - checksum(out)) >>> 0);
  return out;
}

function checksum(data: Uint8Array): number {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let sum = 0;
  for (let i = 0; i < data.length; i += 4) sum = (sum + view.getUint32(i)) >>> 0;
  return sum;
}
