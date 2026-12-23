// Messages between the extension host and the preview webview.
import type { FontResource, ImageResource } from './fontKey';
import type { PackedPages } from './pages';
import type { DisplayList, Fragment, PdfLink, Placement } from './protocol';

export type ScreenKind = 'starting' | 'compiling' | 'error' | 'noMain' | 'notInstalled' | 'stopped' | 'unsupported';

export interface Action {
  label: string;
  command: string;
  args?: unknown[];
  primary?: boolean;
}

export type PillKind = 'live' | 'busy' | 'ok' | 'warn' | 'error' | 'idle';

export type HostToWebview =
  | { type: 'screen'; screen: ScreenKind | null; title?: string; message?: string; detail?: string; actions?: Action[] }
  | { type: 'banner'; text: string | null; kind?: 'info' | 'warn' | 'error'; actions?: Action[] }
  | { type: 'status'; text: string; kind: PillKind; tooltip: string }
  | {
      type: 'layout';
      pages: PackedPages[];
      pagesTotal: number;
      placements: Placement[];
      keepFromRevision: number | null;
      /** The background PDF, when some page may need it. */
      pdf: Uint8Array | null;
      /** Panel's monotonic display serial. It is never reused within a panel (rtex's own
       * layout_version may restart at 1 with a new engine); links must match it exactly. */
      layoutVersion: number;
    }
  | { type: 'links'; links: PdfLink[]; layoutVersion: number }
  | { type: 'paragraph'; parId: number; dl: DisplayList; fragments: Fragment[]; revision: number }
  | { type: 'dropOverlays'; parIds?: number[] }
  | { type: 'resources'; fonts: [string, FontResource][]; images: [string, ImageResource][] }
  /** `size`: the target is the exact character, of that font size; the preview puts a caret there. */
  | { type: 'reveal'; page: number; x: number; y: number; force: boolean; size?: number }
  | { type: 'config'; follow: boolean; invert: boolean; zoom?: string; main?: string }
  | { type: 'hint'; text: string }
  | { type: 'reset' };

/** A run of text on a page drawn from the PDF, in sp: left edge, baseline, width, font size. */
export interface PdfWord {
  text: string;
  x: number;
  y: number;
  w: number;
  size: number;
}

export type WebviewToHost =
  | { type: 'ready' }
  | { type: 'jump'; page: number; x: number; y: number; pdfText?: PdfWord[] }
  | { type: 'openLink'; url: string }
  | { type: 'command'; command: string; args?: unknown[] }
  | { type: 'setFollow'; value: boolean }
  | { type: 'error'; message: string }
  | { type: 'log'; message: string };
