import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import Module from 'node:module';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import type { FontResource, ImageResource } from '../src/fontKey';
import type { HostToWebview } from '../src/messages';
import { packPages } from '../src/pages';
import { LayoutLinkController, SerialQueue, type LayoutSnapshot } from '../src/preview/layoutLinks';
import type { DisplayList } from '../src/protocol';
import type { FoundImage } from '../src/resources';
import type { Session, SessionOutput } from '../src/session';

// The bundled production panel requires vscode, which is only available in the extension
// host. Stub that import synchronously and restore Node's loader before running any tests.
const loader = Module as unknown as { _load(request: string, ...args: unknown[]): unknown };
const originalLoad = loader._load;
let PreviewPanel: typeof import('../src/preview/panel').PreviewPanel;
try {
  loader._load = function (request, ...args) {
    return request === 'vscode' ? {} : originalLoad.call(this, request, ...args);
  };
  PreviewPanel = (require('../src/preview/panel') as typeof import('../src/preview/panel')).PreviewPanel;
} finally {
  loader._load = originalLoad;
}

interface PanelProbe {
  queue: SerialQueue;
  sentFonts: Set<string>;
  sentImages: Map<string, string>;
  missing: Set<string>;
  onOutput(s: Session, output: SessionOutput): void;
  resetPreview(): void;
  prepareLayout(snapshot: LayoutSnapshot<Session>): Promise<Uint8Array | null>;
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => { resolve = res; });
  return { promise, resolve };
}

const dl: DisplayList = { kind: 'paragraph', fonts: {}, lines: [], other: [], flags: [], width: 0, height: 0, depth: 0 };
const versions = { source_revision: 1, context_revision: 1, engine_generation: 1, layout_version: 1 };
const paragraph: SessionOutput = { kind: 'paragraph', ev: {
  event: 'ParagraphUpdate', par_id: 123, edit_id: 1, versions, status: 'ok', reasons: [], fragments: [],
  pagination_stale: false, context_stale: false, dl, diagnostics: [],
  timing: { total_us: 0, tex_us: 0, traverse_us: 0, pack_us: 0 },
} };
const layout: SessionOutput = { kind: 'layout', pdfPath: 'unused.pdf', keepFromRevision: null, ev: {
  event: 'LayoutUpdate', versions, compile: { state: 'Ok' }, convergence: { state: 'Converged' }, passes: 1,
  pages_changed: [{ page: 1, exact: true, hash: 1, dl, fonts: {}, json: new Uint8Array() }], pages_total: 1, placements: [],
  eligible_paragraphs: [], pdf_fallback: null, wall_ms: 0,
} };

for (const output of [paragraph, layout]) {
  test(`reset during ${output.kind} resource loading discards old messages and resource bookkeeping`, async () => {
    const entered = deferred();
    const release = deferred();
    const messages: HostToWebview[] = [];
    const logs: string[] = [];
    const session = { projectRoot: '' } as Session;
    const queue = new SerialQueue((e) => { throw e; });
    // Skip UI construction, but use the production panel methods, serial queue and layout
    // controller. Only the resource IO, webview transport and link extractor are fake.
    const panel = Object.create(PreviewPanel.prototype) as PanelProbe;
    let oldRequest = true;
    const links = new LayoutLinkController(queue, {
      async extract() { assert.fail('the reset layout must never extract links'); },
      cancel() {}, dispose() {},
    }, {
      prepare: (snapshot: LayoutSnapshot<Session>) => panel.prepareLayout(snapshot),
      layout: (message) => messages.push({ type: 'layout', ...message, pages: packPages(message.pages) }),
      overlays() {}, links() { assert.fail('unexpected links'); }, log: (m) => logs.push(m),
    });
    Object.assign(panel, {
      session, queue, links, disposed: false, ready: true, attachmentEpoch: 0,
      sentFonts: new Set<string>(), sentImages: new Map<string, string>(), missing: new Set<string>(),
      panel: { webview: { postMessage(message: HostToWebview) { messages.push(message); } } },
      host: {
        log: { appendLine(message: string) { logs.push(message); } },
        resources() {
          return {
            async fontsFor(): Promise<Map<string, FontResource>> {
              if (!oldRequest) return new Map([['new-font', { kind: 'sfnt', data: new Uint8Array() }]]);
              entered.resolve();
              await release.promise;
              return new Map([['old-font', { kind: 'missing', reason: 'old font' }]]);
            },
            changedImages: async () => new Map(),
            async imagesFor(): Promise<Map<string, FoundImage>> {
              return oldRequest ? new Map([['old-image', { res: { kind: 'missing', reason: 'old image' } }]]) : new Map();
            },
          };
        },
      },
    });
    try {
      panel.onOutput(session, output);
      await entered.promise;
      panel.resetPreview();
      release.resolve();
      await queue.idle();
      assert.deepEqual(messages.map((m) => m.type), ['reset']);
      assert.equal(panel.sentFonts.size, 0);
      assert.equal(panel.sentImages.size, 0);
      assert.equal(panel.missing.size, 0);
      assert.deepEqual(logs, []);

      // The same Session remains attached; fresh work after reset must still be delivered.
      oldRequest = false;
      panel.onOutput(session, paragraph);
      await queue.idle();
      assert.deepEqual(messages.map((m) => m.type), ['reset', 'resources', 'paragraph']);
      assert.deepEqual([...panel.sentFonts], ['new-font']);
    } finally {
      release.resolve();
      links.dispose();
    }
  });
}

test('a missing image is looked up again by the next update that uses it', async () => {
  const logs: string[] = [];
  const asked: string[][] = [];
  const session = { projectRoot: '', imageDirs: { project: '', outputs: [] } } as unknown as Session;
  const queue = new SerialQueue((e) => { throw e; });
  const panel = Object.create(PreviewPanel.prototype) as PanelProbe;
  const file = 'mermaid/rtex-serve-g1-mermaid-1.pdf';
  let exists = false;
  Object.assign(panel, {
    session, queue, disposed: false, ready: true, attachmentEpoch: 0,
    sentFonts: new Set<string>(), sentImages: new Map<string, string>(), missing: new Set<string>(),
    panel: { webview: { postMessage() {} } },
    host: {
      log: { appendLine(message: string) { logs.push(message); } },
      resources() {
        return {
          async fontsFor(): Promise<Map<string, FontResource>> { return new Map(); },
          async imagesFor(dls: readonly DisplayList[], have: ReadonlyMap<string, string>): Promise<Map<string, FoundImage>> {
            const want = dls.flatMap((d) => Object.values(d.images_info ?? {}).map((i) => i.file)).filter((f) => !have.has(f));
            asked.push(want);
            const res: ImageResource = exists
              ? { kind: 'pdf', mime: 'application/pdf', data: new Uint8Array() }
              : { kind: 'missing', reason: `image not found: ${file}` };
            return new Map(want.map((f) => [f, { res, version: '1' }]));
          },
        };
      },
    },
  });
  const ev = (paragraph as Extract<SessionOutput, { kind: 'paragraph' }>).ev;
  const withImage: SessionOutput = { kind: 'paragraph', ev: { ...ev, dl: { ...dl, images_info: { '1': { file } } } } };
  const update = async () => {
    panel.onOutput(session, withImage);
    await queue.idle();
  };
  await update();
  await update();
  assert.deepEqual(asked, [[file], [file]], 'asked again while missing');
  assert.deepEqual(logs, [`[images] image not found: ${file}`], 'logged once');
  assert.ok(panel.missing.has(`image:${file}`));
  assert.equal(panel.sentImages.size, 0);
  exists = true;
  await update();
  assert.deepEqual([...panel.sentImages.keys()], [file]);
  assert.equal(panel.missing.size, 0);
  await update();
  assert.deepEqual(asked.at(-1), [], 'not asked again once found');
});

test('an overwritten image is sent again, with the PDF, by a layout that changed no page', async () => {
  const file = 'img/fig.pdf';
  const dir = await mkdtemp(path.join(tmpdir(), 'rtex-panel-'));
  try {
    const pdfPath = path.join(dir, 'layout-2.pdf');
    await writeFile(pdfPath, '%PDF-1.4\n%%EOF\n');
    const messages: HostToWebview[] = [];
    const session = { imageDirs: { project: '', outputs: [] } } as unknown as Session;
    const panel = Object.create(PreviewPanel.prototype) as PanelProbe;
    let version = '1';
    const image = (): FoundImage => ({ res: { kind: 'pdf', mime: 'application/pdf', data: new Uint8Array([Number(version)]) }, version });
    Object.assign(panel, {
      session, disposed: false, ready: true, attachmentEpoch: 0,
      sentFonts: new Set<string>(), sentImages: new Map([[file, '1']]), missing: new Set<string>(),
      panel: { webview: { postMessage(message: HostToWebview) { messages.push(message); } } },
      host: {
        log: { appendLine() {} },
        resources: () => ({
          fontsFor: async () => new Map(),
          imagesFor: async () => new Map(),
          changedImages: async (have: ReadonlyMap<string, string>) => new Map(have.get(file) === version ? [] : [[file, image()]]),
        }),
      },
    });
    const snapshot: LayoutSnapshot<Session> = {
      context: session, engineVersion: 2, pdfPath, pages: [], pagesTotal: 1, placements: [], overlays: [],
      keepFromRevision: null, full: false, pdfFallback: false,
    };
    assert.equal(await panel.prepareLayout(snapshot), null);
    assert.deepEqual(messages, []);
    version = '2';
    assert.ok(await panel.prepareLayout(snapshot), 'pages drawn from the PDF need the new one');
    assert.deepEqual(messages, [{ type: 'resources', fonts: [], images: [[file, image().res]] }]);
    assert.equal(panel.sentImages.get(file), '2');
    assert.equal(await panel.prepareLayout(snapshot), null, 'sent once');
    assert.equal(messages.length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
