// Integration suite, run inside the VS Code extension host by runTest.ts.
import { execFile } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import type { Api } from '../../src/extension';
import { activeManaged, installedRelease, releaseBinary } from '../../src/config';
import { installRelease } from '../../src/prebuilt';
import { pathToFileURL } from 'url';
import { glyphTextOf, unitRows, unitRowsAcross } from '../../src/glyphMap';
import { pdfContentBox } from '../../webview/links';
import { pdfWords } from '../../webview/pdfText';
import type { PreviewModel } from '../../webview/model';
import type { HostToWebview, PdfWord } from '../../src/messages';
import { clickEveryWord, stressDoc } from './stress';
import { runTask, sq } from '../../src/setup';

const shots = process.env.RTEX_E2E_OUT ?? '';

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(what: string, cond: () => boolean, timeoutMs = 60000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
}

function screenshot(name: string): Promise<void> {
  if (!shots || !process.env.DISPLAY) return Promise.resolve();
  mkdirSync(shots, { recursive: true });
  return new Promise((resolve) => execFile('import', ['-window', 'root', path.join(shots, name)], () => resolve()));
}

async function insertAfter(doc: vscode.TextDocument, needle: string, text: string): Promise<void> {
  const editor = await vscode.window.showTextDocument(doc, vscode.ViewColumn.One);
  const at = doc.positionAt(doc.getText().indexOf(needle) + needle.length);
  await editor.edit((e) => e.insert(at, text));
}

/** The PDF text of `pages` of `pdf`, placed as the preview places it (webview/pdf.ts pdfPageWords). */
async function pdfPagesText(extPath: string, pdf: string, model: PreviewModel, pages: number[]): Promise<Map<number, PdfWord[]>> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const lib = (await import('pdfjs-dist/legacy/build/pdf.mjs')) as any;
  lib.GlobalWorkerOptions.workerSrc = pathToFileURL(path.join(extPath, 'dist', 'pdf.worker.mjs')).href;
  const doc = await lib.getDocument({ data: new Uint8Array(readFileSync(pdf)), isEvalSupported: false, disableFontFace: true, verbosity: 0 }).promise;
  const out = new Map<number, PdfWord[]>();
  for (const n of pages) {
    const pu = model.pages.get(n)!;
    const [w, h] = [pu.dl.page_width!, pu.dl.page_height!];
    const page = await doc.getPage(n);
    const vp1 = page.getViewport({ scale: 1 });
    const box = pdfContentBox(w, h, vp1.width / vp1.height);
    const scale = box ? box.w / vp1.width : Math.min(w / vp1.width, h / vp1.height);
    out.set(n, pdfWords((await page.getTextContent()).items, page.getViewport({ scale }).transform, scale));
  }
  await doc.destroy();
  return out;
}

/** A PDF figure: a 200×100 rectangle in `rgb`. */
function rectanglePdf(rgb: string): Buffer {
  const draw = `${rgb} rg 0 0 200 100 re f`;
  const objects = [
    '<</Type/Catalog/Pages 2 0 R>>',
    '<</Type/Pages/Kids[3 0 R]/Count 1>>',
    '<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 100]/Resources<<>>/Contents 4 0 R>>',
    `<</Length ${draw.length}>>\nstream\n${draw}\nendstream`,
  ];
  let out = '%PDF-1.4\n';
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  objects.forEach((o, i) => {
    xref += `${String(out.length).padStart(10, '0')} 00000 n \n`;
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  return Buffer.from(`${out}${xref}trailer<</Size ${objects.length + 1}/Root 1 0 R>>\nstartxref\n${out.length}\n%%EOF\n`);
}

export async function run(): Promise<void> {
  try {
    await steps();
  } catch (e) {
    const s = vscode.extensions.getExtension<Api>('henryxiaoyang.realtime-tex')?.exports.session();
    console.log('[e2e] status at failure:', JSON.stringify(s?.status));
    await screenshot('failure.png');
    throw e;
  }
}

async function steps(): Promise<void> {
  const ext = vscode.extensions.getExtension<Api>('henryxiaoyang.realtime-tex')!;
  const api = await ext.activate();
  const folder = vscode.workspace.workspaceFolders![0].uri.fsPath;
  const steps: string[] = [];
  const step = (s: string) => {
    steps.push(s);
    console.log(`[e2e] ✓ ${s}`);
  };

  // a clean window for the screenshots
  for (const c of ['workbench.action.closeAuxiliaryBar', 'workbench.action.closeSidebar', 'workbench.action.closePanel']) {
    await vscode.commands.executeCommand(c).then(undefined, () => undefined);
  }

  // 1. open an included file and the preview: the main file is found through \input
  const intro = await vscode.workspace.openTextDocument(path.join(folder, 'intro.tex'));
  await vscode.window.showTextDocument(intro, vscode.ViewColumn.One);
  await vscode.commands.executeCommand('realtimeTex.openPreview');
  await waitFor('a session', () => api.session() !== undefined, 10000);
  const s = api.session()!;
  if (path.basename(s.mainFile) !== 'main.tex') throw new Error(`main file ${s.mainFile}`);
  step('main file found through \\input');
  await waitFor('the first layout', () => s.status.phase === 'live' && s.model.hasLayout, 120000);
  step(`first layout: ${s.model.pagesTotal} page(s)`);
  // type once the layout has settled, as a person would (an edit made while the layout is
  // still catching up goes to the full compile)
  await waitFor('the layout to settle', () => s.status.convergence?.state === 'Converged' && !s.status.pending, 120000);
  await sleep(1500);
  await vscode.commands.executeCommand('notifications.clearAll');
  await screenshot('1-preview.png');

  // 2. a keystroke in the main file takes the fast path
  const main = await vscode.workspace.openTextDocument(path.join(folder, 'main.tex'));
  await insertAfter(main, 'This paragraph is typeset', ' live and instantly');
  await waitFor('a fast update', () => s.status.lastFastMs !== undefined && s.model.overlays.size > 0, 30000);
  step(`fast update in ${s.status.lastFastMs!.toFixed(2)} ms`);
  await sleep(800);
  await screenshot('2-fast-edit.png');
  // the gutter marks the edited paragraph live and the preamble as waiting for the full compile
  const marks = await s.liveMarks(main);
  const at = (needle: string) => {
    const b = Buffer.byteLength(main.getText().slice(0, main.getText().indexOf(needle)));
    return marks.find((m) => m.span.range.start <= b && b < m.span.range.end)?.kind;
  };
  if (at('This paragraph is typeset') !== 'live') throw new Error(`edited paragraph marked ${at('This paragraph is typeset')}`);
  if (at('\\documentclass') !== 'full') throw new Error(`preamble marked ${at('\\documentclass')}`);
  step(`gutter: ${marks.filter((m) => m.kind === 'live').length} live part(s), ${marks.filter((m) => m.kind === 'full').length} on the full compile`);

  // 3. cursor → preview and preview → source
  const editor = await vscode.window.showTextDocument(main, vscode.ViewColumn.One);
  const pos = main.positionAt(main.getText().indexOf('A second paragraph') + 5);
  editor.selection = new vscode.Selection(pos, pos);
  if (!(await s.revealInPreview(main, pos, true))) throw new Error('revealInPreview failed');
  step('cursor position shown in the preview');
  await sleep(700);
  await screenshot('2b-cursor-caret.png');
  const placements = s.placements();
  const [parId, frags] = [...placements].find(([, f]) => f.length > 0)!;
  const f = frags[0];
  if (!(await s.jumpToSource(f.page, f.xs[0], f.baselines[0]))) throw new Error('jumpToSource failed');
  const active = vscode.window.activeTextEditor!;
  step(`preview click on unit ${parId} opened ${path.basename(active.document.fileName)}:${active.selection.active.line + 1}`);
  // a click on a word puts the cursor on that character: plain text, a live paragraph, text in
  // a macro argument and a list, text after a source line break, an \input file, table cells
  // [preview text, the word clicked in it, source text the word follows]
  const probes: [string, string, string][] = [
    ['A second paragraph', 'second', 'A '],
    ['live and instantly', 'instantly', 'typeset live and '],
    ['colour', 'colour', '{blue}{'],
    ['figures and tables', 'tables', 'figures and '],
    ['wrap over two lines', 'over', 'wrap\n'],
    ['Text from an included file', 'included', 'Text from an '],
    ['echo', 'echo', 'delta & '],
    ['india', 'india', 'hotel & '],
  ];
  for (const [context, word, before] of probes) {
    let where: { page: number; x: number; y: number } | undefined;
    for (let n = 1; n <= s.model.pagesTotal && !where; n++) {
      for (const rows of unitRows(s.model, n).values()) {
        const gt = glyphTextOf(rows);
        const k = gt.text.indexOf(context);
        const g = k >= 0 && gt.glyphs.find((g) => g.start === k + context.indexOf(word) + 1);
        if (g) where = { page: n, x: g.x + g.adv * 0.25, y: g.y };
      }
    }
    if (!where) throw new Error(`no glyphs for "${context}" in the preview`);
    if (!(await s.jumpToSource(where.page, where.x, where.y))) throw new Error(`jumpToSource failed on "${word}"`);
    const ed = vscode.window.activeTextEditor!;
    const text = ed.document.getText();
    // the fixture is checked out with CRLF on Windows
    const b = ed.document.eol === vscode.EndOfLine.CRLF ? before.replace(/\n/g, '\r\n') : before;
    if (!text.includes(b + word)) throw new Error(`no ${JSON.stringify(b + word)} in the source`);
    const want = text.indexOf(b + word) + b.length + 1;
    const got = ed.document.offsetAt(ed.selection.active);
    if (got !== want) throw new Error(`click on "${word}" landed at ${JSON.stringify(text.slice(got - 10, got))}|${JSON.stringify(text.slice(got, got + 10))}, want offset ${want}, got ${got}`);
  }
  step(`a click on a word lands on that character (${probes.length} probes)`);

  // 4. an error shows up in the Problems panel, and goes away when fixed. A failed live
  // compile carries no display list: installing it would blank the paragraph, so the block
  // would flash away and back on every keystroke that does not parse.
  const rowsBefore = new Map([...s.model.overlays].map(([id, ov]) => [id, ov.fragments.length] as const));
  await insertAfter(main, 'A second paragraph refers', ' \\undefinedmacroxyz{}');
  await waitFor('an error diagnostic', () => vscode.languages.getDiagnostics(main.uri).some((d) => d.severity === vscode.DiagnosticSeverity.Error), 60000);
  step('LaTeX error reported as a diagnostic');
  const blanked = [...rowsBefore].filter(([id, n]) => n > 0 && (s.model.overlays.get(id)?.fragments.length ?? 0) === 0);
  if (blanked.length) throw new Error(`the error blanked paragraph(s) ${blanked.map(([id]) => id).join(", ")}: the preview must keep the last good rows`);
  step('a failed live compile keeps the last good rows');
  await sleep(500);
  await screenshot('3-error.png');
  const ed2 = await vscode.window.showTextDocument(main, vscode.ViewColumn.One);
  const start = main.getText().indexOf(' \\undefinedmacroxyz{}');
  await ed2.edit((e) => e.delete(new vscode.Range(main.positionAt(start), main.positionAt(start + ' \\undefinedmacroxyz{}'.length))));
  await waitFor('the error to clear', () => !vscode.languages.getDiagnostics(main.uri).some((d) => d.severity === vscode.DiagnosticSeverity.Error), 60000);
  step('diagnostic cleared after the fix');

  // 5. a TikZ page is shown from the PDF (pdf.js under the webview's CSP)
  if (s.model.pagesTotal >= 2) {
    const pageTwo = s.model.pages.get(2);
    if (pageTwo?.exact) throw new Error('the TikZ page should be degraded');
    await api.panel()!.panel.webview.postMessage({ type: 'reveal', page: 2, x: 0, y: 0, force: true });
    await sleep(2500);
    await screenshot('4-pdf-fallback.png');
    step('TikZ page shown from the PDF');
  }

  // 6. export
  const pdf = await s.exportPdf();
  if (!pdf || !existsSync(pdf)) throw new Error(`export produced no PDF (${pdf})`);
  step(`exported ${path.basename(pdf)}`);

  // a click on a TikZ label, text only the PDF has, lands on the label in the source. The
  // preview reads the page's PDF text the same way (webview/pdf.ts pdfPageWords).
  if (s.model.pagesTotal >= 2) {
    const words = (await pdfPagesText(ext.extensionPath, pdf, s.model, [2])).get(2)!;
    // the PDF's text sits where the display list draws the same text
    const fromPdf = words.find((x) => x.text.startsWith('TikZ'));
    const fromDl = [...unitRows(s.model, 2).values()].map((rows) => glyphTextOf(rows)).find((gt) => gt.text.startsWith('TikZ'))?.glyphs[0];
    if (!fromPdf || !fromDl || Math.abs(fromPdf.x - fromDl.x) > 65536 || Math.abs(fromPdf.y - fromDl.y) > 65536) {
      throw new Error(`PDF text at ${JSON.stringify(fromPdf)}, display list at ${JSON.stringify(fromDl && [fromDl.x, fromDl.y])}`);
    }
    const label = words.find((x) => x.text.includes('x') && x.y > fromPdf.y + 20 * 65536);
    if (!label) throw new Error(`no TikZ label in the PDF text: ${JSON.stringify(words.map((x) => x.text))}`);
    const k = Array.from(label.text).indexOf('x');
    const adv = label.w / Array.from(label.text).length;
    if (!(await s.jumpToSource(2, label.x + (k + 0.3) * adv, label.y - label.size * 0.3, words))) throw new Error('jumpToSource failed on the TikZ label');
    const ed = vscode.window.activeTextEditor!;
    const got = ed.document.offsetAt(ed.selection.active);
    const want = ed.document.getText().indexOf('x/2');
    if (got !== want) throw new Error(`TikZ label click landed at ${JSON.stringify(ed.document.getText().slice(got - 10, got + 10))}, offset ${got}, want ${want}`);
    step('a click on a TikZ label lands on its source');
  }

  // 7. a full compile that fails after the first layout keeps the pages. RTEX_E2E_SKIP_FAILED_PASS=1
  // skips it: rtex (e5cab6a through b858819) reports the body-only pass after a breaking preamble edit as Ok
  // with the previous pages
  if (!process.env.RTEX_E2E_SKIP_FAILED_PASS) {
    const pagesBefore = s.model.pagesTotal;
    await insertAfter(main, '\\usepackage{tikz}', '\n\\stop');
    await waitFor('a failed full compile', () => s.status.compile?.state === 'Failed', 120000);
    if (s.model.pagesTotal !== pagesBefore) throw new Error(`pages dropped: ${pagesBefore} -> ${s.model.pagesTotal}`);
    step(`failed compile kept the ${pagesBefore} page(s) on screen`);
    await sleep(800);
    await screenshot('4b-failed-pass-banner.png');
    const ed3 = await vscode.window.showTextDocument(main, vscode.ViewColumn.One);
    const bad = main.getText().indexOf('\n\\stop');
    await ed3.edit((e) => e.delete(new vscode.Range(main.positionAt(bad), main.positionAt(bad + '\n\\stop'.length))));
    await waitFor('a good full compile again', () => s.status.compile?.state === 'Ok', 120000);
    step('recovered after the preamble was fixed');
  }

  // 7b. a second main file gets its own preview and engine; the first one keeps running (#22)
  {
    const otherFile = path.join(folder, 'other.tex');
    await vscode.workspace.fs.writeFile(vscode.Uri.file(otherFile), Buffer.from('\\documentclass{article}\n\\begin{document}\nAnother document, previewed beside the first.\n\\end{document}\n'));
    const otherDoc = await vscode.workspace.openTextDocument(otherFile);
    await vscode.window.showTextDocument(otherDoc, vscode.ViewColumn.One);
    const firstPanel = api.panel()!;
    // this one opens to the left of its source (#32)
    const settings = vscode.workspace.getConfiguration('realtimeTex');
    await settings.update('preview.editorGroup', 'left', vscode.ConfigurationTarget.Global);
    await vscode.commands.executeCommand('realtimeTex.openPreview');
    await waitFor('a session for other.tex', () => api.session()?.mainFile === otherFile, 10000);
    const so = api.session()!;
    const otherPanel = api.panel()!;
    if (otherPanel === firstPanel) throw new Error('other.tex replaced the first preview');
    await waitFor('the preview left of other.tex', () => otherPanel.panel.viewColumn === 1 && vscode.window.activeTextEditor?.document === otherDoc && vscode.window.activeTextEditor.viewColumn === 2, 10000);
    await settings.update('preview.editorGroup', undefined, vscode.ConfigurationTarget.Global);
    step('preview.editorGroup "left" opens the preview left of its source, focus stays in the source');
    await waitFor('its first layout', () => so.status.phase === 'live' && so.model.hasLayout, 120000);
    await waitFor('its layout to settle', () => so.status.convergence?.state === 'Converged' && !so.status.pending, 120000);
    if (!s.running || firstPanel.attached !== s) throw new Error('the first preview lost its engine');
    // in the source's own group: insertAfter's column One now holds the preview
    await vscode.window.activeTextEditor!.edit((e) => e.insert(otherDoc.positionAt(otherDoc.getText().indexOf('Another document') + 'Another document'.length), ' typed'));
    await waitFor('a fast update in other.tex', () => so.status.lastFastMs !== undefined, 30000);
    // the main file of another preview is not part of this one
    if ((s as unknown as { shadows: Map<string, { text: string }> }).shadows.get('other.tex')?.text.includes(' typed')) throw new Error('main.tex got the edits of other.tex');
    step(`two previews side by side, fast update in the second in ${so.status.lastFastMs!.toFixed(2)} ms`);
    await sleep(800);
    await screenshot('4c-two-previews.png');
    otherPanel.panel.dispose();
    await waitFor('the second engine to stop', () => !so.running, 10000);
    if (!s.running) throw new Error('closing the second preview stopped the first');
    await vscode.window.showTextDocument(main, vscode.ViewColumn.One);
    // a second main file in the folder would change which main file the next steps find
    await vscode.workspace.fs.delete(vscode.Uri.file(otherFile));
    step('closing one preview leaves the other running');
  }

  // 8. closing the preview stops the engine
  api.panel()!.panel.dispose();
  await waitFor('the engine to stop', () => !s.running, 10000);
  step('engine stopped when the preview closed');

  // 8b. Preview This File Only: a file without \documentclass, in the template, from the main folder
  const part = path.join(folder, 'chapters', 'part.tex');
  await vscode.workspace.fs.writeFile(vscode.Uri.file(part), Buffer.from('\\section{A part}\nA part previewed on its own, with $x^2$ inline.\n'));
  const partDoc = await vscode.workspace.openTextDocument(part);
  await vscode.window.showTextDocument(partDoc, vscode.ViewColumn.One);
  await vscode.commands.executeCommand('realtimeTex.previewFile');
  const wrapper = path.join(folder, '.rtex-preview.tex');
  await waitFor('a session for the wrapper', () => api.session()?.mainFile === wrapper, 10000);
  const sp = api.session()!;
  if (!readFileSync(wrapper, 'utf8').includes('\\input{chapters/part.tex}')) throw new Error(`wrapper: ${readFileSync(wrapper, 'utf8')}`);
  await waitFor('its first layout', () => sp.status.phase === 'live' && sp.model.hasLayout, 120000);
  await waitFor('the layout to settle', () => sp.status.convergence?.state === 'Converged' && !sp.status.pending, 120000);
  await insertAfter(partDoc, 'previewed on its own', ' and live');
  await waitFor('a fast update in the part', () => sp.status.lastFastMs !== undefined, 30000);
  step(`file previewed alone (${sp.model.pagesTotal} page(s)), fast update in ${sp.status.lastFastMs!.toFixed(2)} ms`);
  api.panel()!.panel.dispose();
  await waitFor('the wrapper to go', () => !sp.running && !existsSync(wrapper), 10000);
  step('wrapper removed when the preview closed');

  // 8c. every word of a document of hard constructs (tables, TikZ, floats, footnotes, math,
  // minipages, verbatim, …): a click on each character lands on that character in the source
  {
    const stress = stressDoc();
    const file = path.join(folder, 'stress', 'stress.tex');
    await vscode.workspace.fs.writeFile(vscode.Uri.file(file), Buffer.from(stress.tex));
    const stressDocument = await vscode.workspace.openTextDocument(file);
    await vscode.window.showTextDocument(stressDocument, vscode.ViewColumn.One);
    await vscode.commands.executeCommand('realtimeTex.previewFile');
    await waitFor('a session for the stress document', () => api.session()?.mainFile === file, 10000);
    const ss = api.session()!;
    await waitFor('its first layout', () => ss.status.phase === 'live' && ss.model.hasLayout, 120000);
    await waitFor('the layout to settle', () => ss.status.convergence?.state === 'Converged' && !ss.status.pending, 120000);
    const degraded = [...ss.model.pages.values()].filter((p) => !p.exact).map((p) => p.page);
    const stressPdf = degraded.length ? await ss.exportPdf() : undefined;
    const pdfText = stressPdf ? await pdfPagesText(ext.extensionPath, stressPdf, ss.model, degraded) : new Map<number, PdfWord[]>();
    const { clicks, misses, unseen, carets, caretMisses } = await clickEveryWord(
      ss.model,
      stressDocument.getText(),
      stress,
      pdfText,
      (page, x, y, t) => ss.sourceAt(page, x, y, t),
      (offset) => ss.previewTargetAt(stressDocument, offset),
    );
    const byConstruct = new Map<string, number>();
    for (const m of misses) byConstruct.set(m.construct, (byConstruct.get(m.construct) ?? 0) + 1);
    console.log(`[e2e] stress: ${clicks} clicks on ${stress.words.size - unseen.length} words, ${misses.length} misses ${JSON.stringify([...byConstruct])}, unseen ${JSON.stringify(unseen)}`);
    for (const m of misses.slice(0, 60)) console.log(`[e2e]   miss ${m.word}[${m.char}] (${m.construct}): ${m.got}`);
    const caretBy = new Map<string, number>();
    for (const m of caretMisses) caretBy.set(m.construct, (caretBy.get(m.construct) ?? 0) + 1);
    console.log(`[e2e] stress carets: ${carets} cursor positions, ${caretMisses.length} misses ${JSON.stringify([...caretBy])}`);
    for (const m of caretMisses.slice(0, 60)) console.log(`[e2e]   caret miss ${m.word}[${m.char}] (${m.construct}): ${m.got}`);
    if (misses.length || unseen.length || caretMisses.length) {
      throw new Error(`${misses.length} click(s) and ${caretMisses.length} caret(s) missed, ${unseen.length} word(s) not found in the preview`);
    }
    api.panel()!.panel.dispose();
    await waitFor('the engine to stop', () => !ss.running, 10000);
    step(`every word of the stress document maps both ways exactly (${clicks} clicks, ${carets} carets, ${degraded.length} page(s) from the PDF)`);
  }

  // 8d. math symbols map both ways to the commands that print them (#41): the same equations
  // twice in one unit (displays, then an align on the next page), so each page's part of it
  // also matches the other copy
  {
    const eq = (rel: string) => String.raw`\sum_{i=1}^{n} \alpha_i^2 ${rel} \sum_{i=1}^{n} \beta_i`;
    const tex = String.raw`\documentclass{article}
\usepackage[paperwidth=90mm,paperheight=62mm,margin=4mm]{geometry}
\usepackage{amsmath}
\begin{document}
$$
${eq('=')}
$$
$$
${eq('=')}^2
$$
$$
\frac{1}{n}${eq('=')}
$$
then
\begin{align*}
${eq('&=')} \\
${eq('&=')}^2 \\
\frac{1}{n}${eq('&=')}
\end{align*}
\end{document}
`;
    const file = path.join(folder, 'math', 'math.tex');
    await vscode.workspace.fs.writeFile(vscode.Uri.file(file), Buffer.from(tex));
    const mathDoc = await vscode.workspace.openTextDocument(file);
    await vscode.window.showTextDocument(mathDoc, vscode.ViewColumn.One);
    await vscode.commands.executeCommand('realtimeTex.openPreview');
    await waitFor('a session for the math document', () => api.session()?.mainFile === file, 10000);
    const sm = api.session()!;
    await waitFor('its first layout', () => sm.status.phase === 'live' && sm.model.hasLayout, 120000);
    await waitFor('the layout to settle', () => sm.status.convergence?.state === 'Converged' && !sm.status.pending, 120000);
    await sleep(1000); // the preview has asked for its fonts: their glyph names give the symbols
    const unit = [...sm.model.placements.keys()].map((id) => unitRowsAcross(sm.model, id)).find((u) => glyphTextOf(u.rows, sm.glyphTextOf).text.includes('∑'));
    if (!unit) throw new Error('no unit with a ∑ in the preview');
    const gt = glyphTextOf(unit.rows, sm.glyphTextOf);
    const bad: string[] = [];
    let checked = 0;
    for (const [cmd, ch] of [['\\sum', '∑'], ['\\alpha', 'α'], ['\\beta', 'β']]) {
      const glyphs = gt.glyphs.filter((g) => g.text === ch);
      const offsets: number[] = [];
      for (let k = tex.indexOf(cmd); k >= 0; k = tex.indexOf(cmd, k + 1)) offsets.push(k);
      if (glyphs.length !== offsets.length || !glyphs.length) throw new Error(`${offsets.length} ${cmd} in the source, ${glyphs.length} ${ch} in the preview`);
      for (const [k, off] of offsets.entries()) {
        const g = glyphs[k];
        const page = unit.pages[g.row];
        checked++;
        const t = await sm.previewTargetAt(mathDoc, off + 1);
        if (!t?.size || t.page !== page || Math.abs(t.x - g.x) > 1 || Math.abs(t.y - g.y) > 1) bad.push(`caret for ${cmd} #${k}: ${JSON.stringify(t)}, glyph on page ${page} at ${g.x},${g.y}`);
        const at = await sm.sourceAt(page, g.x + g.adv / 4, g.y - g.size / 4);
        if (at?.offset !== off) bad.push(`click on ${ch} #${k}: offset ${at?.offset} (${JSON.stringify(tex.slice(at?.offset ?? 0, (at?.offset ?? 0) + 8))}), want ${off}`);
      }
    }
    if (new Set(unit.pages).size < 2) throw new Error(`the math unit is on page ${unit.pages[0]} only`);
    if (bad.length) throw new Error(`math symbols missed:\n${bad.join('\n')}`);
    api.panel()!.panel.dispose();
    await waitFor('the engine to stop', () => !sm.running, 10000);
    step(`math symbols map both ways across ${new Set(unit.pages).size} page(s) (${checked} symbols)`);
  }

  // 8e. a figure another program overwrites in place is drawn again without an edit (#55): on a
  // page drawn from the display list, and on one drawn from the PDF, whose layout is unchanged
  {
    const figDir = path.join(folder, 'figure');
    const fig = vscode.Uri.file(path.join(figDir, 'img', 'fig.pdf'));
    await vscode.workspace.fs.writeFile(fig, rectanglePdf('1 0 0'));
    const file = path.join(figDir, 'figure.tex');
    const graphic = '\\includegraphics[width=0.6\\textwidth]{img/fig.pdf}\n';
    await vscode.workspace.fs.writeFile(
      vscode.Uri.file(file),
      Buffer.from(`\\documentclass{article}\n\\usepackage{graphicx,tikz}\n\\begin{document}\nA figure.\n\n${graphic}\\newpage\n\\tikz\\draw (0,0) circle (1);\n\n${graphic}\\end{document}\n`),
    );
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(file), vscode.ViewColumn.One);
    await vscode.commands.executeCommand('realtimeTex.openPreview');
    await waitFor('a session for figure.tex', () => api.session()?.mainFile === file, 10000);
    const sf = api.session()!;
    await waitFor('its first layout', () => sf.status.phase === 'live' && sf.model.hasLayout, 120000);
    await waitFor('the layout to settle', () => sf.status.convergence?.state === 'Converged' && !sf.status.pending, 120000);
    await sleep(1500);
    await screenshot('8e-figure-before.png');
    // what the preview is sent from here on
    const panel = api.panel() as unknown as { post(m: HostToWebview): void };
    const post = panel.post.bind(panel);
    let image: Uint8Array | undefined;
    let pdf = false;
    panel.post = (m) => {
      if (m.type === 'resources') for (const [f, r] of m.images) if (f === 'img/fig.pdf' && r.kind === 'pdf') image = r.data;
      if (m.type === 'layout' && m.pdf) pdf = true;
      post(m);
    };
    const blue = rectanglePdf('0 0 1');
    await vscode.workspace.fs.writeFile(fig, blue);
    await waitFor('the new figure in the preview', () => image !== undefined && Buffer.from(image).equals(blue) && pdf, 60000);
    await sleep(1500);
    await screenshot('8e-figure-after.png');
    await api.panel()!.panel.webview.postMessage({ type: 'reveal', page: 2, x: 0, y: 0, force: true });
    await sleep(1500);
    await screenshot('8e-figure-after-page-2.png');
    api.panel()!.panel.dispose();
    await waitFor('the engine to stop', () => !sf.running, 10000);
    step('an overwritten figure is drawn again without an edit');
  }

  // 9. a document whose first compile fails explains why instead of waiting forever
  const broken = path.join(folder, 'broken.tex');
  await vscode.workspace.fs.writeFile(
    vscode.Uri.file(broken),
    // \stop ends the run in the preamble: no page at all
    Buffer.from('\\documentclass{article}\n\\stop\n\\begin{document}\nHello\n\\end{document}\n'),
  );
  await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(broken), vscode.ViewColumn.One);
  await vscode.commands.executeCommand('realtimeTex.openPreview');
  await waitFor('a session for broken.tex', () => api.session()?.mainFile === broken, 10000);
  const sb = api.session()!;
  await waitFor('the failure screen', () => sb.screen.screen === 'error', 120000);
  if (sb.screen.title !== 'The document produced no pages' || !sb.screen.message) throw new Error(`unexpected screen: ${JSON.stringify(sb.screen)}`);
  step(`failed first compile explained: ${sb.screen.message}`);
  await sleep(800);
  await screenshot('5-first-compile-failed.png');

  // 10. the terminal tasks of Install rtex / Install TeX Live reach bash intact (Git Bash on
  // Windows): quotes, command substitution and a path with a space
  const out = path.join(mkdtempSync(path.join(os.tmpdir(), 'rtex task ')), "it's here.txt");
  if (!(await runTask('Realtime TeX task check', path.dirname(out), `set -e; v="it's ok"; echo "$v $(echo nested)" > ${sq(out)}`))) throw new Error('the task failed');
  const got = existsSync(out) ? readFileSync(out, 'utf8').trim() : '(no file)';
  if (got !== "it's ok nested") throw new Error(`the task wrote ${got}`);
  step(`setup task ran in ${process.platform === 'win32' ? 'Git Bash' : 'bash'}`);

  // 11. Install rtex: download the latest release for this machine (what the command does,
  // into a scratch storage folder), then run the live preview on the downloaded engine
  const state = new Map<string, unknown>();
  const fakeCtx = {
    globalStorageUri: vscode.Uri.file(mkdtempSync(path.join(os.tmpdir(), 'rtex storage '))),
    globalState: { get: (k: string) => state.get(k), update: async (k: string, v: unknown) => void state.set(k, v) },
  } as unknown as vscode.ExtensionContext;
  const progress: string[] = [];
  const res = await installRelease(fakeCtx, { report: (p) => void (p.message && progress.push(p.message)) });
  if (!res.ok) throw new Error(`installing the release failed: ${res.error}`);
  if (installedRelease(fakeCtx) !== res.tag || activeManaged(fakeCtx) !== 'release') throw new Error('the release is not the active rtex');
  step(`downloaded and verified ${res.version} (${res.tag})`);
  const cfg = vscode.workspace.getConfiguration('realtimeTex');
  const builtServer = cfg.get<string>('serverPath');
  await cfg.update('serverPath', releaseBinary(fakeCtx, res.tag), vscode.ConfigurationTarget.Global);
  try {
    await vscode.window.showTextDocument(main, vscode.ViewColumn.One);
    await vscode.commands.executeCommand('realtimeTex.openPreview');
    await waitFor('a session on the downloaded rtex', () => api.session()?.mainFile === main.fileName && api.session()!.running, 20000);
    const sr = api.session()!;
    await waitFor('its first layout', () => sr.status.phase === 'live' && sr.model.hasLayout, 120000);
    await waitFor('the layout to settle', () => sr.status.convergence?.state === 'Converged' && !sr.status.pending, 120000);
    await insertAfter(main, 'A second paragraph refers', ' quickly');
    await waitFor('a fast update from the downloaded rtex', () => sr.status.lastFastMs !== undefined, 30000);
    step(`downloaded rtex typesets live (${sr.status.lastFastMs!.toFixed(2)} ms)`);
  } finally {
    await cfg.update('serverPath', builtServer, vscode.ConfigurationTarget.Global);
  }
  console.log(`[e2e] all ${steps.length} steps passed`);
}

