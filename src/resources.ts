// Loading the font and image files display lists refer to, for the webview.
// No vscode imports (driven from tests and scripts as well).
import { execFile } from 'child_process';
import { promises as fs } from 'fs';
import * as path from 'path';
import { fontKey, FontResource, ImageResource } from './fontKey';
import type { DisplayList, FontDesc } from './protocol';
import { loadGlyphList, type GlyphList } from './glyphlist';
import { MapEntry, parseEncFile, parseMapFile, type1Outlines } from './type1';
import { standaloneSfnt } from './sfnt';

/** Where a relative image name is looked up: the project first (the document's own images), then
 * the directories the engines write to, newest file first. A package that writes a file during
 * the compile writes it there (ltmermaid's `mermaid/<jobname>-mermaid-<n>.pdf` to the output
 * directory, the svg package's `svg-inkscape/` next to the sources), and \includegraphics finds
 * it there; the full compile alternates between two of each. */
export interface ImageDirs {
  project: string;
  outputs: readonly string[];
}

/** The paths that exist, the most recently modified first. */
async function newestFirst(paths: readonly string[]): Promise<string[]> {
  const found = await Promise.all(paths.map(async (p) => {
    try {
      return { p, t: (await fs.stat(p)).mtimeMs };
    } catch {
      return undefined;
    }
  }));
  return found.filter((f) => f !== undefined).sort((a, b) => b.t - a.t).map((f) => f.p);
}

async function imageCandidates(file: string, dirs: ImageDirs): Promise<string[]> {
  if (path.isAbsolute(file)) return [file];
  return [path.join(dirs.project, file), ...(await newestFirst(dirs.outputs.map((d) => path.join(d, file))))];
}

/** Changes when the file is overwritten; undefined when there is no such file. */
async function fileVersion(file: string): Promise<string | undefined> {
  try {
    const st = await fs.stat(file);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return undefined;
  }
}

/** An image as the webview gets it, and the version of the file it was read from. */
export interface FoundImage {
  res: ImageResource;
  version?: string;
}

export class ResourceLoader {
  private glyphs?: Promise<GlyphList>;
  private kpseCache = new Map<string, Promise<string | undefined>>();
  private mapFile: Promise<Map<string, MapEntry>> | undefined;
  private fonts = new Map<string, Promise<FontResource>>();
  private loaded = new Map<string, FontResource>();

  constructor(
    private readonly env: NodeJS.ProcessEnv,
    private readonly log: (msg: string) => void = () => undefined,
  ) {}

  /** Font resources needed by `dls` that are not in `have`, keyed by fontKey. */
  async fontsFor(dls: readonly Pick<DisplayList, 'fonts'>[], have: ReadonlySet<string>): Promise<Map<string, FontResource>> {
    const want = new Map<string, FontDesc>();
    for (const dl of dls) {
      for (const desc of Object.values(dl.fonts ?? {})) {
        const k = fontKey(desc);
        if (!have.has(k) && !want.has(k)) want.set(k, desc);
      }
    }
    const out = new Map<string, FontResource>();
    await Promise.all(
      [...want].map(async ([k, desc]) => {
        out.set(k, await this.font(k, desc));
      }),
    );
    return out;
  }

  /** The text of slot `char` of a Type 1 font loaded already (from its glyph name), if any. */
  textOf(desc: FontDesc, char: number): string | undefined {
    const r = this.loaded.get(fontKey(desc));
    return r?.kind === 'type1' ? r.text?.[char] : undefined;
  }

  /** Image files referenced by `dls` (images_info) that are not in `have`, keyed by file name.
   * A relative name is looked up in `dirs` (see `ImageDirs`). */
  async imagesFor(dls: readonly Pick<DisplayList, 'images_info'>[], have: ReadonlyMap<string, string>, dirs: ImageDirs): Promise<Map<string, FoundImage>> {
    const want = new Set<string>();
    for (const dl of dls) {
      for (const info of Object.values(dl.images_info ?? {})) {
        // cached pictures live in the pass PDF, which draws their (degraded) page
        if (info.file && !info.cached_picture && !have.has(info.file)) want.add(info.file);
      }
    }
    return this.images(want, dirs);
  }

  /** The images of `have` (file name → version) whose file was overwritten since. One that is
   * gone is left out: a program that replaces a file may delete it first. */
  async changedImages(have: ReadonlyMap<string, string>, dirs: ImageDirs): Promise<Map<string, FoundImage>> {
    const changed: string[] = [];
    await Promise.all([...have].map(async ([f, version]) => {
      for (const c of await imageCandidates(f, dirs)) {
        const now = await fileVersion(c);
        if (now === undefined) continue;
        if (now !== version) changed.push(f);
        return;
      }
    }));
    return this.images(changed, dirs);
  }

  private async images(files: Iterable<string>, dirs: ImageDirs): Promise<Map<string, FoundImage>> {
    const out = new Map<string, FoundImage>();
    await Promise.all([...files].map(async (f) => out.set(f, await this.image(f, dirs))));
    return out;
  }

  private font(key: string, desc: FontDesc): Promise<FontResource> {
    let p = this.fonts.get(key);
    if (!p) {
      p = this.loadFont(desc).catch((e: Error) => ({ kind: 'missing', reason: e.message }) as FontResource);
      this.fonts.set(key, p);
      void p.then((r) => this.loaded.set(key, r));
    }
    return p;
  }

  private async loadFont(desc: FontDesc): Promise<FontResource> {
    if (desc.filename) {
      const file = await this.locate(desc.filename);
      if (!file) return { kind: 'missing', reason: `font file not found: ${desc.filename}` };
      const lower = file.toLowerCase();
      if (/\.(otf|ttf|ttc|otc)$/.test(lower)) {
        return { kind: 'sfnt', data: standaloneSfnt(new Uint8Array(await fs.readFile(file)), desc.subfont) };
      }
      if (lower.endsWith('.pfb') || lower.endsWith('.pfa')) {
        const entry = desc.name ? (await this.map()).get(desc.name) : undefined;
        return this.loadType1(file, entry);
      }
      return { kind: 'missing', reason: `unsupported font format: ${path.basename(file)}` };
    }
    const name = desc.name ?? '';
    const entry = (await this.map()).get(name);
    if (!entry?.fontFile) return { kind: 'missing', reason: `no outline font for ${name} in pdftex.map` };
    const file = await this.locate(entry.fontFile);
    if (!file) return { kind: 'missing', reason: `font file not found: ${entry.fontFile}` };
    if (/\.(otf|ttf|ttc|otc)$/i.test(file)) return { kind: 'missing', reason: `TFM font mapped to OpenType (${entry.fontFile})` };
    return this.loadType1(file, entry);
  }

  private glyphList(): Promise<GlyphList> {
    this.glyphs ??= loadGlyphList((file) => this.kpsewhich(file));
    return this.glyphs;
  }

  private async loadType1(file: string, entry: MapEntry | undefined): Promise<FontResource> {
    let encoding: string[] | undefined;
    if (entry?.encFile) {
      const encPath = await this.locate(entry.encFile);
      if (encPath) encoding = parseEncFile(await fs.readFile(encPath, 'latin1'));
    }
    const { upem, glyphs, names } = type1Outlines(new Uint8Array(await fs.readFile(file)), encoding);
    const list = await this.glyphList();
    const text: Record<number, string> = {};
    for (const [code, name] of Object.entries(names)) {
      // cmex sizes of a symbol (summationdisplay, parenleftbigg) are not in the lists: the symbol's own name
      const value = list.get(name) ?? list.get(name.replace(/(?:text|display|big|Big|bigg|Bigg)$/, ''));
      if (value) text[Number(code)] = value;
    }
    return { kind: 'type1', upem, glyphs, text, slant: entry?.slant, extend: entry?.extend };
  }

  private async image(file: string, dirs: ImageDirs): Promise<FoundImage> {
    for (const c of await imageCandidates(file, dirs)) {
      try {
        // before the read: a write in between makes the next check load it again
        const version = await fileVersion(c);
        const data = new Uint8Array(await fs.readFile(c));
        const ext = path.extname(c).toLowerCase();
        if (ext === '.pdf') return { res: { kind: 'pdf', mime: 'application/pdf', data }, version };
        const mime = ext === '.png' ? 'image/png' : ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : '';
        if (!mime) return { res: { kind: 'missing', reason: `unsupported image format ${ext}` } };
        return { res: { kind: 'bitmap', mime, data }, version };
      } catch {
        /* next */
      }
    }
    return { res: { kind: 'missing', reason: `image not found: ${file}` } };
  }

  private async map(): Promise<Map<string, MapEntry>> {
    if (!this.mapFile) {
      this.mapFile = (async () => {
        const file = await this.kpsewhich('pdftex.map');
        if (!file) {
          this.log('pdftex.map not found: Type1 (TFM) fonts will render from the PDF');
          return new Map<string, MapEntry>();
        }
        return parseMapFile(await fs.readFile(file, 'utf8'));
      })();
    }
    return this.mapFile;
  }

  private async locate(file: string): Promise<string | undefined> {
    if (path.isAbsolute(file)) {
      try {
        await fs.access(file);
        return file;
      } catch {
        return this.kpsewhich(path.basename(file));
      }
    }
    return this.kpsewhich(file);
  }

  kpsewhich(file: string): Promise<string | undefined> {
    let p = this.kpseCache.get(file);
    if (!p) {
      p = new Promise((resolve) => {
        execFile('kpsewhich', [file], { env: this.env, timeout: 10000 }, (err, stdout) => {
          const out = stdout?.trim().split('\n')[0];
          resolve(err || !out ? undefined : out);
        });
      });
      this.kpseCache.set(file, p);
    }
    return p;
  }
}
