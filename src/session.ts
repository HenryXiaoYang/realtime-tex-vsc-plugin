// One rtex session for one main file: keeps rtex's buffers in sync with VS Code, turns events
// into diagnostics and status, and forwards display lists to the preview.
import { execFile } from 'child_process';
import { existsSync, promises as fs, rmSync } from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { PreviewModel } from '../webview/model';
import { buildDirFor, debugDir, engineArgs, exportPathFor, processEnv, resolveServer, ServerLocation } from './config';
import { ShadowText } from './edits';
import { LiveGutter } from './gutter';
import type { LiveMark } from './liveMarks';
import type { ImageDirs } from './resources';
import type { GlyphTextOf } from '../webview/textLayer';
import type { Action, PdfWord, ScreenKind } from './messages';
import type { HostPage } from './pages';
import type {
  Diagnostic as RtexDiagnostic,
  EditResult,
  Fragment,
  LayoutUpdateEvent,
  ParagraphUpdateEvent,
  PdfExportedEvent,
  Reply,
  RtexEvent,
  Span,
} from './protocol';
import { ExitInfo, RtexProcess } from './rtexProcess';
import { layoutPdfPath } from './preview/layoutLinks';
import { caretAt, charAtOffset, clickedChar, glyphTextOf, matchScore, orphanRows, sourceOffset, unitRowsAcross } from './glyphMap';
import { hitTest, PreviewTarget, spanAt, targetInFragments } from './sourceMap';
import { explainReasons, Phase, replacesPreview, SessionStatus } from './status';

export interface Screen {
  screen: ScreenKind | null;
  title?: string;
  message?: string;
  detail?: string;
  actions?: Action[];
}

/** What the preview needs to hear about. */
export type SessionOutput =
  | { kind: 'layout'; ev: LayoutUpdateEvent; keepFromRevision: number | null; pdfPath: string }
  | { kind: 'paragraph'; ev: ParagraphUpdateEvent }
  | { kind: 'dropOverlays'; parIds?: number[] }
  | { kind: 'reveal'; target: PreviewTarget; force: boolean }
  | { kind: 'reset' }
  | { kind: 'banner'; text: string | null; level?: 'info' | 'warn' | 'error'; actions?: Action[] };

const ACTIONS = {
  showLog: { label: 'Show Log', command: 'realtimeTex.showLog' },
  restart: { label: 'Restart', command: 'realtimeTex.restart', primary: true },
  checkSetup: { label: 'Check Setup', command: 'realtimeTex.checkSetup' },
  problems: { label: 'Show Problems', command: 'workbench.actions.view.problems', primary: true },
  recompile: { label: 'Recompile', command: 'realtimeTex.recompile' },
} satisfies Record<string, Action>;

export class Session implements vscode.Disposable {
  readonly projectRoot: string;
  readonly mainRel: string;
  readonly buildDir: string;
  /** The file the user previews: the main file, or the one file a preview wrapper inputs. */
  readonly sourceFile: string;
  /** Its name, for titles and messages. */
  readonly name: string;
  /** Pages, placements and overlays (same rules as the webview; used to replay and to sync). */
  readonly model = new PreviewModel<HostPage>();
  /** rtex layout version of the pages in `model`; 0 before the first layout. */
  layoutVersion = 0;
  /** Immutable PDF snapshot of that layout (`bg/layout-<version>.pdf`); links and fallback
   * rendering both read this file, never the moving `bg/<jobname>.pdf` alias. */
  layoutPdfPath = '';

  private proc: RtexProcess | undefined;
  private server: ServerLocation | undefined;
  private shadows = new Map<string, ShadowText>();
  /** Text of each closed .tex file as last sent from disk (watcher events). */
  private diskTexts = new Map<string, string>();
  private spansCache = new Map<string, Promise<Span[]>>();
  private generation = -1;
  private bgDiagnosticsThisPass = false;
  private diags = new Map<string, RtexDiagnostic[]>();
  private exports = new Map<number, (ev: PdfExportedEvent) => void>();
  private pendingTimer: ReturnType<typeof setTimeout> | undefined;
  private startedAt = 0;
  private autoRestarted = false;
  private disposed = false;
  /** The text of a Type 1 font's glyph from its name (the preview's font loader), for matching
   * math symbols with the source. */
  glyphTextOf?: GlyphTextOf;
  /** Gutter markers: which parts of the source update live. */
  private readonly gutter: LiveGutter;

  private statusValue: SessionStatus = { phase: 'idle', pending: false, errorCount: 0, pagesTotal: 0 };
  private screenValue: Screen = { screen: null };

  private readonly outputEmitter = new vscode.EventEmitter<SessionOutput>();
  readonly onOutput = this.outputEmitter.event;
  private readonly statusEmitter = new vscode.EventEmitter<SessionStatus>();
  readonly onStatus = this.statusEmitter.event;
  private readonly screenEmitter = new vscode.EventEmitter<Screen>();
  readonly onScreen = this.screenEmitter.event;

  constructor(
    private readonly ctx: vscode.ExtensionContext,
    readonly mainFile: string,
    private readonly log: vscode.OutputChannel,
    private readonly diagnostics: vscode.DiagnosticCollection,
    /** Set when `mainFile` is a wrapper the session writes (and removes) to preview `file` alone. */
    readonly preview?: { file: string; text: string },
  ) {
    this.projectRoot = path.dirname(mainFile);
    this.mainRel = path.basename(mainFile);
    this.buildDir = buildDirFor(ctx, mainFile);
    this.sourceFile = preview?.file ?? mainFile;
    this.name = path.basename(this.sourceFile);
    this.statusValue.mainName = this.name;
    this.gutter = new LiveGutter(vscode.Uri.joinPath(ctx.extensionUri, 'media'), {
      relPath: (doc) => this.relPath(doc),
      spans: (rel) => this.spans(rel),
      shadow: (rel) => this.shadows.get(rel),
      running: () => this.running,
    });
  }

  get status(): SessionStatus {
    return this.statusValue;
  }

  get screen(): Screen {
    return this.screenValue;
  }

  get running(): boolean {
    return this.proc?.running ?? false;
  }

  /** The moving `bg/<jobname>.pdf` alias of the latest layout. Never use it for pages or links:
   * it can advance while a layout is being queued. `layoutPdfPath` is the version snapshot. */
  get pdfPath(): string {
    return path.join(this.buildDir, 'bg', path.basename(this.mainRel, path.extname(this.mainRel)) + '.pdf');
  }

  /** Where a relative image name in a display list is looked up: the project, then the
   * directories the engines write to. The live engine runs in the project with output directory
   * `serve`; a full compile runs in a copy of the sources (`src`, `src-body-0`, `src-body-1`)
   * with output directory `bg/pass-0` or `bg/pass-1` (`bg` before rtex used pass directories).
   * ltmermaid writes to the output directory, the svg package next to the sources. */
  get imageDirs(): ImageDirs {
    const b = this.buildDir;
    const bg = path.join(b, 'bg');
    const outputs = [path.join(b, 'serve'), path.join(bg, 'pass-0'), path.join(bg, 'pass-1'), bg];
    const sources = [path.join(b, 'src'), path.join(b, 'src-body-0'), path.join(b, 'src-body-1')];
    return { project: this.projectRoot, outputs: [...outputs, ...sources] };
  }

  /** rtex wrote a debug bundle for an engine failure (watchdog, state mismatch, crash). */
  private announceDebugBundle(dir: string, reason: string): void {
    const what = firstLine(reason.replace(/\s*\(debug bundle: .+\)\s*$/, ''));
    void vscode.window
      .showWarningMessage(`The live engine was restarted (${what}). A debug bundle was saved.`, 'Reveal Bundle', 'Copy Path')
      .then((pick) => {
        if (pick === 'Reveal Bundle') void vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(dir));
        if (pick === 'Copy Path') void vscode.env.clipboard.writeText(dir);
      });
  }

  /** The log of the background compile (LuaLaTeX's own .log). */
  get latexLogPath(): string {
    return path.join(this.buildDir, 'bg', path.basename(this.mainRel, path.extname(this.mainRel)) + '.log');
  }

  async openLatexLog(): Promise<void> {
    if (!existsSync(this.latexLogPath)) {
      void vscode.window.showInformationMessage('LuaLaTeX has not written a log yet. The extension log has what rtex reported so far.', 'Show Log').then((p) => {
        if (p) this.log.show(true);
      });
      return;
    }
    const doc = await vscode.workspace.openTextDocument(this.latexLogPath);
    const ed = await vscode.window.showTextDocument(doc, { preview: true, viewColumn: vscode.ViewColumn.One });
    // the end of the log is where a run stops
    const end = new vscode.Position(doc.lineCount - 1, 0);
    ed.revealRange(new vscode.Range(end, end), vscode.TextEditorRevealType.InCenter);
  }

  // -------------------------------------------------------------------------------------------
  // lifecycle

  async start(): Promise<void> {
    if (this.running || this.disposed) return;
    this.server = resolveServer(this.ctx);
    if (!this.server) {
      this.setPhase('failed');
      this.setScreen({
        screen: 'notInstalled',
        message:
          'Realtime TeX uses the rtex engine from the realtime-tex project to re-typeset only the paragraph you edit. Install it once (a download of a few MB), or point the extension at an rtex binary you already have.',
        actions: [
          { label: 'Install rtex', command: 'realtimeTex.installRtex', primary: true },
          { label: 'Build from Source', command: 'realtimeTex.buildFromSource' },
          { label: 'Locate rtex Binary…', command: 'realtimeTex.selectServerPath' },
          ACTIONS.checkSetup,
        ],
      });
      return;
    }
    await fs.mkdir(this.buildDir, { recursive: true });
    if (this.preview) await fs.writeFile(this.mainFile, this.preview.text);
    const env = processEnv(this.ctx, this.server, this.mainFile);
    this.log.appendLine(`[start] ${this.server.path} serve --project ${this.projectRoot} --main ${this.mainRel} --build ${this.buildDir}${engineArgs(vscode.Uri.file(this.mainFile)).map((a) => ' ' + a).join('')}`);
    if (env.RTEX_TEXLIVE_BIN) this.log.appendLine(`[start] TeX Live: ${env.RTEX_TEXLIVE_BIN}`);
    const dbg = debugDir(this.ctx);
    if (dbg) {
      await fs.mkdir(dbg, { recursive: true }).catch(() => undefined);
      env.RTEX_DEBUG_DIR = dbg;
      this.log.appendLine(`[start] debug: engine failure bundles and requests.log go to ${dbg}`);
    } else {
      delete env.RTEX_DEBUG_DIR;
    }
    execFile('lualatex', ['--version'], { env, timeout: 10000 }, (err, stdout) => {
      this.log.appendLine(`[start] ${err ? `lualatex --version failed: ${err.message}` : String(stdout).split('\n')[0]}`);
    });
    const extraArgs = engineArgs(vscode.Uri.file(this.mainFile));
    const proc = new RtexProcess({ serverPath: this.server.path, projectRoot: this.projectRoot, mainFile: this.mainRel, buildDir: this.buildDir, extraArgs, env });
    this.proc = proc;
    proc.on('event', (ev: RtexEvent) => this.onEvent(ev));
    proc.on('stderr', (line: string) => this.log.appendLine(line));
    proc.on('exit', (info: ExitInfo) => this.onExit(proc, info));
    this.startedAt = Date.now();
    this.generation = -1;
    this.layoutVersion = 0;
    this.layoutPdfPath = '';
    this.model.clear();
    this.gutter.state.clear();
    this.gutter.clear();
    // The preview's pages and links are gone with the model. Without an explicit reset the
    // webview would keep the previous session's pages (and clickable links) while incremental
    // layouts of this session replace only some of them.
    this.outputEmitter.fire({ kind: 'reset' });
    this.setPhase('starting');
    this.setScreen({
      screen: 'starting',
      message: `Loading LuaLaTeX and the packages in the preamble of ${this.name}. The first start takes a few seconds.`,
    });
    proc.start();
    // rtex reads the files from disk; give it the editor's unsaved text
    this.shadows.clear();
    for (const doc of vscode.workspace.textDocuments) {
      const rel = this.relPath(doc);
      if (!rel) continue;
      this.shadows.set(rel, new ShadowText(doc.getText()));
      // the main file is loaded from disk by rtex; other files only when they are edited
      if (doc.isDirty || rel !== this.mainRel) proc.send({ cmd: 'set_document', path: rel, text: doc.getText() }, (r) => this.onEditReply(r));
    }
    this.diskTexts.clear();
    this.watchFiles();
  }

  async stop(): Promise<void> {
    const proc = this.proc;
    this.proc = undefined;
    if (proc) await proc.stop();
    this.disposeWatchers();
    this.removeWrapper();
    this.gutter.clear();
    this.setPhase('stopped');
    this.setScreen({
      screen: 'stopped',
      message: 'The engine is stopped. Start it again to keep the preview updating as you type.',
      actions: [{ label: 'Start Again', command: 'realtimeTex.restart', primary: true }],
    });
  }

  async restart(): Promise<void> {
    const proc = this.proc;
    this.proc = undefined;
    if (proc) await proc.stop();
    this.disposeWatchers();
    this.autoRestarted = false;
    await this.start();
  }

  dispose(): void {
    this.disposed = true;
    void this.proc?.stop();
    this.proc = undefined;
    this.disposeWatchers();
    this.removeWrapper();
    this.gutter.dispose();
    this.diagnostics.clear();
    clearTimeout(this.pendingTimer);
    this.outputEmitter.dispose();
    this.statusEmitter.dispose();
    this.screenEmitter.dispose();
  }

  private removeWrapper(): void {
    if (this.preview) rmSync(this.mainFile, { force: true });
  }

  private onExit(proc: RtexProcess, info: ExitInfo): void {
    if (proc !== this.proc) return;
    this.proc = undefined;
    this.disposeWatchers();
    if (info.requested || this.disposed) return;
    this.gutter.clear();
    const tail = info.stderrTail.join('\n');
    this.log.appendLine(`[exit] code ${info.code} signal ${info.signal}${info.error ? ` error ${info.error.message}` : ''}`);
    if (info.error?.code === 'ENOENT' || info.error?.code === 'EACCES') {
      this.setPhase('failed');
      this.setScreen({
        screen: 'notInstalled',
        message: `The rtex binary could not be started (${info.error.code}): ${this.server?.path}`,
        actions: [{ label: 'Reinstall rtex', command: 'realtimeTex.installRtex', primary: true }, { label: 'Locate rtex Binary…', command: 'realtimeTex.selectServerPath' }, ACTIONS.checkSetup],
      });
      return;
    }
    // a crash after a good while: restart once by itself
    if (Date.now() - this.startedAt > 20000 && !this.autoRestarted) {
      this.autoRestarted = true;
      this.log.appendLine('[exit] restarting the engine');
      void this.start();
      return;
    }
    const hint = explainStartupFailure(tail);
    this.setPhase('failed');
    this.setScreen({
      screen: 'error',
      title: 'The engine stopped',
      message: hint.message,
      detail: tail || undefined,
      actions: [...hint.actions, ACTIONS.restart, ACTIONS.showLog, ACTIONS.checkSetup],
    });
  }

  // -------------------------------------------------------------------------------------------
  // editor → rtex

  /** Path of `doc` relative to the project root when the session tracks it. */
  relPath(doc: vscode.TextDocument): string | undefined {
    if (doc.uri.scheme !== 'file' || !/\.tex$/i.test(doc.fileName)) return undefined;
    const rel = path.relative(this.projectRoot, doc.fileName);
    if (rel.startsWith('..') || path.isAbsolute(rel)) return undefined;
    if (doc.fileName.startsWith(this.buildDir)) return undefined;
    return rel.split(path.sep).join('/');
  }

  onDidChangeDocument(e: vscode.TextDocumentChangeEvent): void {
    const proc = this.proc;
    const rel = this.relPath(e.document);
    if (!proc || !rel || e.contentChanges.length === 0) return;
    this.spansCache.delete(rel);
    this.gutter.refresh();
    const shadow = this.shadows.get(rel);
    if (!shadow) {
      this.shadows.set(rel, new ShadowText(e.document.getText()));
      proc.send({ cmd: 'set_document', path: rel, text: e.document.getText() }, (r) => this.onEditReply(r));
      return;
    }
    const edits = shadow.apply(e.contentChanges);
    if (shadow.length !== documentLength(e.document)) {
      // out of step (should not happen): resend the whole buffer
      this.log.appendLine(`[sync] ${rel}: resynchronizing`);
      shadow.reset(e.document.getText());
      proc.send({ cmd: 'set_document', path: rel, text: shadow.text }, (r) => this.onEditReply(r));
      return;
    }
    for (const ed of edits) {
      proc.send({ cmd: 'edit', path: rel, start: ed.start, end: ed.end, text: ed.text }, (r) => this.onEditReply(r));
    }
  }

  /** Track a newly opened document so its edits can be sent incrementally. */
  onDidOpenDocument(doc: vscode.TextDocument): void {
    const rel = this.relPath(doc);
    if (!rel || !this.proc || this.shadows.has(rel)) return;
    this.shadows.set(rel, new ShadowText(doc.getText()));
    // rtex loaded the main file from disk; other files only when they are sent
    if (doc.isDirty || rel !== this.mainRel) this.proc.send({ cmd: 'set_document', path: rel, text: doc.getText() }, (r) => this.onEditReply(r));
  }

  /** A document closed without saving goes back to its text on disk. */
  async onDidCloseDocument(doc: vscode.TextDocument): Promise<void> {
    const rel = this.relPath(doc);
    if (!rel || !this.proc || !this.shadows.has(rel)) return;
    try {
      const disk = await fs.readFile(doc.fileName, 'utf8');
      if (disk !== this.shadows.get(rel)!.text) {
        this.shadows.get(rel)!.reset(disk);
        this.proc.send({ cmd: 'set_document', path: rel, text: disk }, (r) => this.onEditReply(r));
      }
    } catch {
      /* deleted */
    }
    this.shadows.delete(rel);
    this.spansCache.delete(rel);
  }

  private errorRecheck: ReturnType<typeof setTimeout> | undefined;
  private lastLoggedRoute = '';
  private fastLog = { n: 0, totalMs: 0, at: 0 };

  private onEditReply(r: Reply): void {
    if (r.reply === 'error') {
      this.log.appendLine(`[rtex] ${r.message}`);
      return;
    }
    if (r.reply !== 'edit' && r.reply !== 'set_document') return;
    const res: EditResult = r.result;
    // the text matched what rtex already had (e.g. a file opened by a jump): it schedules no pass
    if (res.reasons.length === 1 && res.reasons[0] === 'unchanged') return;
    // errors are found by full compiles, which fast edits do not start: while the Problems
    // panel lists some, recompile shortly after typing stops so fixed ones disappear
    if ((this.diags.get('background') ?? []).some((d) => d.severity === 'error')) {
      clearTimeout(this.errorRecheck);
      this.errorRecheck = setTimeout(() => this.recompile(), 1000);
    }
    if (res.outcome.removed.length) {
      this.model.dropOverlays(res.outcome.removed);
      this.outputEmitter.fire({ kind: 'dropOverlays', parIds: res.outcome.removed });
    }
    if (res.routed !== 'fast') {
      this.statusValue.lastBackgroundReason = res.routed === 'preamble' ? 'the preamble changed' : explainReasons(res.reasons);
      // say once per reason why typing here waits for the full compile
      const key = res.reasons.join(',');
      if (key !== this.lastLoggedRoute) {
        this.lastLoggedRoute = key;
        this.log.appendLine(`[edit] full compile, not live: ${this.statusValue.lastBackgroundReason} (${res.reasons.join(', ') || res.routed})`);
      }
      this.setPending(true);
    }
  }

  private watchers: vscode.Disposable[] = [];
  private watchFiles(): void {
    this.disposeWatchers();
    const w = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(this.projectRoot, '**/*'));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const changed = async (uri: vscode.Uri) => {
      const file = uri.fsPath;
      if (file.startsWith(this.buildDir) || /[\\/](build|\.git|node_modules)[\\/]/.test(path.relative(this.projectRoot, file))) return;
      if ((await fs.stat(file).catch(() => undefined))?.isDirectory()) return;
      if (/\.(aux|log|synctex\.gz|fls|fdb_latexmk|out|toc|bbl|blg|bcf|run\.xml)$/i.test(file)) return;
      const rel = path.relative(this.projectRoot, file).split(path.sep).join('/');
      const open = vscode.workspace.textDocuments.find((d) => d.fileName === file);
      if (/\.tex$/i.test(file)) {
        if (open) return; // the editor's buffer is authoritative
        try {
          const [text, st] = await Promise.all([fs.readFile(file, 'utf8'), fs.stat(file)]);
          // rtex read the file when it started: an event for an older write (macOS reports
          // recent writes when a watcher starts) or one that left the text as it was changes
          // nothing, and a set_document of the main file would restart the live engine
          if (st.mtimeMs <= this.startedAt || this.diskTexts.get(rel) === text) return;
          this.diskTexts.set(rel, text);
          this.proc?.send({ cmd: 'set_document', path: rel, text }, (r) => this.onEditReply(r));
        } catch {
          /* deleted */
        }
        return;
      }
      // inputs of the document (bibliographies, images, packages): recompile (debounced).
      // Anything else — e.g. another LaTeX tool's output next to the source — is ignored.
      if (!this.isDocumentInput(file)) return;
      clearTimeout(timer);
      timer = setTimeout(() => this.recompile(), 400);
    };
    this.watchers.push(w, w.onDidChange(changed), w.onDidCreate(changed), w.onDidDelete(changed));
  }

  /** Whether a changed file can affect the compiled document. A PDF the pages do not show is
   * another tool's output when it is named like the main file or a .tex file next to it. The
   * full compile itself writes `-converted-to.pdf` (epstopdf), from an .eps that is watched. */
  private isDocumentInput(file: string): boolean {
    if (!INPUT_EXTS.test(file)) return false;
    if (!/\.pdf$/i.test(file)) return true;
    if (/-converted-to\.pdf$/i.test(file)) return false;
    for (const { images_info } of this.model.pages.values()) {
      for (const info of Object.values(images_info ?? {})) {
        if (info.file && path.relative(path.resolve(this.projectRoot, info.file), file) === '') return true;
      }
    }
    const stem = file.slice(0, -4);
    return path.basename(stem) !== path.basename(this.mainRel, path.extname(this.mainRel)) && !existsSync(`${stem}.tex`);
  }

  private disposeWatchers(): void {
    for (const d of this.watchers) d.dispose();
    this.watchers = [];
  }

  recompile(): void {
    if (!this.proc) return;
    this.statusValue.lastBackgroundReason = undefined;
    this.setPending(true);
    this.proc.send({ cmd: 'request_layout' });
  }

  // -------------------------------------------------------------------------------------------
  // rtex → editor

  private onEvent(ev: RtexEvent): void {
    switch (ev.event) {
      case 'EngineState': {
        this.log.appendLine(`[engine] ${ev.state} (generation ${ev.engine_generation})${ev.reason ? `: ${ev.reason}` : ''}`);
        const bundle = /\(debug bundle: (.+)\)\s*$/.exec(ev.reason ?? '')?.[1];
        if (bundle) this.announceDebugBundle(bundle, ev.reason ?? '');
        if (ev.engine_generation !== this.generation && this.generation >= 0) {
          this.gutter.state.restarted();
          this.gutter.refresh();
          this.model.dropOverlays();
          this.outputEmitter.fire({ kind: 'dropOverlays' });
        }
        this.generation = ev.engine_generation;
        if (ev.state === 'Ready') {
          if (this.statusValue.phase === 'starting') {
            this.setPhase('compiling');
            this.setScreen({
              screen: 'compiling',
              message: `Running the first full compile of ${this.name}. After that, the preview updates as you type.`,
            });
          }
          this.outputEmitter.fire({ kind: 'banner', text: null });
        } else if (ev.state === 'Failed') {
          this.outputEmitter.fire({
            kind: 'banner',
            level: 'warn',
            text: `Live typing is paused: the engine could not load the preamble${ev.reason ? ` (${firstLine(ev.reason)})` : ''}. The preview still updates after each full compile.`,
            actions: [ACTIONS.showLog],
          });
        } else if (ev.state === 'Starting' && this.model.hasLayout) {
          this.statusValue.lastBackgroundReason = 'the preamble changed';
          this.setPending(true);
        }
        break;
      }
      case 'LayoutUpdate':
        this.onLayout(ev);
        break;
      case 'ParagraphUpdate': {
        if (ev.status === 'removed') {
          // the span is gone (merged into its neighbour): hide its rows until the next layout
          this.model.applyParagraph(ev.par_id, ev.dl, [], ev.versions.source_revision);
          this.outputEmitter.fire({ kind: 'paragraph', ev });
          break;
        }
        if (!replacesPreview(ev.status)) {
          // A live compile that failed: keep the last good result on screen instead of
          // blanking the paragraph. While typing, every intermediate state that does not
          // parse would otherwise flash the block away and back.
          this.statusValue.lastFastMs = ev.timing.total_us / 1000;
          this.setDiagnostics('live', ev.diagnostics);
          break;
        }
        this.statusValue.lastFastMs = ev.timing.total_us / 1000;
        this.lastLoggedRoute = '';
        // a summary line at most every 5 s while typing
        this.fastLog.n++;
        this.fastLog.totalMs += ev.timing.total_us / 1000;
        if (Date.now() - this.fastLog.at > 5000) {
          this.log.appendLine(`[edit] live: ${this.fastLog.n} update(s), ${(this.fastLog.totalMs / this.fastLog.n).toFixed(1)} ms average`);
          this.fastLog = { n: 0, totalMs: 0, at: Date.now() };
        }
        this.model.applyParagraph(ev.par_id, ev.dl, ev.fragments, ev.versions.source_revision);
        this.outputEmitter.fire({ kind: 'paragraph', ev });
        this.gutter.state.observed([ev.par_id], true);
        this.gutter.refresh();
        this.setDiagnostics('live', ev.diagnostics);
        if (ev.pagination_stale || ev.reasons.length) {
          this.statusValue.lastBackgroundReason = ev.reasons.includes('inserts') ? 'footnote text is placed with the page' : 'the paragraph changed its number of lines';
          this.setPending(true);
        } else this.emitStatus();
        break;
      }
      case 'Diagnostics':
        for (const d of ev.items) {
          this.log.appendLine(`[${ev.source}] ${d.severity}${d.file ? ` ${d.file}${d.line ? `:${d.line}` : ''}` : ''}: ${d.message}`);
        }
        if (ev.source === 'background') this.bgDiagnosticsThisPass = true;
        this.setDiagnostics(ev.source, ev.items);
        break;
      case 'BackgroundScheduled':
        // the edited part (or the engine after typesetting it) went to the full compile
        if (ev.par_id !== null) {
          this.gutter.state.observed([ev.par_id], false, ev.reasons);
          this.gutter.refresh();
        }
        this.statusValue.lastBackgroundReason = explainReasons(ev.reasons);
        this.setPending(true);
        break;
      case 'PdfExported': {
        const done = this.exports.get(ev.job_id);
        this.exports.delete(ev.job_id);
        done?.(ev);
        break;
      }
    }
  }

  private onLayout(ev: LayoutUpdateEvent): void {
    this.log.appendLine(
      `[layout] v${ev.versions.layout_version}: ${ev.pages_total} pages (${ev.pages_changed.length} changed), ${ev.compile.state}, ${ev.convergence.state}, ${ev.wall_ms} ms`,
    );
    if (ev.compile.state === 'Failed') {
      this.onFailedPass(ev);
      return;
    }
    if (!this.bgDiagnosticsThisPass) this.setDiagnostics('background', []);
    this.bgDiagnosticsThisPass = false;
    this.setDiagnostics('live', []);
    const keepFromRevision = ev.convergence.state === 'Stale' ? ev.convergence.pending_since : null;
    this.layoutVersion = ev.versions.layout_version;
    // rtex copies every installed layout to bg/layout-<version>.pdf and keeps the current and
    // two previous copies. Bind this layout to that snapshot; the moving bg/<jobname>.pdf may
    // already belong to the next background pass by the time resources are read.
    this.layoutPdfPath = layoutPdfPath(this.buildDir, ev.versions.layout_version);
    this.model.applyLayout({ pages: ev.pages_changed, pagesTotal: ev.pages_total, placements: ev.placements, keepFromRevision });
    this.statusValue.convergence = ev.convergence;
    this.statusValue.compile = ev.compile;
    this.statusValue.pagesTotal = ev.pages_total;
    const settled = ev.convergence.state === 'Converged' || ev.convergence.state === 'PassLimitReached';
    if (settled || (ev.convergence.state === 'Converging' && ev.compile.state !== 'Ok')) this.setPending(false, false);
    this.spansCache.clear();
    this.gutter.state.layout(ev.eligible_paragraphs, ev.placements.map((p) => p.par_id));
    this.gutter.refresh(0);
    this.setPhase('live');
    this.setScreen({ screen: null });
    this.outputEmitter.fire({ kind: 'banner', text: null });
    this.emitStatus();
    this.outputEmitter.fire({ kind: 'layout', ev, keepFromRevision, pdfPath: this.layoutPdfPath });
  }

  /**
   * A full compile that produced no pages (`compile: Failed`). rtex keeps the previous layout
   * current, so the preview keeps its pages and says what went wrong; before the first layout
   * it shows the failure instead of the pages. A pass that could not run at all (passes = 0)
   * names the cause in its convergence reasons; otherwise LaTeX stopped with an error.
   */
  private onFailedPass(ev: LayoutUpdateEvent): void {
    if (!this.bgDiagnosticsThisPass) this.setDiagnostics('background', []);
    this.bgDiagnosticsThisPass = false;
    this.statusValue.compile = ev.compile;
    this.statusValue.convergence = ev.convergence;
    this.setPending(false, false);
    const reason = ev.convergence.state === 'PassLimitReached' && ev.passes === 0 ? ev.convergence.reasons.join('\n') : '';
    const first = this.firstError();
    let advice: string;
    let detail: string | undefined;
    if (reason) {
      // the pass could not run (e.g. LuaLaTeX could not start, the capture did not load)
      detail = reason.length > 3000 ? '…' + reason.slice(-3000) : reason;
      const texError = reason.split('\n').find((l) => /^! /.test(l.trim()) || /:\d+: /.test(l));
      if (texError) advice = `LaTeX stopped: ${texError.trim()}`;
      else if (/produced no .*rtex\.json/i.test(reason)) {
        advice =
          "LuaLaTeX ran but rtex's capture did not. This usually means LuaLaTeX is older than TeX Live 2026, rtex's tex/ folder was not found, or LaTeX stopped before \\begin{document}.";
      } else if (/spawning lualatex/i.test(reason)) advice = 'LuaLaTeX could not be started.';
      else advice = `The full compile could not run: ${firstLine(reason)}`;
    } else if (first) {
      advice = `LaTeX stopped with an error${first.line ? ` on line ${first.line}` : ''}${first.file ? ` of ${first.file}` : ''}:\n${first.message}`;
    } else {
      advice = 'The full compile did not produce any page. The LaTeX log has the details.';
    }
    const actions: Action[] = [
      { label: 'Open LaTeX Log', command: 'realtimeTex.openLatexLog', primary: true },
      ACTIONS.problems,
      ACTIONS.showLog,
      ACTIONS.recompile,
    ];
    this.setPhase('live');
    if (!this.model.hasLayout) {
      this.setScreen({ screen: 'error', title: 'The document produced no pages', message: advice, detail, actions });
    } else {
      this.outputEmitter.fire({ kind: 'banner', level: 'error', text: `The last full compile failed. ${firstLine(advice)} The preview shows the previous result.`, actions });
    }
    this.emitStatus();
  }

  private firstError(): RtexDiagnostic | undefined {
    for (const items of this.diags.values()) {
      const e = items.find((d) => d.severity === 'error');
      if (e) return e;
    }
    return undefined;
  }

  private setDiagnostics(source: string, items: RtexDiagnostic[]): void {
    this.diags.set(source, items);
    const byFile = new Map<string, vscode.Diagnostic[]>();
    let errors = 0;
    for (const list of this.diags.values()) {
      for (const d of list) {
        const file = d.file ? path.resolve(this.projectRoot, d.file) : this.sourceFile;
        const line = Math.max(0, (d.line ?? 1) - 1);
        const sev =
          d.severity === 'error'
            ? vscode.DiagnosticSeverity.Error
            : d.severity === 'warning'
              ? vscode.DiagnosticSeverity.Warning
              : vscode.DiagnosticSeverity.Information;
        if (sev === vscode.DiagnosticSeverity.Error) errors++;
        const diag = new vscode.Diagnostic(new vscode.Range(line, 0, line, 1000), d.message + (d.context ? `\n${d.context}` : ''), sev);
        diag.source = 'LaTeX';
        if (!byFile.has(file)) byFile.set(file, []);
        byFile.get(file)!.push(diag);
      }
    }
    this.diagnostics.clear();
    for (const [file, list] of byFile) this.diagnostics.set(vscode.Uri.file(file), list);
    if (errors !== this.statusValue.errorCount) {
      this.statusValue.errorCount = errors;
      this.emitStatus();
    }
  }

  // -------------------------------------------------------------------------------------------
  // export

  /** Export the PDF; resolves to its path (undefined when it failed). */
  async exportPdf(): Promise<string | undefined> {
    const proc = this.proc;
    if (!proc) {
      void vscode.window.showWarningMessage('Start the live preview first: the PDF is produced by its engine.');
      return undefined;
    }
    const out = exportPathFor(this.sourceFile);
    await fs.mkdir(path.dirname(out), { recursive: true });
    const result = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Exporting ${path.basename(out)}…`, cancellable: false },
      async () => {
        const reply = await proc.request({ cmd: 'export_pdf', out });
        if (reply.reply !== 'export_pdf') throw new Error(reply.reply === 'error' ? reply.message : 'unexpected reply');
        return new Promise<PdfExportedEvent>((resolve) => this.exports.set(reply.job_id, resolve));
      },
    );
    const where = path.relative(vscode.workspace.getWorkspaceFolder(vscode.Uri.file(out))?.uri.fsPath ?? path.dirname(out), out) || out;
    if (result.status.state === 'Failed' || !result.path) {
      void vscode.window.showErrorMessage('Export failed: LaTeX did not produce a PDF.', 'Show Problems', 'Show Log').then((pick) => {
        if (pick === 'Show Problems') void vscode.commands.executeCommand('workbench.actions.view.problems');
        if (pick === 'Show Log') this.log.show(true);
      });
      return undefined;
    }
    const pdf = result.path;
    const msg = result.converged
      ? `Exported ${where}.`
      : result.status.state === 'CompiledWithErrors'
        ? `Exported ${where}, but LaTeX reported ${result.status.count} error(s).`
        : `Exported ${where}, but references or page numbers had not settled after ${result.passes} passes.`;
    const show = result.converged ? vscode.window.showInformationMessage : vscode.window.showWarningMessage;
    void show(msg, 'Open PDF', 'Reveal in Folder').then((pick) => {
      if (pick === 'Open PDF') void vscode.commands.executeCommand('vscode.open', vscode.Uri.file(pdf), vscode.ViewColumn.Beside);
      if (pick === 'Reveal in Folder') void vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(pdf));
    });
    return pdf;
  }

  // -------------------------------------------------------------------------------------------
  // sync

  private spans(rel: string): Promise<Span[]> {
    let p = this.spansCache.get(rel);
    if (!p) {
      const proc = this.proc;
      p = proc
        ? proc.request({ cmd: 'spans', path: rel }).then((r) => (r.reply === 'spans' ? r.spans : []), () => [])
        : Promise.resolve([]);
      this.spansCache.set(rel, p);
    }
    return p;
  }

  /** The project's .tex files outside the build directory, as engine paths (see `relPath`). */
  private async projectTexFiles(): Promise<string[]> {
    const uris = await vscode.workspace.findFiles(new vscode.RelativePattern(this.projectRoot, '**/*.tex'));
    const files: string[] = [];
    for (const uri of uris) {
      const rel = path.relative(this.projectRoot, uri.fsPath);
      if (rel.startsWith('..') || path.isAbsolute(rel) || uri.fsPath.startsWith(this.buildDir)) continue;
      files.push(rel.split(path.sep).join('/'));
    }
    return files.sort();
  }

  /** Scroll the preview to the text at `pos` in `doc`, and put a caret there when it maps exactly. */
  async revealInPreview(doc: vscode.TextDocument, pos: vscode.Position, force: boolean): Promise<boolean> {
    const target = await this.previewTargetAt(doc, doc.offsetAt(pos));
    if (!target) return false;
    this.outputEmitter.fire({ kind: 'reveal', target, force });
    return true;
  }

  /** Where the preview shows UTF-16 offset `off` of `doc`: the character there (with `size`)
   * when it maps exactly, else the unit's row at that fraction of it. */
  async previewTargetAt(doc: vscode.TextDocument, off: number): Promise<PreviewTarget | undefined> {
    const rel = this.relPath(doc);
    if (!rel || !this.model.hasLayout) return undefined;
    const shadow = this.shadows.get(rel) ?? new ShadowText(doc.getText());
    const byte = shadow.byteOffset(off);
    const span = spanAt(await this.spans(rel), byte);
    if (!span) return undefined;
    const frags = this.model.currentPlacements().get(span.id);
    if (!frags) return undefined;
    const len = Math.max(1, span.range.end - span.range.start);
    return this.exactTarget(span, shadow, off, frags) ?? targetInFragments(frags, (byte - span.range.start) / len);
  }

  /** The character of unit `span` showing source offset `off` (UTF-16, in `shadow`), on the
   * pages it is placed on: the nearest match across them. */
  private exactTarget(span: Span, shadow: ShadowText, off: number, frags: readonly Fragment[]): PreviewTarget | undefined {
    const start = shadow.utf16Offset(span.range.start);
    const src = shadow.text.slice(start, shadow.utf16Offset(span.range.end));
    let best: { target: PreviewTarget; distance: number } | undefined;
    // its own rows on all its pages, and the lines no unit owns that have its words (its
    // footnotes, margin notes; the footnote text can run on to the next page)
    const own = unitRowsAcross(this.model, span.id);
    const groups = own.rows.length ? [own] : [];
    const pages = new Set(frags.map((f) => f.page));
    for (const page of [...pages]) pages.add(page + 1);
    for (const page of pages) for (const r of orphanRows(this.model, page)) groups.push({ rows: [r], pages: [page] });
    for (const { rows, pages: rowPages } of groups) {
      const gt = glyphTextOf(rows, this.glyphTextOf);
      if (rows !== own.rows && matchScore(gt, src) < 0.5) continue;
      const char = charAtOffset(gt, src, off - start);
      // far from any text it shows (deep in a TikZ path): no character to point at
      const caret = char && char.distance <= 40 && caretAt(gt, char);
      if (caret && (!best || char.distance < best.distance)) {
        best = { target: { page: rowPages[caret.row], x: caret.x, y: caret.y, size: caret.size }, distance: char.distance };
      }
    }
    return best?.target;
  }

  /** Where in the source the preview point (page, x, y) is: the character clicked when its
   * glyph matches the source (`exact`), else the start of the unit's row there. */
  async sourceAt(
    page: number,
    x: number,
    y: number,
    pdfText?: PdfWord[],
  ): Promise<{ doc: vscode.TextDocument; offset: number; unit: [number, number]; exact: boolean } | undefined> {
    const char = clickedChar(this.model, page, x, y, Array.isArray(pdfText) ? pdfText : undefined, this.glyphTextOf);
    const rough = char ? undefined : hitTest(this.model.currentPlacements(), page, y);
    const parIds = char?.parIds ?? (rough ? [rough.parId] : []);
    const open = [this.mainRel, ...[...this.shadows.keys()].filter((f) => f !== this.mainRel)];
    // The unit may come from a file that no editor has open, e.g. an \include'd chapter: the
    // engine has the spans of every project file, so try the remaining .tex files too.
    const files = [...open, ...(await this.projectTexFiles()).filter((f) => !open.includes(f))];
    const found: { rel: string; span: Span; src: string; shadow: ShadowText }[] = [];
    for (const parId of parIds) {
      for (const rel of files) {
        const span = (await this.spans(rel)).find((s) => s.id === parId);
        if (!span) continue;
        const text = this.shadows.get(rel)?.text ?? (await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(this.projectRoot, rel)))).getText();
        const shadow = this.shadows.get(rel) ?? new ShadowText(text);
        found.push({ rel, span, shadow, src: shadow.text.slice(shadow.utf16Offset(span.range.start), shadow.utf16Offset(span.range.end)) });
        break;
      }
    }
    // text no unit owns (a footnote): the unit whose source has most of its words
    let pick: (typeof found)[number] | undefined = found[0];
    if (char && found.length > 1) {
      const [top] = found.map((f) => ({ f, score: matchScore(char.gt, f.src) })).sort((a, b) => b.score - a.score);
      pick = top.score >= 0.5 ? top.f : undefined;
    }
    if (!pick) return undefined;
    const { rel, span, shadow } = pick;
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(this.projectRoot, rel)));
    const unit: [number, number] = [shadow.utf16Offset(span.range.start), shadow.utf16Offset(span.range.end)];
    const exact = char && sourceOffset(char.gt, char.index, char.after, pick.src);
    if (exact !== undefined) return { doc, offset: unit[0] + exact, unit, exact: true };
    const fraction = char ? char.index / Math.max(1, char.gt.text.length) : (rough?.fraction ?? 0);
    const pos = doc.positionAt(shadow.utf16Offset(span.range.start + Math.floor(fraction * (span.range.end - span.range.start))));
    return { doc, offset: doc.offsetAt(new vscode.Position(pos.line, doc.lineAt(pos.line).firstNonWhitespaceCharacterIndex)), unit, exact: false };
  }

  /** Put the cursor at the source of the preview point (page, x, y) (see `sourceAt`). */
  async jumpToSource(page: number, x: number, y: number, pdfText?: PdfWord[]): Promise<boolean> {
    const at = await this.sourceAt(page, x, y, pdfText);
    if (!at) return false;
    const { doc } = at;
    const visibleEditor = vscode.window.visibleTextEditors.find((e) => e.document.uri.fsPath === doc.uri.fsPath);
    const editor = await vscode.window.showTextDocument(doc, { viewColumn: visibleEditor?.viewColumn ?? vscode.ViewColumn.One, preserveFocus: false });
    const pos = doc.positionAt(at.offset);
    editor.selection = new vscode.Selection(pos, pos);
    editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    flashRange(editor, new vscode.Range(doc.positionAt(at.unit[0]), doc.positionAt(at.unit[1])));
    return true;
  }

  /** The gutter marks of `doc` (for tests). */
  async liveMarks(doc: vscode.TextDocument): Promise<LiveMark[]> {
    const rel = this.relPath(doc);
    return rel ? this.gutter.state.marks(await this.spans(rel)) : [];
  }

  /** Where each unit is shown (for tests and the panel). */
  placements(): Map<number, Fragment[]> {
    return this.model.currentPlacements();
  }

  // -------------------------------------------------------------------------------------------
  // status

  private compileTimer: ReturnType<typeof setInterval> | undefined;

  /** While the first compile runs, say how long it has been and what may be slow. */
  private watchFirstCompile(): void {
    clearInterval(this.compileTimer);
    const t0 = Date.now();
    this.compileTimer = setInterval(() => {
      if (this.statusValue.phase !== 'compiling') {
        clearInterval(this.compileTimer);
        return;
      }
      const secs = Math.round((Date.now() - t0) / 1000);
      if (secs < 15) return;
      this.setScreen({
        screen: 'compiling',
        title: `Still typesetting… (${secs} s)`,
        message:
          `The first full compile of ${this.name} is still running. Large documents take a while, and the very first LuaLaTeX run on a computer builds its font cache, which can take a few minutes.\n` +
          'The LaTeX log shows how far it got.',
        actions: [{ label: 'Open LaTeX Log', command: 'realtimeTex.openLatexLog', primary: true }, ACTIONS.showLog, ACTIONS.restart],
      });
    }, 5000);
  }

  private setPhase(phase: Phase): void {
    if (this.statusValue.phase === phase) return;
    if (phase === 'compiling') this.watchFirstCompile();
    this.statusValue.phase = phase;
    if (phase !== 'live') this.statusValue.pending = false;
    this.emitStatus();
  }

  private setPending(pending: boolean, emit = true): void {
    clearTimeout(this.pendingTimer);
    this.statusValue.pending = pending;
    // a pass that never reports back must not leave "Updating…" on screen forever
    if (pending) this.pendingTimer = setTimeout(() => this.setPending(false), 120000);
    if (emit) this.emitStatus();
  }

  private emitStatus(): void {
    this.statusEmitter.fire(this.statusValue);
  }

  private setScreen(s: Screen): void {
    this.screenValue = s;
    this.screenEmitter.fire(s);
  }

  /** Show a screen without starting (e.g. unsupported platform). */
  showScreen(s: Screen): void {
    this.setScreen(s);
  }
}

const INPUT_EXTS = /\.(bib|sty|cls|bst|bbx|cbx|lbx|cfg|def|clo|ldf|png|jpe?g|gif|eps|pdf|svg|csv|dat|lua)$/i;

function documentLength(doc: vscode.TextDocument): number {
  const last = doc.lineAt(doc.lineCount - 1);
  return doc.offsetAt(last.range.end);
}

function firstLine(s: string): string {
  const l = s.split('\n').find((x) => x.trim()) ?? s;
  return l.length > 160 ? l.slice(0, 157) + '…' : l;
}

/** Turn the engine's last words into advice. */
export function explainStartupFailure(stderr: string): { message: string; actions: Action[] } {
  if (/lualatex not found/i.test(stderr)) {
    return {
      message:
        'LuaLaTeX was not found. Install TeX Live 2026 (or newer), or set "Realtime TeX: Texlive Bin" to the folder that contains lualatex.',
      actions: [{ label: 'Set TeX Live Folder', command: 'workbench.action.openSettings', args: ['realtimeTex.texliveBin'], primary: true }],
    };
  }
  if (/cannot locate rtex tex\/ directory/i.test(stderr)) {
    return {
      message: 'rtex could not find its tex/ folder. Set "Realtime TeX: Tex Dir" to the tex/ folder of your realtime-tex checkout.',
      actions: [{ label: 'Set tex/ Folder', command: 'workbench.action.openSettings', args: ['realtimeTex.texDir'], primary: true }],
    };
  }
  if (/No such file|not found/i.test(stderr) && /main/i.test(stderr)) {
    return { message: 'The main file could not be read. Check that it exists and is saved at least once.', actions: [] };
  }
  return { message: 'The rtex engine exited unexpectedly. The log below and the output panel have the details.', actions: [] };
}

const flashDecoration = vscode.window.createTextEditorDecorationType({
  backgroundColor: new vscode.ThemeColor('editor.findMatchHighlightBackground'),
  isWholeLine: false,
});

function flashRange(editor: vscode.TextEditor, range: vscode.Range): void {
  editor.setDecorations(flashDecoration, [range]);
  setTimeout(() => editor.setDecorations(flashDecoration, []), 1200);
}
