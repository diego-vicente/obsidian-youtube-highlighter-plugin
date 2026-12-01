# YouTube Highlighter

Status: in use in the author's vault, under active development. Not published in the Obsidian community plugin list.

Watch YouTube videos inside [Obsidian](https://obsidian.md) with a synced transcript, highlight excerpts, annotate timestamps, and export the result to markdown.

## What it does

A `youtube-highlights` code block renders a widget with:

- **An embedded YouTube player.** On iOS the player loads through a bridge page on GitHub Pages (`bridge/index.html`), because YouTube rejects embeds from the app's origin. The playback position is saved and restored.
- **A synced transcript** that follows playback karaoke-style and seeks when you select a line. It is fetched from YouTube in your preferred language and cached. If the fetch fails, you can paste the transcript by hand.
- **Highlights.** Select transcript text to highlight it, down to single words. Select a highlight to edit its display text (to fix transcript errors, or add `**bold**`, `*italic*` or `[[wikilinks]]`) or delete it. The original text is kept.
- **Annotations.** Free-text notes at the current playback time, independent from highlights.
- **Paragraphs.** Per-video separator rules (plain text or regex, optionally hidden) group the transcript into paragraphs, and break mode lets you add manual breaks at any word.
- **Toolbar extras.** Transcript search (with a highlights-only filter), a subtitle view with one timestamped line per entry, auto-scroll toggle, a progress bar with highlight and annotation markers, and a jump to the furthest watched position.
- **Picture-in-picture** on desktop (the ⧉ button), using Electron's `remote` API.

## Installation (from source)

```bash
npm ci && npm run build
```

Copy `main.js`, `manifest.json` and `styles.css` to `<vault>/.obsidian/plugins/youtube-highlighter/`, then enable **YouTube Highlighter** in **Settings → Community plugins**.

## Settings

| Setting | Default | Description |
|---|---|---|
| Transcript language | `en` | Preferred language code for auto-fetched transcripts. |

Separator rules are set per video from the ⚙ button in the widget toolbar.

## Code block format

The code block stores only the video identity:

````markdown
```youtube-highlights
{"videoId": "XKSjCOKDtpk", "title": "Video title"}
```
````

Highlights, annotations, separator rules, manual breaks and playback positions are stored in the plugin's `data.json`, keyed by video ID, so Obsidian Sync carries them. Cached transcripts live in `<plugin folder>/transcripts/<videoId>.json`.

## Commands

- **Insert video** asks for a YouTube URL (`watch?v=`, `youtu.be/`, `embed/`, `v/`) or an 11-character video ID and inserts a code block at the cursor.
- **Convert to markdown** replaces the code block under the cursor (or the first in the note) with portable markdown. Highlights and annotations are sorted by time, and manual breaks become blank lines:

  ```markdown
  ## [Video title](https://www.youtube.com/watch?v=ID)

  > [MM:SS](https://www.youtube.com/watch?v=ID&t=S) ==highlighted text==
  > [MM:SS](https://www.youtube.com/watch?v=ID&t=S) annotation text
  ```

## Web Clipper setup

[`clipper-template-fixed.json`](clipper-template-fixed.json) is an [Obsidian Web Clipper](https://obsidian.md/clipper) template. Import it in the Web Clipper settings. On `youtube.com/watch`, `m.youtube.com/watch` and `youtu.be/` pages it creates a note in `Reference/Videos` named after the video, with a `youtube-highlights` code block and the properties `aliases`, `source`, `author`, `cast`, `image` (thumbnail), `published`, `created` and `tags: video`. It reads the page's Open Graph tags; the older `clipper-template.json` reads schema.org data instead.

## Obsidian Publish

On a Publish site with a custom domain, a separate `publish.js` renders a read-only view: player, progress bar and the list of highlights and annotations. When you leave a note whose widget changed, the plugin writes a compact `publish` key with that data into the code block; an orange dot in the widget shows pending changes.

```bash
npm run build:publish   # builds publish.js
npm run deploy:css      # merges the widget CSS into the vault's publish.css (set VAULT_PATH)
```

Copy `publish.js` to the vault root and publish both files.

## Development

```bash
npm run dev     # esbuild watch mode
npm run build   # type check and production build
npm run lint    # eslint
```

See [ARCHITECTURE.md](ARCHITECTURE.md) for the module map, data flow and design decisions.

## License

[0-BSD](LICENSE).
