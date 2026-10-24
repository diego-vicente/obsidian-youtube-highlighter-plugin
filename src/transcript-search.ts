import type {TranscriptEntry} from "./types";
import type {TranscriptView} from "./transcript-view";

// ─── CSS class names ─────────────────────────────────────────────────

/** CSS class for highlight spans rendered by the highlighting system. */
const CSS_HIGHLIGHT = "yt-highlighter-highlight";

/** CSS class for subtitle timestamp spans (excluded from search). */
const CSS_SUBTITLE_TIMESTAMP = "yt-highlighter-subtitle-timestamp";

const CSS = {
	button: "yt-highlighter-search-button",
	buttonActive: "yt-highlighter-search-button--active",
	toolbar: "yt-highlighter-search-toolbar",
	toolbarHidden: "yt-highlighter-search-toolbar--hidden",
	input: "yt-highlighter-search-input",
	count: "yt-highlighter-search-count",
	nav: "yt-highlighter-search-nav",
	highlightsOnly: "yt-highlighter-search-highlights-only",
	highlightsOnlyActive: "yt-highlighter-search-highlights-only--active",
	match: "yt-highlighter-search-match",
	matchActive: "yt-highlighter-search-match--active",
} as const;

// ─── Constants ──────────────────────────────────────────────────────

const SEARCH_DEBOUNCE_MS = 200;

// ─── Public interface ────────────────────────────────────────────────

export interface TranscriptSearchHandle {
	/** Call after a transcript re-render to re-run the current search. */
	refresh(): void;
	/** Tear down listeners and DOM elements. */
	destroy(): void;
}

/**
 * Adds a search button to the main toolbar and a dedicated search
 * toolbar row that slides open below it.
 *
 * The search toolbar contains:
 * - A text input for the query
 * - A match counter ("N of M")
 * - Prev / next navigation buttons
 * - A "highlights only" toggle that limits search to highlighted text
 *
 * The caller provides callbacks to push search-hit timestamps to the
 * progress bar.
 */
export function createTranscriptSearch(
	/** The main toolbar element (where the magnifier button goes). */
	mainToolbarEl: HTMLElement,
	/** The parent of the main toolbar — the search toolbar row is
	 *  inserted directly after the main toolbar inside this element. */
	transcriptBodyEl: HTMLElement,
	transcriptView: TranscriptView,
	entries: TranscriptEntry[],
	onSearchHitsChange: (timestamps: number[]) => void,
): TranscriptSearchHandle {

	// ── State ────────────────────────────────────────────────────────

	let currentQuery = "";
	/** Flat list of match `<span>` elements in DOM order. */
	let matchSpans: HTMLSpanElement[] = [];
	/** Index of the currently focused match (-1 = none). */
	let activeMatchIndex = -1;
	let debounceTimer: number | null = null;
	let highlightsOnly = false;

	// ── DOM — search button in main toolbar ─────────────────────────

	const searchButton = createEl("button", {
		cls: CSS.button,
		// U+1F50D left-pointing magnifying glass
		text: "\uD83D\uDD0D",
		attr: {"aria-label": "Search transcript"},
	});

	// Insert before the settings gear (which has margin-left: auto).
	const settingsButton = mainToolbarEl.querySelector(
		".yt-highlighter-settings-button",
	);
	if (settingsButton) {
		mainToolbarEl.insertBefore(searchButton, settingsButton);
	} else {
		mainToolbarEl.appendChild(searchButton);
	}

	// ── DOM — dedicated search toolbar row ──────────────────────────

	const searchToolbarEl = createEl("div", {
		cls: `${CSS.toolbar} ${CSS.toolbarHidden}`,
	});

	const inputEl = searchToolbarEl.createEl("input", {
		cls: CSS.input,
		type: "text",
		attr: {placeholder: "Search transcript\u2026"},
	});

	const highlightsOnlyButton = searchToolbarEl.createEl("button", {
		cls: CSS.highlightsOnly,
		// U+F0DA marker + highlight icon — simple text label
		text: "Highlights",
		attr: {"aria-label": "Search highlights only"},
	});

	const countEl = searchToolbarEl.createSpan({cls: CSS.count});

	const prevButton = searchToolbarEl.createEl("button", {
		cls: CSS.nav,
		text: "\u2191", // ↑
		attr: {"aria-label": "Previous match"},
	});

	const nextButton = searchToolbarEl.createEl("button", {
		cls: CSS.nav,
		text: "\u2193", // ↓
		attr: {"aria-label": "Next match"},
	});

	// Insert the search toolbar row right after the main toolbar.
	if (mainToolbarEl.nextSibling) {
		transcriptBodyEl.insertBefore(searchToolbarEl, mainToolbarEl.nextSibling);
	} else {
		transcriptBodyEl.appendChild(searchToolbarEl);
	}

	// ── Toggle open / close ─────────────────────────────────────────

	let isOpen = false;

	function openSearch(): void {
		isOpen = true;
		searchToolbarEl.removeClass(CSS.toolbarHidden);
		searchButton.addClass(CSS.buttonActive);
		inputEl.focus();
	}

	function closeSearch(): void {
		isOpen = false;
		searchToolbarEl.addClass(CSS.toolbarHidden);
		searchButton.removeClass(CSS.buttonActive);
		inputEl.value = "";
		currentQuery = "";
		clearMatches();
		updateCount();
		onSearchHitsChange([]);
	}

	searchButton.addEventListener("click", () => {
		if (isOpen) {
			closeSearch();
		} else {
			openSearch();
		}
	});

	// ── Highlights-only toggle ──────────────────────────────────────

	highlightsOnlyButton.addEventListener("click", () => {
		highlightsOnly = !highlightsOnly;
		if (highlightsOnly) {
			highlightsOnlyButton.addClass(CSS.highlightsOnlyActive);
		} else {
			highlightsOnlyButton.removeClass(CSS.highlightsOnlyActive);
		}
		// Re-run the current search with the new filter.
		if (currentQuery) {
			runSearch(currentQuery);
		}
	});

	// ── Search logic ────────────────────────────────────────────────

	/**
	 * Removes all `<span.match>` wrappers from the transcript,
	 * restoring the original text nodes.
	 */
	function clearMatches(): void {
		const container = transcriptView.containerEl;
		const marks = container.querySelectorAll(`.${CSS.match}`);
		for (const mark of Array.from(marks)) {
			const parent = mark.parentNode;
			if (!parent) continue;
			const textNode = document.createTextNode(mark.textContent ?? "");
			parent.replaceChild(textNode, mark);
			// Merge adjacent text nodes so subsequent searches work
			// against clean text.
			parent.normalize();
		}
		matchSpans = [];
		activeMatchIndex = -1;
	}

	/**
	 * Checks whether a text node lives inside a highlight `<span>`.
	 */
	function isInsideHighlight(node: Node): boolean {
		let current: Node | null = node.parentNode;
		while (current && current !== transcriptView.containerEl) {
			if (
				current instanceof HTMLElement &&
				current.classList.contains(CSS_HIGHLIGHT)
			) {
				return true;
			}
			current = current.parentNode;
		}
		return false;
	}

	/**
	 * Resolves the transcript entry index for a DOM node inside the
	 * transcript container.  Walks up to find the segment/subtitle
	 * span, then looks it up in the entrySpanMap.
	 */
	function resolveEntryIndex(node: Node): number {
		// Walk up to find the nearest segment span that's in the
		// entrySpanMap.
		let current: Node | null = node;
		while (current && current !== transcriptView.containerEl) {
			if (current instanceof HTMLElement) {
				for (let i = 0; i < transcriptView.entrySpanMap.length; i++) {
					const spans = transcriptView.entrySpanMap[i];
					if (!spans) continue;
					for (const span of spans) {
						if (span === current || span.contains(node)) {
							return i;
						}
					}
				}
			}
			current = current.parentNode;
		}
		return -1;
	}

	/**
	 * Highlights all occurrences of `query` (case-insensitive) inside
	 * the transcript, optionally limiting to highlighted text only.
	 */
	function runSearch(query: string): void {
		clearMatches();
		currentQuery = query;

		if (!query) {
			updateCount();
			onSearchHitsChange([]);
			return;
		}

		const lowerQuery = query.toLowerCase();
		const container = transcriptView.containerEl;

		// Walk text nodes, skipping timestamps.
		const walker = document.createTreeWalker(
			container,
			NodeFilter.SHOW_TEXT,
			{
				acceptNode(node: Node): number {
					const parent = node.parentElement;
					if (parent?.classList.contains(CSS_SUBTITLE_TIMESTAMP)) {
						return NodeFilter.FILTER_REJECT;
					}
					// If "highlights only" is on, skip text outside highlights.
					if (highlightsOnly && !isInsideHighlight(node)) {
						return NodeFilter.FILTER_REJECT;
					}
					return NodeFilter.FILTER_ACCEPT;
				},
			},
		);

		const textNodes: Text[] = [];
		let node: Node | null;
		while ((node = walker.nextNode())) {
			textNodes.push(node as Text);
		}

		for (const textNode of textNodes) {
			wrapMatchesInTextNode(textNode, lowerQuery);
		}

		updateCount();

		// Compute timestamps of all matches for the progress bar.
		emitHitTimestamps();

		// Auto-focus the first match.
		if (matchSpans.length > 0) {
			setActiveMatch(0);
		}
	}

	/**
	 * Wraps occurrences of `lowerQuery` within a single text node.
	 */
	function wrapMatchesInTextNode(textNode: Text, lowerQuery: string): void {
		const fullText = textNode.textContent ?? "";
		const lowerFull = fullText.toLowerCase();
		const queryLen = lowerQuery.length;

		const positions: number[] = [];
		let searchFrom = 0;
		// eslint-disable-next-line no-constant-condition
		while (true) {
			const idx = lowerFull.indexOf(lowerQuery, searchFrom);
			if (idx === -1) break;
			positions.push(idx);
			searchFrom = idx + queryLen;
		}

		if (positions.length === 0) return;

		const parent = textNode.parentNode;
		if (!parent) return;

		const fragment = document.createDocumentFragment();
		let cursor = 0;

		for (const pos of positions) {
			if (pos > cursor) {
				fragment.appendChild(
					document.createTextNode(fullText.slice(cursor, pos)),
				);
			}
			const span = document.createElement("span");
			span.className = CSS.match;
			span.textContent = fullText.slice(pos, pos + queryLen);
			fragment.appendChild(span);
			matchSpans.push(span);

			cursor = pos + queryLen;
		}

		if (cursor < fullText.length) {
			fragment.appendChild(
				document.createTextNode(fullText.slice(cursor)),
			);
		}

		parent.replaceChild(fragment, textNode);
	}

	// ── Progress-bar integration ────────────────────────────────────

	/**
	 * For each match span, resolves the transcript entry it belongs to
	 * and emits the deduplicated list of entry timestamps.
	 */
	function emitHitTimestamps(): void {
		const seen = new Set<number>();
		const timestamps: number[] = [];

		for (const span of matchSpans) {
			const entryIdx = resolveEntryIndex(span);
			if (entryIdx < 0) continue;
			const entry = entries[entryIdx];
			if (!entry) continue;
			const time = entry.offset;
			if (!seen.has(time)) {
				seen.add(time);
				timestamps.push(time);
			}
		}

		onSearchHitsChange(timestamps);
	}

	// ── Match navigation ────────────────────────────────────────────

	function setActiveMatch(index: number): void {
		if (activeMatchIndex >= 0 && activeMatchIndex < matchSpans.length) {
			matchSpans[activeMatchIndex]?.removeClass(CSS.matchActive);
		}

		activeMatchIndex = index;

		if (activeMatchIndex >= 0 && activeMatchIndex < matchSpans.length) {
			const span = matchSpans[activeMatchIndex];
			if (span) {
				span.addClass(CSS.matchActive);
				span.scrollIntoView({block: "center", behavior: "smooth"});
			}
		}

		updateCount();
	}

	function goToNextMatch(): void {
		if (matchSpans.length === 0) return;
		setActiveMatch((activeMatchIndex + 1) % matchSpans.length);
	}

	function goToPrevMatch(): void {
		if (matchSpans.length === 0) return;
		setActiveMatch(
			(activeMatchIndex - 1 + matchSpans.length) % matchSpans.length,
		);
	}

	// ── Count label ─────────────────────────────────────────────────

	function updateCount(): void {
		if (!currentQuery || matchSpans.length === 0) {
			countEl.textContent = currentQuery ? "No results" : "";
			prevButton.disabled = true;
			nextButton.disabled = true;
		} else {
			const displayIndex = activeMatchIndex + 1;
			countEl.textContent = `${displayIndex} of ${matchSpans.length}`;
			prevButton.disabled = false;
			nextButton.disabled = false;
		}
	}

	// ── Event listeners ─────────────────────────────────────────────

	inputEl.addEventListener("input", () => {
		if (debounceTimer !== null) {
			window.clearTimeout(debounceTimer);
		}
		debounceTimer = window.setTimeout(() => {
			debounceTimer = null;
			runSearch(inputEl.value.trim());
		}, SEARCH_DEBOUNCE_MS);
	});

	inputEl.addEventListener("keydown", (e: KeyboardEvent) => {
		if (e.key === "Escape") {
			e.preventDefault();
			e.stopPropagation();
			closeSearch();
		} else if (e.key === "Enter") {
			e.preventDefault();
			if (e.shiftKey) {
				goToPrevMatch();
			} else {
				goToNextMatch();
			}
		}
	});

	prevButton.addEventListener("click", goToPrevMatch);
	nextButton.addEventListener("click", goToNextMatch);

	// ── Public API ──────────────────────────────────────────────────

	function refresh(): void {
		if (isOpen && currentQuery) {
			matchSpans = [];
			activeMatchIndex = -1;
			runSearch(currentQuery);
		}
	}

	function destroy(): void {
		if (debounceTimer !== null) {
			window.clearTimeout(debounceTimer);
		}
		clearMatches();
		onSearchHitsChange([]);
		searchButton.remove();
		searchToolbarEl.remove();
	}

	return {refresh, destroy};
}
