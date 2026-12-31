# Changelog

## 0.0.8

- Sharper text in the preview: OpenType and TrueType glyphs are drawn by the browser's own text renderer at their on-screen size (still at the glyphs and positions TeX chose), and each page's canvas matches the device pixels it is shown on, so it is no longer stretched by a pixel at fractional display scales. Thanks to @Mornedusk (#49).
- Pages drawn from the PDF (TikZ, todonotes and other content the live renderer cannot draw) no longer stay "approximate" until Recompile after the preview starts a session: closing one PDF no longer shuts down the PDF reader that the next PDF needs. Thanks to @Steve-Li-1998 (#52).
- Cursor sync reaches a breakable box (tcolorbox) that is split over pages. Needs rtex 0.0.12 (#51, reported by @PengLeyi).
- Text after a scoped `\color`, and text on the page after a break, has the right colour in a live edit. Needs rtex 0.0.12 (#54, reported by @WangMeng20152019).
- A figure that another program overwrites in place (a `.pdf`, `.png` or `.jpg` exported again by MATLAB or Python) is drawn again by itself. Before, a changed `.pdf` started no compile, and even **Recompile** kept showing the old image (#55, reported by @EvanMa1).
- Live edits on pages with TikZ and other PDF-drawn content show much sooner: the preview keeps the page's picture between edits and draws only the edited paragraph, instead of drawing the whole page again on every key.
- Selected text in the preview stays selected while you edit another paragraph: a live edit updates only the changed words of the selectable text instead of the whole page's.
- A new layout of a long document reaches the preview faster, and VS Code no longer stalls on it: pages are sent as bytes and decoded when they are drawn, instead of all at once (37 MB for a 300-page book). The extension also needs less memory.

## 0.0.7

- A live compile that fails while you type (a half-typed `\frac`) keeps the paragraph's last good result on screen instead of blanking it; the error still shows in the Problems panel and the status bar. Thanks to @dfshfghj (#43, #44).
- Fonts from TrueType and OpenType collections (`.ttc`, `.otc`, such as many system CJK fonts) are drawn in the preview: the face the document uses is taken out of the collection. Thanks to @dfshfghj (#45, #46).
- A `standalone` document's edits are explained as waiting for the full compile because the class sizes the page to its content. Needs rtex 0.0.9, which stops restarting the engine on each such edit (engine issue #62, reported by @dfshfghj).
- Files loaded with `\subfile` or `\subimport` get cursor sync, and their unsaved text reaches the full compile. Needs rtex 0.0.9 (#40, reported by @PengLeyi).
- The cursor's place in math is shown on the symbol it is on, and a click on a math symbol puts the cursor on the command that prints it: `\alpha`, `\sum`, `\leq` and other symbol commands are matched with the symbols in the preview (read from the fonts' glyph names), and a paragraph that runs onto the next page is matched with its source as a whole, so a repeated equation is no longer taken for its other copy. Reported by @dfshfghj (#41).
- Images a package writes while the document compiles (ltmermaid diagrams, the svg package's converted files) are drawn in the preview instead of grey placeholders: they are looked up in the build directories too, and an image that was missing is looked for again on the next update. Thanks to @Steve-Li-1998 (#37, #38).

## 0.0.6

- Math copied from the preview reads as the symbols it shows: `\to` copies as →, `\in` as ∈, Greek letters and `\leftarrow` as themselves, instead of `!`, `2` or nothing. The text layer reads glyph names from TeX's glyph lists. Thanks to @dfshfghj (#19, #36).
- Two-column documents: a live edit to a paragraph that runs from one column into the next stays where the column puts it after the next layout arrives. Before, its rows in the second column were redrawn under the first column. Needs rtex 0.0.8 for the edit to be shown live at all (engine issue #47, reported by @Asianfleet).
- The preview can open to the left of the source (or above or below it): set `realtimeTex.preview.editorGroup`, like LaTeX Workshop's `latex-workshop.view.pdf.tab.editorGroup`. The editor title bar button now shows the preview's own icon, a page with a yellow lightning bolt, so it no longer looks like LaTeX Workshop's View LaTeX PDF button. Suggested by @pasiooooo (#32).
- Several documents can be previewed at once: opening the preview of another main file opens a second preview tab with its own engine instead of replacing the first, so switching between them needs no recompile. Commands (Export PDF, Recompile, the status bar) act on the preview of the active editor's document, or on the focused preview. Closing a preview stops only its engine, and VS Code restores each preview to its own document. Suggested by @emberrolland (#22).
- Jumping from the preview into a file no editor had open no longer leaves the status saying "A full compile is running because unchanged": rtex schedules no compile when the text it gets is the same as what it has. Thanks to @Steve-Li-1998 (#27, #28).
- The preview toolbar gets its buttons and labels back when a panel that was very narrow is made wider again. Before, Recompile stayed hidden until the window was reloaded. A shorter status text also brings back the items a longer one hid. Thanks to @Steve-Li-1998 (#30, #31).

## 0.0.5

- **Install rtex** and **Update rtex Engine** no longer fail with HTTP 404 in the minutes after an engine release is published, while its archives are still being built: they take the newest release that already has this machine's archive and checksum.
- A live update draws into the page's canvas instead of a new one: the redraw after a keystroke takes about one frame instead of two (16 ms instead of 31 ms from the update to the drawn page, 300-page book at a 2x display).
- Long documents scroll without running out of memory: pages more than a screen away from the view give their canvas and text layer back and are drawn again when they come near. Before, every page scrolled past kept its canvas, about 17 MB each at a 2x display, and the preview of a 300-page book grew past 10 GB.
- A full compile redraws only the pages it changed. Before, every page on screen was drawn again after each compile, about 75 ms of work per compile at a 2x display (now 17 ms when no page changed).
- The editor's cursor shows in the preview: a blinking caret on the character it is at, including in tables, footnotes and margin notes, and it follows as you move or type. Ctrl+Alt+J scrolls there as before. Text only the PDF has (TikZ labels) gets no caret; the preview scrolls to its paragraph instead.
- Jump to source is exact: double-clicking (or Ctrl/Cmd+clicking) a word in the preview puts the cursor on that character in the source, not at the start of the paragraph's line. Text printed by a macro (`\ref`, `\cite`, `\today`) puts it just after the text before the macro. On pages drawn from the PDF, text the display list does not have, such as TikZ labels, is matched with the PDF's own text. Footnote text maps to the `\footnote` it comes from, in tables the cell under the pointer counts, and the E2E suite checks every character of a document of tables, TikZ, floats, footnotes, lists, math, minipages, multicolumn text, margin notes, hyphenated and repeated words. A first step toward editing in the preview (#11).

## 0.0.4

- Text in the preview can be selected and copied: each page carries an invisible text layer over the words the canvas draws, including paragraphs updated live. Suggested by @EvanMa1 (#19).
- New `realtimeTex.env` setting: environment variables for rtex and TeX, with `${mainDir}` and `${workspaceFolder}`. Set the `TEXMFHOME` or `TEXINPUTS` your own build uses (LaTeX Workshop's tools, a `.latexmkrc`) so the preview and **Export PDF** read the project's own `texmf` folder too (#14).
- The build files no longer fill the drive VS Code keeps them on: from rtex 0.0.7 they link to the files of the main file's folder instead of copying the whole folder, three times over (#13, #15). Run **Realtime TeX: Update rtex Engine** once it is released.
- Internal link navigation keeps up to 50 previous positions. Use the mouse back button to return; positions adapt to zoom changes and are cleared when the document resets.
- Hyperlinks in the preview: the link annotations of the background PDF (`\href`, `\url`, `\ref`, table of contents, …) are laid over the pages. Clicking one opens the URL or jumps within the document. Works on pages drawn from display lists too, and links under a paragraph being edited stay hidden until the next full compile so they cannot point at moved text.
- PDF links are parsed in a worker from the displayed layout's PDF snapshot. Link areas and destinations account for page rotation and cropping; visible link nodes are reused to preserve keyboard focus.

## 0.0.3

- The extension is now called **Realtime TeX**, and new releases are published to the VS Code Marketplace.
- **Preview This File Only** previews one file of a project on its own. A file with its own `\documentclass` is previewed as it is; a file without one is wrapped in the new `realtimeTex.previewTemplate` setting (a plain `article` by default), with its paths resolved from the main file's folder. Suggested by @EvanMa1 (#9).

## 0.0.2

- Double-clicking the preview now jumps to the source even when that paragraph comes from a file no editor has open, such as an `\include`d chapter. Before, it said "No source paragraph found". Thanks to @Steve-Li-1998 (#7).

## 0.0.1

First release.

- Live preview that re-typesets the edited paragraph through rtex's fast path and installs background layouts as they arrive.
- Native display-list renderer for OpenType/TrueType fonts (glyph indices) and Type1/TFM fonts (through `pdftex.map`), with colors, rules, images and graphicx transforms. Pages it cannot draw exactly fall back to the background PDF, rendered by pdf.js.
- Live markers next to the line numbers: a solid green bar beside the parts that update live as you type, a dotted amber bar beside the parts that wait for the full compile, with the reason on hover (`realtimeTex.editor.liveMarkers`).
- **Install rtex** downloads the prebuilt engine of the latest realtime-tex release (v0.0.2 and later) for Linux (x86_64, arm64), macOS (arm64, x86_64) or Windows (x86_64), checks its SHA-256 and unpacks it into the extension's storage; no Rust needed. **Install rtex (Build from Source)** still builds realtime-tex `main` with `cargo`, and `realtimeTex.installFrom` picks the default. Updates follow the way the rtex in use was installed (a newer release, or new commits on `main`). **Install TeX Live** downloads realtime-tex's installer script instead of cloning the repository.
- `realtimeTex.engine.fastBudgetMs` defaults to 50 ms, rtex's own default since 0.0.2.
- Windows support (realtime-tex `3741920`): the preview runs rtex natively on Windows. **Install rtex** and **Install TeX Live** run their scripts in Git Bash, the managed binary is `rtex.exe`, and lualatex is found as `lualatex.exe`. CI runs the integration suite on Linux, macOS and Windows.
- Two-way navigation: the preview follows the cursor, and a double-click in the preview jumps to the source.
- LaTeX errors and warnings in the Problems panel; a status pill and status bar entry that explain what the engine is doing.
- Export PDF, recompile, restart and stop commands; automatic main-file detection.
- Guided setup: walkthrough, **Check Setup**, one-click **Install rtex** (build from source) and an optional minimal TeX Live install.
- A first compile that fails or takes long explains itself (with the LaTeX log one click away) instead of waiting silently.
- Keep rtex up to date: **Update rtex Engine** pulls the latest realtime-tex, rebuilds it and restarts the engine; the `realtimeTex.updateCheck` setting (`notify` / `auto` / `off`) checks once a day.
- Follows realtime-tex `e5cab6a`: a full compile that produces no pages (`compile: Failed`) keeps the previous pages on screen with a banner (before the first layout it explains the failure); paragraphs rtex reports as `removed` are cleared; TikZ pictures reused from the picture cache are drawn from the PDF; new routing reasons are explained in plain words.
- Engine settings: `realtimeTex.engine.eligibility`, `realtimeTex.engine.fastBudgetMs`, `realtimeTex.engine.pictureCache` (passed to `rtex serve` only when changed, so older rtex builds still start); changing them restarts the engine.
- Removed the workaround for projects with subfolders: rtex creates them itself since `e324bef` (update rtex with **Update rtex Engine**).
- Debugging: `realtimeTex.debug.enabled` (and `realtimeTex.debug.directory`) makes rtex save a bundle for every live-engine failure; the extension announces each bundle with **Reveal Bundle** / **Copy Path**. **Open Debug Folder** opens the folder.
