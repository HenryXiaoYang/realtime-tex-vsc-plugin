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
  range(start, 12);
  const signature = view.getUint32(start);
  if (signature !== 0x00010000 && signature !== 0x4f54544f && signature !== 0x74727565) {
    throw new Error('unsupported font collection outline format');
  }
  const numTables = view.getUint16(start + 4);
  range(start + 12, numTables * 16);
  const tables: { record: number; tag: number; offset: number; length: number }[] = [];
  let size = 12;
  for (let i = 0; i < numTables; i++) {
    const record = start + 12 + i * 16;
    const tag = view.getUint32(record);
    const offset = view.getUint32(record + 8);
    const length = view.getUint32(record + 12);
    range(offset, length);
    // A collection's digital signature is invalid for the extracted font.
    if (tag === 0x44534947) continue; // DSIG
    tables.push({ record, tag, offset, length });
    size += 16 + Math.ceil(length / 4) * 4;
  }
  if (!tables.length) throw new Error('empty font collection face');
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
    out.set(data.subarray(table.offset, table.offset + table.length), offset);
    if (table.tag === 0x68656164) { // head
      if (table.length < 12) throw new Error('truncated font head table');
      head = offset;
      dest.setUint32(head + 8, 0);
      dest.setUint32(record + 4, checksum(out.subarray(offset, offset + Math.ceil(table.length / 4) * 4)));
    }
    offset += Math.ceil(table.length / 4) * 4;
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
