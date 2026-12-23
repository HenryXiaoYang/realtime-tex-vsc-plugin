import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type HostPage, packPages, parseMessage, unpackPages } from '../src/pages';

// text that looks like the fields the pages are cut out by, once it is escaped
const TEXT = '],"pages_total":0},{"page":9,"dl":{,"lines":[],"other":[,"flags":é漢😀';
const dl = (n: number) => ({
  kind: 'page', unit: 'sp', fonts: { 1: { id: 1, name: `F${n}`, filename: TEXT } },
  lines: [{ x: n, y: 2, w: 3, h: 4, d: 5, items: [['g', 1, 65, 1, 2, 3, 4, 0], ['l', 'page', TEXT]] }],
  other: [['u', 'tikz', TEXT]], flags: { note: TEXT }, glyphs: 1, images_info: { 1: { file: `${TEXT}.png`, page: 1 } },
  width: 1, height: 2, depth: 0, page: n, page_width: 600 + n, page_height: 800, origin: [0, 0],
});
const layout = (...pages: number[]) => ({
  event: 'LayoutUpdate', versions: { layout_version: 1 },
  pages_changed: pages.map((page) => ({ page, exact: true, hash: page, dl: dl(page) })),
  pages_total: 3, placements: [{ par_id: 1, fragments: [{ page: 1 }, { page: 2 }] }], pdf_fallback: null, wall_ms: 1,
});
const none = (m: string) => assert.fail(m);
const pagesOf = (line: string, report: (m: string) => void = none) => parseMessage(line, report).pages_changed as HostPage[];

test('a layout is the same after it was cut into pages and packed for the preview', () => {
  for (const pages of [[1, 2, 3], [2], []]) {
    const ev = layout(...pages);
    const got = parseMessage(JSON.stringify(ev), none);
    const host = got.pages_changed as HostPage[];
    assert.deepEqual({ ...got, pages_changed: [] }, { ...ev, pages_changed: [] });
    assert.deepEqual(host.map((p) => [p.width, p.height, p.fonts, p.images_info]), pages.map((n) => [600 + n, 800, dl(n).fonts, dl(n).images_info]));
    for (const seen of [host, unpackPages(structuredClone(packPages(host)), none)]) {
      assert.deepEqual(seen.map(({ page, exact, hash, dl }) => ({ page, exact, hash, dl })), ev.pages_changed);
    }
  }
});

test('a long document is packed into plain Uint8Arrays, at most the 253 VS Code carries', () => {
  for (const count of [3, 300, 5000]) {
    const numbers = Array.from({ length: count }, (_, i) => i + 1);
    const packed = packPages(pagesOf(JSON.stringify(layout(...numbers))));
    assert.ok(packed.length <= 200);
    for (const { data } of packed) {
      assert.equal(data.constructor, Uint8Array);
      assert.equal(data.buffer.byteLength, data.length, 'VS Code sends the whole buffer');
    }
    assert.deepEqual(unpackPages(packed, none).map((p) => p.dl), numbers.map(dl));
  }
});

test('a layout with other fields around its pages is parsed whole', () => {
  const { event, ...rest } = layout(1, 2);
  const { lines, other, fonts, ...facts } = dl(1);
  for (const ev of [
    { ...rest, event },
    { ...layout(1), pages_changed: [{ page: 1, dl: dl(1), later: 1 }] },
    { ...layout(1), pages_changed: [{ page: 1, dl: { lines, other, fonts, ...facts } }] },
  ]) {
    const host = pagesOf(JSON.stringify(ev));
    assert.deepEqual(host.map((p) => p.fonts), ev.pages_changed.map((p) => p.dl.fonts));
    assert.deepEqual(unpackPages(packPages(host), none).map((p) => p.dl), ev.pages_changed.map((p) => p.dl));
  }
});

test('a layout with its fields in another order is parsed whole', () => {
  const ev = layout(1, 2);
  ev.pages_changed = ev.pages_changed.map((p) => ({ ...p, dl: Object.fromEntries(Object.entries(p.dl).reverse()) as typeof p.dl }));
  assert.deepEqual(unpackPages(packPages(pagesOf(JSON.stringify(ev))), none).map((p) => p.dl), [dl(1), dl(2)]);
});

test('an unreadable page is reported once and leaves the others alone', () => {
  const line = JSON.stringify(layout(1, 2, 3)).replace('"lines":[{"x":2,', '"lines":[{"x":,');
  const logs: string[] = [];
  const log = (m: string) => logs.push(m);
  const host = pagesOf(line, log);
  for (const pages of [unpackPages(packPages(host), log), host]) {
    logs.length = 0;
    assert.deepEqual([pages[0].dl, pages[2].dl], [dl(1), dl(3)]);
    assert.deepEqual([pages[1].dl.lines, pages[1].dl.lines], [[], []]);
    assert.deepEqual(pages.map((p) => p.exact), [true, false, true], 'drawn from the PDF when there is one');
    assert.equal(logs.length, 1);
    assert.match(logs[0], /^page 2: unreadable display list: SyntaxError/);
  }
  assert.throws(() => parseMessage(line.slice(0, -40), log), SyntaxError);
});
