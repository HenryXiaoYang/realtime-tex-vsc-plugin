import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { FIRST_GLYPH_CHAR, glyphIndexedSfnt, standaloneSfnt } from '../src/sfnt';
import { ResourceLoader } from '../src/resources';
import { fontKey } from '../src/fontKey';
import type { DisplayList, FontDesc } from '../src/protocol';

const opentype = require('opentype.js');

function font(name: string, width: number): Uint8Array {
  const outline = new opentype.Path();
  outline.moveTo(0, 0);
  outline.lineTo(width, 0);
  outline.lineTo(0, 700);
  outline.close();
  return new Uint8Array(new opentype.Font({
    familyName: name, styleName: 'Regular', unitsPerEm: 1000, ascender: 800, descender: -200,
    glyphs: [new opentype.Glyph({ name: '.notdef', advanceWidth: 500, path: new opentype.Path() }),
      new opentype.Glyph({ name: 'A', unicode: 65, advanceWidth: width, path: outline })],
  }).toArrayBuffer());
}

/** Build a v2 collection with shared tables, including faces with CFF outlines. */
function collection(fonts: Uint8Array[]): Uint8Array {
  const headerSize = 12 + fonts.length * 4 + 12;
  const size = headerSize + fonts.reduce((n, f) => n + f.length, 0);
  const out = new Uint8Array(size);
  const dest = new DataView(out.buffer);
  dest.setUint32(0, 0x74746366);
  dest.setUint32(4, 0x00020000);
  dest.setUint32(8, fonts.length);
  let offset = headerSize;
  const shared = new Map<string, number>();
  for (const [face, data] of fonts.entries()) {
    const view = new DataView(data.buffer);
    dest.setUint32(12 + face * 4, offset);
    out.set(data, offset);
    for (let i = 0; i < view.getUint16(4); i++) {
      const record = 12 + i * 16;
      const start = view.getUint32(record + 8);
      const length = view.getUint32(record + 12);
      const key = `${view.getUint32(record)}:${Buffer.from(data.subarray(start, start + length)).toString('base64')}`;
      const tableOffset = shared.get(key) ?? offset + start;
      shared.set(key, tableOffset);
      dest.setUint32(offset + record + 8, tableOffset);
    }
    offset += data.length;
  }
  return out;
}

const fonts = [font('First', 400), font('Second', 700)];
const ttc = collection(fonts);

test('extracts the selected LuaTeX face, relocates shared tables, and preserves glyph indices', () => {
  // Exercise Uint8Array views that do not start at the beginning of their buffer.
  const padded = new Uint8Array(ttc.length + 7);
  padded.set(ttc, 7);
  for (const [subfont, expected] of [[undefined, 400], [null, 400], [0, 400], [1, 400], [2, 700]] as const) {
    const data = standaloneSfnt(padded.subarray(7), subfont);
    const parsed = opentype.parse(data.buffer);
    assert.equal(parsed.charToGlyphIndex('A'), 1);
    assert.equal(parsed.glyphs.get(1).advanceWidth, expected);
    assert.equal(parsed.glyphs.get(1).getPath().commands.length, 4);
    const view = new DataView(data.buffer);
    let sum = 0;
    for (let i = 0; i < data.length; i += 4) sum = (sum + view.getUint32(i)) >>> 0;
    assert.equal(sum, 0xb1b0afba, 'standalone font checksum');
  }
  assert.equal(standaloneSfnt(fonts[0]), fonts[0], 'standalone fonts pass through');
});

test('rejects invalid faces and truncated or corrupt collection offsets', () => {
  for (const face of [-1, 1.5, NaN, 3]) assert.throws(() => standaloneSfnt(ttc, face), /invalid.*subfont/);
  for (const length of [4, 11, 20, 40]) assert.throws(() => standaloneSfnt(ttc.subarray(0, length)), /truncated/);
  const broken = ttc.slice();
  const view = new DataView(broken.buffer);
  const directory = view.getUint32(12);
  view.setUint32(directory + 12 + 8, broken.length);
  assert.throws(() => standaloneSfnt(broken), /truncated/);
});

test('resource loader accepts TTC/OTC, caches each face separately, and reports invalid collections', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'rtex-ttc-'));
  try {
    for (const ext of ['TTC', 'otc']) {
      const filename = path.join(root, `collection.${ext}`);
      await writeFile(filename, ttc);
      const descs = [1, 2, 3].map((subfont): FontDesc => ({ id: subfont, filename, subfont, size: 655360 }));
      const dl = { fonts: Object.fromEntries(descs.map((d) => [d.id, d])) } as unknown as DisplayList;
      const loader = new ResourceLoader(process.env);
      const resources = await loader.fontsFor([dl], new Set());
      for (const [i, expected] of [400, 700].entries()) {
        const res = resources.get(fontKey(descs[i]));
        assert.equal(res?.kind, 'sfnt');
        if (res?.kind !== 'sfnt') throw new Error('missing font');
        assert.equal(opentype.parse(res.data.buffer).glyphs.get(1).advanceWidth, expected);
      }
      const missing = resources.get(fontKey(descs[2]));
      assert.equal(missing?.kind, 'missing');
      if (missing?.kind === 'missing') assert.match(missing.reason, /invalid.*subfont/);
      assert.equal((await loader.fontsFor([dl], new Set(resources.keys()))).size, 0);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('browser character map addresses shaped glyph IDs, including glyphs with no source character', () => {
  const glyph = (name: string, width: number, unicode?: number) =>
    new opentype.Glyph({ name, unicode, advanceWidth: width, path: new opentype.Path() });
  const source = new Uint8Array(new opentype.Font({
    familyName: 'Ligatures', styleName: 'Regular', unitsPerEm: 1000, ascender: 800, descender: -200,
    glyphs: [glyph('.notdef', 500), glyph('f', 300, 102), glyph('f_f', 570)],
  }).toArrayBuffer());
  const original = source.slice();
  const browser = opentype.parse(glyphIndexedSfnt(source, 3).buffer);
  for (const [id, width] of [[1, 300], [2, 570]]) {
    const privateChar = String.fromCodePoint(FIRST_GLYPH_CHAR + id - 1);
    assert.equal(browser.charToGlyphIndex(privateChar), id);
    assert.equal(browser.glyphs.get(id).advanceWidth, width);
  }
  assert.equal(browser.charToGlyphIndex('f'), 0);
  assert.deepEqual(source, original, 'the source font still supplies the outline fallback');
});
