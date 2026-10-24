# Architecture

## What this plugin does

YouTube Highlighter renders an interactive widget from a `youtube-highlights` fenced code block. The widget contains an embedded YouTube player, a synced scrolling transcript (karaoke-style), and tools for highlighting text and adding annotations. A command exports everything to portable Obsidian markdown.

## Data storage

All mutable user data lives **outside** the code block to avoid the re-render problem (writing to the code block triggers Obsidian to destroy and recreate the rendered element, killing the YouTube iframe).

| What | Where | Format |
|---|---|---|
| Video identity | Code block JSON | `{ videoId, title }` |
| Highlights, annotations, transcript settings, manual breaks | `<pluginDir>/data/<videoId>.json` | `VideoUserData` |
| Cached transcript | `<pluginDir>/transcripts/<videoId>.json` | `TranscriptEntry[]` |
| Plugin-wide settings | Obsidian's `data.json` (via `loadData/saveData`) | `YouTubeHighlighterSettings` |

## Key data types (`src/types.ts`)

- **`VideoData`** — minimal identity stored in the code block: `{ videoId, title }`.
- **`VideoUserData`** — per-video mutable state: `highlights`, `annotations`, `transcriptSettings`, `manualBreaks`.
- **`TranscriptEntry`** — `{ text, offset, duration }` — a single subtitle segment.
- **`Highlight`** — word-level selection: `{ id, text, displayText?, startEntryIndex, startCharOffset, endEntryIndex, endCharOffset, startTime, endTime }`. Single color, exports as `==...==`. The optional `displayText` array holds user-edited text per entry (supports inline markdown).
- **`Annotation`** — `{ id, timestamp, text }` — free-text note at a timestamp, independent from highlights.
- **`SeparatorRule`** — `{ pattern, isRegex, hidden }` — configurable paragraph break trigger.
- **`TranscriptDisplaySettings`** — `{ separators: SeparatorRule[] }` — per-video display config.
- **`ManualBreak`** — `{ entryIndex, charOffset }` — user-placed paragraph break. `charOffset: 0` = entry-level, `charOffset > 0` = mid-subtitle split.

### Migration helpers

- `migrateTranscriptSettings()` — handles three historical formats of separator config.
- `normalizeManualBreaks()` — converts legacy `number[]` format to `ManualBreak[]`.

## Module map

```
src/
  main.ts                    Plugin lifecycle (onload/onunload), registers everything
  types.ts                   All interfaces, constants, migration helpers
  settings.ts                Plugin-wide settings tab (transcript language)
  code-block-processor.ts    Renders the widget, wires up all sub-components, PiP
  player.ts                  YouTube player wrapper (desktop + iOS bridge)
  transcript.ts              Innertube API fetch + manual paste parser
  transcript-view.ts         Transcript rendering, paragraph grouping, sync, break mode
  transcript-settings-modal.ts  Per-video separator rules editor (modal)
  highlights.ts              Word-level highlighting via DOM Range API
  highlight-editor.ts        Obsidian Modal for editing highlight display text
  annotations.ts             Annotations panel + toolbar (highlight/break/settings buttons)
  export.ts                  "Convert to markdown" command
  insert-command.ts          "Insert video" command with URL parsing
  video-data-store.ts        Persistence layer for VideoUserData
  publish.ts                 Standalone Publish renderer (IIFE, no Obsidian deps)
  publish-sync.ts            Auto-sync: enriches code blocks with publish data
  youtube-player.d.ts        Type declarations for youtube-player npm package
  utils/
    dom.ts                   debounce()
    time.ts                  secondsToTimestamp(), timestampToSeconds()
    highlight-text.ts        Display text resolution (getHighlightDisplayText, etc.)
    inline-markdown.ts       Inline markdown parser (bold, italic, wikilinks)

(root)
  esbuild.publish.mjs        Build config for publish.js (separate from plugin build)
  deploy-publish-css.mjs     Merges widget CSS into vault's publish.css
  publish.css                Widget-only styles for the Publish renderer
```

## Rendering pipeline (`code-block-processor.ts`)

When Obsidian encounters a `youtube-highlights` code block:

1. **Parse** code block JSON → `VideoData`
2. **Load** user data from `VideoDataStore`
3. **Create player** — `createPlayer()` returns a `PlayerWrapper`
4. **Load transcript** — cache → auto-fetch (Innertube) → manual paste fallback
5. **Create transcript view** — `createTranscriptView()` renders paragraphs, starts sync polling
6. **Set up highlighting** — `setupHighlighting()` wires mouseup/selectionchange → highlight creation
7. **Create annotations view** — toolbar buttons + annotation list
8. Build info stamp (debug)

### Transcript display pipeline (`transcript-view.ts`)

```
TranscriptEntry[]
    │
    ▼
splitMultiSeparatorEntries()     ← splits entries containing multiple separators
    │                               into separate DisplaySegments with char ranges
    ▼
applyMidEntryBreaks()            ← splits segments at mid-entry ManualBreak positions
    │
    ▼
groupIntoParagraphs()            ← groups into DisplayParagraph[] using:
    │                               separator regex match OR ManualBreak key match
    ▼
renderParagraphs()               ← renders <p> with <span> per segment
    │                               builds entrySpanMap: entryIndex → span[]
    │                               attaches click handlers (seek or break toggle)
    ▼
entrySpanMap                     ← used by highlights for DOM wrapping/restoration
                                    and by sync for active-segment highlighting
```

Key types in this pipeline:
- **`DisplaySegment`** — `{ text, offset, sourceIndex, sourceCharStart, sourceCharEnd }` — a renderable text fragment mapped back to its source entry and character range.
- **`CompiledSeparators`** — pre-compiled regexes from `SeparatorRule[]`: `midTextSplitPattern` (lookahead for splitting), `startsWithPattern` (paragraph break detection), `hiddenStripPattern` (strip from display).

## YouTube player (`src/player.ts`)

Two implementations behind the `PlayerWrapper` interface:

- **Desktop/Android** — uses `youtube-player` npm package directly with `youtube-nocookie.com` host. Obsidian's Electron sets the Referer header.
- **iOS** — YouTube rejects embeds from Capacitor's `capacitor://localhost` origin (error 153). Solved with a **bridge page** hosted on GitHub Pages (`bridge/index.html`) that wraps the YouTube IFrame API and communicates via `postMessage`. Protocol documented in `player.ts`.

### Picture-in-Picture (desktop only)

A ⧉ button in the info row toggles native macOS Picture-in-Picture. This is non-trivial because the YouTube `<video>` element lives inside a cross-origin iframe that the parent document cannot access via normal DOM APIs.

**How it works** — uses Electron's `remote` module to bypass cross-origin restrictions:

1. `require('electron').remote.getCurrentWebContents().mainFrame.framesInSubtree` lists all frames in the webContents, including cross-origin ones.
2. The YouTube iframe is identified by matching its URL against the video ID.
3. `frame.executeJavaScript(script, true)` executes code inside the YouTube iframe's context. The `true` flag simulates a user gesture, satisfying the browser's transient activation requirement for `video.requestPictureInPicture()`.

**Background tab media controls**: when the Obsidian tab is backgrounded, Chromium throttles the iframe's JS execution, breaking YouTube's own pause/play controls in the PiP overlay. To fix this, the injected script registers direct `navigator.mediaSession` action handlers that call `video.pause()` / `video.play()` on the raw `HTMLVideoElement`, bypassing YouTube's JS entirely.

**Back-to-tab navigation**: when the user clicks PiP's "back to tab" button, the `<video>` fires a `leavepictureinpicture` event. The injected listener sends a `postMessage` (`{ type: 'yt-highlighter-pip-exit', videoId }`) to the parent window. A global listener registered by `registerPipExitListener()` in `main.ts` receives this message, focuses the Obsidian window via `electron.remote.getCurrentWindow().focus()`, and reveals the correct workspace leaf via `workspace.revealLeaf()`.

**Limitations**:
- Desktop only (requires Electron's `remote` API).
- Pause/play in PiP can be finnicky when the tab is heavily throttled — the Media Session handlers help but are not 100% reliable.
- The Document Picture-in-Picture API (`documentPictureInPicture.requestWindow()`) is present in Electron 39 but non-functional — Obsidian does not enable the `documentPictureInPicture` flag on its `BrowserWindow`. This is why the native video PiP approach via `remote` is used instead.

## Highlighting (`src/highlights.ts`)

- **Creating**: user selects text → `mouseup` (desktop) or stashed `selectionchange` + button (mobile) → `applyHighlightFromRange()` maps DOM Range to `(entryIndex, charOffset)` pairs → wraps text nodes in `<span class="yt-highlighter-highlight">`.
- **Restoring**: on re-render, `restoreHighlight()` walks `entrySpanMap` spans sequentially via `findTextNodeAtOffsetAcrossSpans()` to resolve stored character offsets, creates a Range, and wraps it. This handles entries split into multiple spans correctly.
- **Editing**: click/tap on highlight → opens `HighlightEditorModal` (see below) instead of removing. Deletion is available via a button in the editor.

### Editable highlight display text (`src/highlight-editor.ts`)

Users can edit the display text of highlights to fix transcript errors, add formatting, or rephrase for clarity. The original verbatim text (`highlight.text`) is preserved immutably; the edited version lives in `highlight.displayText`.

**Data model**: `displayText` is an optional `string[]` on `Highlight`, one element per transcript entry in the range `[startEntryIndex, endEntryIndex]`. This per-entry structure keeps karaoke sync working — each entry's highlight spans show only that entry's edited text, so the active-segment class lights them up independently.

**Inline markdown**: each `displayText` string supports `**bold**`, `*italic*`, and `[[wikilinks]]` (with `[[target|alias]]` syntax). Parsing is handled by `src/utils/inline-markdown.ts`, which provides:
- `renderInlineMarkdown(container, markdown)` — DOM-based rendering for the plugin
- `inlineMarkdownToHtml(markdown)` — HTML string output (used by the publish renderer)

**Editor UI**: `HighlightEditorModal` (extends Obsidian `Modal`) shows one input field per transcript entry, each with its timestamp and original text for reference. A live preview renders the combined formatted text. Buttons: "Reset to original", "Delete highlight", "Save".

**DOM replacement**: after saving, `applyDisplayText()` in `highlights.ts` distributes the `displayText` array across highlight wrapper spans, grouped by parent transcript segment. Non-first groups get a leading space to match the transcript renderer's spacing convention.

**Consumers of displayText**:
- **Export** (`src/export.ts`): `getHighlightDisplayText()` joins the array with spaces for `==${text}==` output. Inline markdown passes through as-is (Obsidian renders it in the exported note).
- **Publish renderer** (`src/publish.ts`): joins and renders inline markdown to HTML via `renderPublishInlineMarkdown()`.
- **Transcript DOM**: replaced in-place via `applyDisplayText()` using `renderInlineMarkdown()`.

**What does NOT change**: highlight creation, highlight restoration (uses `(entryIndex, charOffset)` coordinates, never `text`/`displayText`), karaoke sync, progress bar, player.

## Manual line breaks

Users place paragraph breaks at word-level precision within the transcript:

1. **Break mode**: toolbar "Break" button toggles `transcriptView.breakMode`. In break mode, clicking a segment fires `onBreakToggle(entryIndex, charOffset)` instead of seeking.
2. **Click resolution**: `resolveClickCharOffset()` uses `caretPositionFromPoint` / `caretRangeFromPoint` to find the exact click position, then `snapToWordBoundary()` aligns to a word edge.
3. **Storage**: `ManualBreak { entryIndex, charOffset }` in `VideoUserData.manualBreaks`. `charOffset: 0` = break before entire entry, `charOffset > 0` = mid-entry split.
4. **Rendering**: `applyMidEntryBreaks()` splits affected `DisplaySegment`s. `groupIntoParagraphs()` uses break keys (`"entryIndex:charOffset"`) to start new paragraphs.
5. **Visual**: break marker segments get a left accent border via `.yt-highlighter-transcript-segment--break`.

## Export (`src/export.ts`)

The "Convert to markdown" command:

1. Finds the `youtube-highlights` code block nearest to the cursor
2. Loads user data + cached transcript
3. Merges highlights (`==text==`) and annotations into `ExportItem[]`, sorted by timestamp
4. Inserts blank lines between items separated by manual breaks (resolved to timestamps via `resolveBreakTimestamps()`)
5. Replaces the code block in the editor with the generated markdown

## Transcript fetching (`src/transcript.ts`)

Uses Obsidian's `requestUrl()` with the YouTube **Innertube `/player` API** (ANDROID client). Steps:

1. POST to `/youtubei/v1/player` with video ID → get caption track URLs
2. Fetch the XML subtitle track, preferring the configured language
3. Parse either format-3 XML (milliseconds) or legacy XML (seconds)
4. Cache in `<pluginDir>/transcripts/<videoId>.json`
5. Fallback: manual paste UI (textarea → `parseManualTranscript()`)

## Obsidian Publish (`src/publish.ts`, `src/publish-sync.ts`)

The plugin supports read-only rendering on Obsidian Publish via two cooperating modules:

### Auto-sync (`src/publish-sync.ts`)

Enriches code blocks with a `publish` key so the data is available to the browser-side renderer.

- **Dirty tracking**: `markPublishDirty(filePath, videoId)` is called by `code-block-processor.ts` whenever highlights, annotations, settings, or breaks change. Tracks which files need updating.
- **Write trigger**: on `layout-change`, checks if a dirty file is no longer visible in any workspace leaf. Only then writes the enriched JSON, avoiding the re-render problem.
- **Flush on unload**: `flushAllPublishData()` writes all remaining dirty files synchronously via `vault.process()` when the plugin is disabled or Obsidian closes.
- **Compact format**: the enriched code block is kept to 5 lines max. The `publish` key is a single compact JSON line containing `{ highlights, annotations, duration }`. No transcript data is embedded.
- **Dirty change listeners**: `onPublishDirtyChange()` notifies subscribers when dirty state changes. Used by the publish-dirty indicator in the info row.

### Publish-dirty indicator

A small orange dot in the widget's info row that appears when the code block's `publish` data is out of date (user has made changes but hasn't navigated away yet to trigger the auto-sync). Hovering shows a tooltip explaining that navigating away will sync the data. The dot disappears automatically when the sync completes (via `onPublishDirtyChange` listener).

### Publish renderer (`src/publish.ts`)

A standalone IIFE (~5KB) that runs on Obsidian Publish sites (custom domain required). Built separately via `esbuild.publish.mjs`.

- Registers a `youtube-highlights` code block processor via `publish.registerMarkdownCodeBlockProcessor()`.
- Parses the `publish` key from the code block JSON.
- Renders: YouTube player (IFrame API for `seekTo`), progress bar with highlight ranges and annotation markers, chronological list of highlights (`<mark>` tags) and annotations (italic) with clickable timestamps.
- Guards against undefined arrays with `Array.isArray()` checks (Publish can call the handler before the page fully resolves).
- Falls back to a plain YouTube link if no `publish` key is present.

### Widget CSS (`publish.css`)

Styles for `yt-pub-*` classes. Uses Obsidian CSS variables only (no hardcoded fallbacks). Merged into the vault's `publish.css` by `deploy-publish-css.mjs` using a marker comment for idempotent replacement.

## Build

- `npm run build` — `tsc -noEmit -skipLibCheck && node esbuild.config.mjs production`
- `npm run build:publish` — `node esbuild.publish.mjs production` (standalone IIFE for Publish)
- `npm run deploy:css` — `node deploy-publish-css.mjs` (merges widget CSS into vault's `publish.css`)
- `npm run build:all` — runs all three: `build` + `build:publish` + `deploy:css`
- `npm run dev` — esbuild watch mode
- `npm run lint` — eslint
- `esbuild.config.mjs` injects `BUILD_TIMESTAMP` via `define` for debug display
- After build, copy `main.js`, `manifest.json`, `styles.css` to the vault plugin folder

### Testing vault

- Plugin installed at: `<Vault>/.obsidian/plugins/youtube-highlighter/`
- Test note: `Reference/Videos/YouTube Highlighter test.md` (videoId `XKSjCOKDtpk`)

## Bridge page (iOS)

- Source: `bridge/index.html`
- Deployed to: `https://diego-vicente.github.io/obsidian-youtube-highlighter-plugin/`
- Auto-deployed via `.github/workflows/deploy-bridge.yml` on push
- Repo is **public** (required for free GitHub Pages)

## CSS conventions (`styles.css`)

All classes prefixed with `yt-highlighter-`. CSS classes are collected in `const CSS = { ... } as const` objects per module. No inline styles (Obsidian lint rule). Uses Obsidian CSS variables (`--background-primary`, `--text-muted`, `--interactive-accent-hsl`, etc.) for theme compatibility.

## Obsidian lint rules

- Command IDs must not include the plugin ID
- Command names must not include the plugin name
- No inline styles — use CSS classes
- Sentence case for UI text
