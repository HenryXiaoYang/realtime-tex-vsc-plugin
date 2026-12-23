import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DisplayList, Line } from '../src/protocol';
import { glyphText, readingOrder, sharedWords, words } from '../webview/textLayer';

const PT = 65536;
const size = 10 * PT;
const dl = { fonts: { '1': { id: 1, size } } } as unknown as DisplayList;

/** A line of `text` at baseline y; a space in `text` is a 3.3pt gap, every glyph 5pt wide. */
function line(text: string, y: number, tfm = false): Line {
  const items: Line['items'] = [];
  let x = 0;
  for (const ch of text) {
    if (ch === ' ') {
      x += 3.3 * PT;
      continue;
    }
    items.push(['g', 1, ch.codePointAt(0)!, tfm ? null : 1, x, y, 5 * PT, 0]);
    x += 5 * PT;
  }
  return { x: 0, y, w: x, h: 7 * PT, d: 2 * PT, items };
}

test('glyphs join into words, gaps into spaces, lines into line breaks', () => {
  const ws = words([
    { dl, line: line('Hello world', 100 * PT), dx: 0, dy: 0 },
    { dl, line: line('again', 112 * PT), dx: 0, dy: 0 },
  ]);
  assert.deepEqual(
    ws.map((w) => [w.text, w.eol]),
    [['Hello ', false], ['world', true], ['again', true]],
  );
  assert.equal(ws[0].w, 25 * PT);
});

test('glyph text: TFM ligature slots, Unicode ligatures, private-use variants', () => {
  assert.equal(glyphText(12, null), 'fi');
  assert.equal(glyphText(97, null), 'a');
  assert.equal(glyphText(0xfb01, 5), 'fi');
  assert.equal(glyphText(0xe123, 5), '');
  assert.equal(glyphText(0x4e2d, 5), '中');
});

test('a Type 1 slot takes the text the Host read from the glyph list', () => {
  assert.equal(glyphText(33, null), '!');
  assert.equal(glyphText(33, null, '→'), '→');
  assert.equal(glyphText(33, null, '∈'), '∈');
  assert.equal(glyphText(97, null, undefined), 'a');
  assert.equal(glyphText(11, null, undefined), 'ff');
});

test('words use the glyph names the font supplies', () => {
  const cmsy = {
    fonts: { '1': { id: 1, size, filename: 'cmsy10.pfb', name: 'cmsy10' } },
  } as unknown as DisplayList;
  const row = {
    dl: cmsy,
    line: { x: 0, y: 100 * PT, w: 20 * PT, h: 7 * PT, d: 2 * PT, items: [['g', 1, 33, null, 0, 100 * PT, 5 * PT, 0]] } as Line,
    dx: 0,
    dy: 0,
  };
  const text: Record<number, string> = { 33: '→' };
  const textOf = (dl: DisplayList, font: number, char: number) =>
    dl === cmsy && font === 1 ? text[char] : undefined;
  assert.deepEqual(words([row]).map((w) => w.text), ['!']);
  assert.deepEqual(words([row], textOf).map((w) => w.text), ['→']);
});

test('live rows take the place of the lines they replace', () => {
  const a = { dl, line: line('a', 100 * PT), dx: 0, dy: 0 };
  const c = { dl, line: line('c', 124 * PT), dx: 0, dy: 0 };
  const b = { dl, line: line('b', 0), dx: 0, dy: 112 * PT };
  assert.deepEqual(
    words(readingOrder([a, c], [b])).map((w) => w.text),
    ['a', 'b', 'c'],
  );
});

test('an edited line shares the words before and after it', () => {
  const page = (mid: string) => words(['one two', mid, 'one two'].map((t, i) => ({ dl, line: line(t, (100 + 12 * i) * PT), dx: 0, dy: 0 })));
  const a = page('red green blue');
  assert.deepEqual(sharedWords(a, page('red grey blue')), [3, 2]); // a shorter word moves the ones after it
  assert.deepEqual(sharedWords(a, page('red')), [2, 2]); // now the last of its line
  assert.deepEqual(sharedWords(a, page('red green blue')), [a.length, 0]);
  assert.deepEqual(sharedWords([], a), [0, 0]);
  const same = words([1, 2, 3].map(() => ({ dl, line: line('x', 0), dx: 0, dy: 0 })));
  assert.deepEqual(sharedWords(same, same.slice(1)), [2, 0]); // no word counted twice
});
