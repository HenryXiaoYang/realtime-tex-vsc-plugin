// The display lists of a layout's pages, kept as the JSON rtex wrote and decoded page by page:
// all of them are 37 MB for a 300-page book, of which the preview shows a few pages.
import type { DisplayList, PageUpdate } from './protocol';

/** A page in the extension host: its display list as UTF-8 JSON, and what is needed of every page. */
export interface HostPage extends PageUpdate, Pick<DisplayList, 'fonts' | 'images_info'> {
  json: Uint8Array;
}

/** Pages on their way to the preview, `length` bytes of `data` each. */
export interface PackedPages {
  pages: (Omit<PageUpdate, 'dl'> & { length: number })[];
  data: Uint8Array;
}

type Report = (message: string) => void;

/** Give `page` its display list, decoded from `json` when it is first read. An unreadable one is
 * reported and stays empty, so that the other pages still work. */
function decodeLater<P extends Omit<PageUpdate, 'dl'>>(page: P, json: Uint8Array, report: Report): P & { dl: DisplayList } {
  let bytes: Uint8Array | undefined = json;
  let dl: DisplayList = { kind: 'page', fonts: {}, lines: [], other: [], flags: {}, width: 0, height: 0, depth: 0 };
  return Object.defineProperty(page, 'dl', {
    enumerable: true,
    get() {
      if (!bytes) return dl;
      const text = new TextDecoder().decode(bytes);
      bytes = undefined;
      try {
        dl = JSON.parse(text);
      } catch (e) {
        page.exact = false; // the PDF, if there is one, shows it
        report(`page ${page.page}: unreadable display list: ${String(e)}`);
      }
      return dl;
    },
  }) as P & { dl: DisplayList };
}

/** Parse a line of `rtex serve`. The display lists of a layout are cut out by the fields next to
 * them, in the order rtex writes them (quotes in strings are escaped, so no text looks like a
 * field); a layout in any other order is parsed whole. */
export function parseMessage(line: string, report: Report): Record<string, unknown> {
  if (line.startsWith('{"event":"LayoutUpdate"')) {
    try {
      return cutLayout(line, report);
    } catch {
      // parsed whole below
    }
  }
  const ev = JSON.parse(line);
  return ev.event !== 'LayoutUpdate' ? ev : { ...ev, pages_changed: ev.pages_changed.map((p: PageUpdate) => hostPage(p, JSON.stringify(p.dl), report)) };
}

function cutLayout(line: string, report: Report): Record<string, unknown> {
  const field = '"pages_changed":[';
  const start = line.indexOf(field) + field.length;
  const end = line.indexOf('],"pages_total":', start);
  const pages: HostPage[] = [];
  for (let at = start; at < end; ) {
    const next = line.indexOf(',{"page":', at);
    const stop = next < 0 || next > end ? end : next;
    const page = line.slice(at, stop);
    const lines = page.indexOf(',"lines":[');
    const flags = page.indexOf(',"flags":', page.indexOf(',"other":[', lines));
    // fails when a field was not found: the braces no longer match
    const rest = JSON.parse(page.slice(0, lines) + page.slice(flags));
    if (Object.keys(rest).pop() !== 'dl' || !rest.dl.fonts) throw new Error('another field order');
    pages.push(hostPage(rest, page.slice(page.indexOf(',"dl":') + 6, -1), report));
    at = stop + 1;
  }
  return { ...JSON.parse(line.slice(0, start) + line.slice(end)), pages_changed: pages };
}

/** `dl`: the display list, with or without its lines. */
function hostPage({ page, exact, hash, dl }: PageUpdate, text: string, report: Report): HostPage {
  const json = new TextEncoder().encode(text);
  return decodeLater({ page, exact, hash, width: dl.page_width, height: dl.page_height, fonts: dl.fonts, images_info: dl.images_info, json }, json, report);
}

/** Pack pages for a message to the preview: a few to a buffer, because VS Code carries at most 253
 * buffers per message, and because a page that is not drawn keeps its whole buffer in memory. */
export function packPages(pages: readonly HostPage[]): PackedPages[] {
  const perBuffer = Math.max(8, Math.ceil(pages.length / 200));
  const out: PackedPages[] = [];
  for (let i = 0; i < pages.length; i += perBuffer) {
    const group = pages.slice(i, i + perBuffer);
    const data = new Uint8Array(group.reduce((n, p) => n + p.json.length, 0));
    let at = 0;
    for (const { json } of group) {
      data.set(json, at);
      at += json.length;
    }
    out.push({ pages: group.map(({ page, exact, hash, width, height, json }) => ({ page, exact, hash, width, height, length: json.length })), data });
  }
  return out;
}

export function unpackPages(packed: readonly PackedPages[], report: Report): PageUpdate[] {
  return packed.flatMap(({ pages, data }) => {
    let at = 0;
    return pages.map(({ length, ...page }) => {
      const json = data.subarray(at, at + length);
      at += length;
      return decodeLater(page, json, report);
    });
  });
}
