import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ImageResource } from '../src/fontKey';

// webview/render.ts needs the DOM's types, which this project's tsconfig leaves out
interface Store {
  add(file: string, res: ImageResource): void;
  get(file: string): { kind: string; image?: string } | undefined;
}
const { ImageStore } = require('../webview/render') as { ImageStore: new (render: () => Promise<string>) => Store };

test('an overwritten image stays drawn until its new content is ready, and the newest content wins', async () => {
  const finish: ((name: string) => void)[] = [];
  const store = new ImageStore(() => new Promise((resolve) => finish.push(resolve)));
  const pdf = (): ImageResource => ({ kind: 'pdf', mime: 'application/pdf', data: new Uint8Array() });
  const settle = () => new Promise((r) => setImmediate(r));
  const drawn = () => {
    const im = store.get('fig.pdf')!;
    return im.kind === 'bitmap' ? im.image : im.kind;
  };
  store.add('fig.pdf', pdf());
  assert.equal(drawn(), 'pending');
  finish[0]('one');
  await settle();
  assert.equal(drawn(), 'one');
  store.add('fig.pdf', pdf());
  store.add('fig.pdf', pdf());
  assert.equal(drawn(), 'one');
  finish[2]('three');
  await settle();
  finish[1]('two');
  await settle();
  assert.equal(drawn(), 'three');
});
