import {
	debounce,
	finishRenderMath,
	ItemView,
	loadMathJax,
	MarkdownView,
	normalizePath,
	Notice,
	renderMath,
	setIcon,
	type Editor,
	type WorkspaceLeaf,
} from 'obsidian';
import {
	editorScroller,
	markIdAt,
	scrollOffsetToTop,
	setHoverMark,
	setIssueMarks,
	topVisibleOffset,
	type MarkSpec,
} from './cm-marks';
import { itemStatus, tickedIssues, type NoteCheck } from './controller';
import { NoteAnchors } from './core/anchor';
import { addToDictionary, flaggedWord } from './core/dictionary';
import { wordDiff } from './core/diff';
import { markRange, planFixes, type ResolvedEdit } from './core/edits';
import { hasMath, mathParts } from './core/math';
import { BAND_LABEL, scoreBand, sortByPosition, type ItemStatus } from './core/review-state';
import { cardAtNotePosition, type CardPos } from './core/sync';
import type { Issue, IssueKind, Scores } from './core/types';
import type GramspellPlugin from './main';
import { CHECK_MODE_LABEL, type CheckMode } from './settings';

export const VIEW_TYPE_GRAMSPELL = 'gramspell-check-view';

const KIND_TITLE: Record<IssueKind, string> = {
	spelling: 'Spelling',
	grammar: 'Grammar',
	judgement: 'Judgement',
	fact: 'Facts',
	forbidden: 'Forbidden',
};

/** Singular label for a card's kind tag in the combined list. */
const KIND_LABEL: Record<IssueKind, string> = {
	spelling: 'Spelling',
	grammar: 'Grammar',
	judgement: 'Judgement call',
	fact: 'Fact',
	forbidden: 'Forbidden',
};

const KIND_ORDER: IssueKind[] = ['spelling', 'grammar', 'judgement', 'fact', 'forbidden'];

export class GramspellView extends ItemView {
	private path: string | null = null;
	/** Quote positions for the note text last drawn. */
	private anchors: NoteAnchors | null = null;
	private readonly rerenderSoon = debounce(() => this.render(), 800, true);
	private body: HTMLElement | null = null;
	private renderedPath: string | null = null;
	private applyBtn: HTMLButtonElement | null = null;
	private hovered: string | null = null;
	/** Scroll events on one side are ignored until these times, after we scrolled it ourselves. */
	private ignorePanelUntil = 0;
	private ignoreEditorUntil = 0;
	private panelFrame: number | null = null;
	private editorFrame: number | null = null;
	private flashTimer: number | null = null;
	/** Issue whose mark is under the pointer in the note. */
	private editorHover: string | null = null;
	/** Card currently aligned with the note. */
	private synced: string | null = null;
	private pending: Promise<void>[] = [];
	/** Kinds hidden with the filter chips (cards and inline marks). */
	private readonly hidden = new Set<IssueKind>();

	constructor(
		leaf: WorkspaceLeaf,
		private readonly plugin: GramspellPlugin,
	) {
		super(leaf);
	}

	getViewType(): string {
		return VIEW_TYPE_GRAMSPELL;
	}

	getDisplayText(): string {
		return 'Grammar & spelling';
	}

	getIcon(): string {
		return 'spell-check';
	}

	async onOpen(): Promise<void> {
		this.registerEvent(this.app.workspace.on('active-leaf-change', () => this.followActive()));
		this.registerEvent(
			this.app.workspace.on('editor-change', (_editor, info) => {
				if (info.file?.path === this.path) this.rerenderSoon();
			}),
		);
		this.registerEvent(
			this.app.vault.on('rename', (file, oldPath) => {
				if (this.path === oldPath) this.path = file.path;
				this.render();
			}),
		);
		this.registerDomEvent(this.contentEl, 'mouseleave', () => this.hover(null));
		// Two-way scroll alignment between the panel and the note.
		this.registerDomEvent(this.contentEl, 'scroll', () => {
			if (!this.plugin.settings.syncScroll || Date.now() < this.ignorePanelUntil) return;
			if (this.panelFrame !== null) return;
			this.panelFrame = window.requestAnimationFrame(() => {
				this.panelFrame = null;
				this.alignNoteToPanel();
			});
		});
		// Scroll events don't bubble, so listen in the capture phase and keep only the note's editor.
		this.registerDomEvent(
			activeDocument,
			'scroll',
			(evt) => {
				if (!this.plugin.settings.syncScroll || Date.now() < this.ignoreEditorUntil) return;
				const editor = this.editor();
				if (!editor || evt.target !== editorScroller(editor)) return;
				if (this.editorFrame !== null) return;
				this.editorFrame = window.requestAnimationFrame(() => {
					this.editorFrame = null;
					this.alignPanelToNote();
				});
			},
			{ capture: true },
		);
		// Clicking an inline mark in the editor scrolls the panel to its card.
		this.registerDomEvent(activeDocument, 'click', (evt) => {
			const id = markIdAt(evt.target);
			const mv = this.markdownView();
			if (id && mv && evt.target instanceof Node && mv.containerEl.contains(evt.target))
				this.focusCard(id);
		});
		// Pointer over a mark in the note highlights its card (and outlines the mark).
		this.registerDomEvent(activeDocument, 'mouseover', (evt) => {
			const mv = this.markdownView();
			if (!mv || !(evt.target instanceof Node) || !mv.containerEl.contains(evt.target)) return;
			const id = markIdAt(evt.target);
			if (id) {
				this.editorHover = id;
				this.hover(id);
			} else if (this.editorHover) {
				if (this.hovered === this.editorHover) this.hover(null);
				this.editorHover = null;
			}
		});
		this.followActive();
	}

	async onClose(): Promise<void> {
		this.rerenderSoon.cancel();
		if (this.panelFrame !== null) window.cancelAnimationFrame(this.panelFrame);
		if (this.flashTimer !== null) window.clearTimeout(this.flashTimer);
		if (this.editorFrame !== null) window.cancelAnimationFrame(this.editorFrame);
		this.hover(null);
		this.anchors = null;
	}

	/** Track the active Markdown note; ignore focus moving into side panes. */
	private followActive(): void {
		const view = this.app.workspace.getActiveViewOfType(MarkdownView);
		const path = view?.file?.path ?? null;
		if (path && path !== this.path) {
			this.hover(null);
			this.path = path;
			this.render();
		} else if (!this.path) {
			this.render();
		}
	}

	/** Called by the command: check the given note now. */
	async startCheck(path: string): Promise<void> {
		this.path = path;
		this.render();
		await this.runCheck();
	}

	shows(path: string): boolean {
		return this.path === path;
	}

	// ---- note access -------------------------------------------------------

	private markdownView(): MarkdownView | null {
		return this.path ? this.plugin.markdownView(this.path) : null;
	}

	private editor(): Editor | null {
		return this.markdownView()?.editor ?? null;
	}

	private check(): NoteCheck | null {
		return this.path ? this.plugin.controller.get(this.path) : null;
	}

	/** Quote positions in `text`, reused for as long as the text stays the same. */
	private anchorsFor(text: string): NoteAnchors {
		if (this.anchors?.text !== text) this.anchors = new NoteAnchors(text);
		return this.anchors;
	}

	/** Run the check picked in the dropdown. */
	private async runCheck(): Promise<void> {
		if (this.path) await this.plugin.controller.runCheck(this.path, this.plugin.settings.checkMode);
	}

	// ---- actions -----------------------------------------------------------

	private applyToEditor(editor: Editor, edits: ResolvedEdit[]): void {
		if (edits.length === 0) return;
		editor.transaction({
			changes: edits.map((e) => ({
				from: editor.offsetToPos(e.range.from),
				to: editor.offsetToPos(e.range.to),
				text: e.replace,
			})),
		});
	}

	async applySelected(): Promise<void> {
		const check = this.check();
		if (!check) return;
		const editor = this.editor();
		if (!editor) {
			new Notice('Open the note in an editor to apply fixes.');
			return;
		}
		const anchors = this.anchorsFor(editor.getValue());
		const ticked = this.ordered(tickedIssues(check, this.hidden), anchors);
		if (ticked.length === 0) {
			new Notice('Nothing is ticked.');
			return;
		}
		const plan = planFixes(
			anchors,
			ticked.map((i) => this.effective(check, i)),
		);
		this.applyToEditor(editor, plan.edits);
		const n = plan.applied.length;
		new Notice(
			`Applied ${n} fix${n === 1 ? '' : 'es'}` +
				(plan.rejected.length ? `, ${plan.rejected.length} not applied` : '') +
				'.',
		);
		await this.plugin.controller.settle(check, plan);
	}

	private async addWord(issue: Issue): Promise<void> {
		const check = this.check();
		if (!check) return;
		const word = flaggedWord(issue);
		if (!word) return;
		const path = normalizePath(this.plugin.settings.dictionaryPath);
		try {
			const existing = this.plugin.file(path);
			if (existing) {
				await this.app.vault.process(existing, (t) => addToDictionary(t, word));
			} else {
				const folder = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
				if (folder && !this.app.vault.getAbstractFileByPath(folder))
					await this.app.vault.createFolder(folder);
				await this.app.vault.create(path, addToDictionary('', word));
			}
		} catch (e) {
			new Notice(`Could not update the dictionary: ${e instanceof Error ? e.message : String(e)}`);
			return;
		}
		new Notice(`Added "${word}" to the dictionary.`);
		await this.plugin.controller.dismissWord(check, word);
	}

	private jumpTo(issue: Issue): void {
		const mv = this.markdownView();
		if (!mv) {
			new Notice('Open the note in an editor to jump to the text.');
			return;
		}
		const loc = this.anchorsFor(mv.editor.getValue()).locate(issue.quote);
		if (loc.status !== 'unique') {
			new Notice(
				loc.status === 'none'
					? 'That text is no longer in the note.'
					: 'That text appears more than once.',
			);
			return;
		}
		this.app.workspace.setActiveLeaf(mv.leaf, { focus: true });
		const from = mv.editor.offsetToPos(loc.range.from);
		const to = mv.editor.offsetToPos(loc.range.to);
		mv.editor.setCursor(from);
		mv.editor.scrollIntoView({ from, to }, true);
		this.flash(issue.id);
	}

	/**
	 * Highlight one issue on both sides (outline on its mark in the note, accent on
	 * its card), or clear with null. Hover is transient: whatever set it clears it.
	 */
	private hover(id: string | null): void {
		if (id === this.hovered) return;
		this.hovered = id;
		const editor = this.editor();
		if (editor) setHoverMark(editor, id);
		for (const c of this.allCards()) c.toggleClass('is-hover', c.getAttribute('data-id') === id);
	}

	/** The issue with the author's own fix in place of Claude's, when one was typed. */
	private effective(check: NoteCheck, issue: Issue): Issue {
		const custom = check.items.get(issue.id)?.custom;
		return custom === null || custom === undefined ? issue : { ...issue, replacement: custom };
	}

	private allCards(): HTMLElement[] {
		return this.body ? Array.from(this.body.querySelectorAll<HTMLElement>('.gramspell-card')) : [];
	}

	private cardEl(id: string): HTMLElement | null {
		return (
			this.body?.querySelector<HTMLElement>(`.gramspell-card[data-id="${CSS.escape(id)}"]`) ?? null
		);
	}

	/** Briefly highlight an issue on both sides, then clear it (unless the pointer took over). */
	private flash(id: string): void {
		if (this.flashTimer !== null) window.clearTimeout(this.flashTimer);
		this.hover(id);
		const card = this.cardEl(id);
		if (card) {
			card.removeClass('is-flash');
			void card.offsetWidth; // restart the CSS animation
			card.addClass('is-flash');
		}
		this.flashTimer = window.setTimeout(() => {
			this.flashTimer = null;
			this.cardEl(id)?.removeClass('is-flash');
			if (this.hovered === id && !this.cardEl(id)?.matches(':hover')) this.hover(null);
		}, 1400);
	}

	private wireCard(card: HTMLElement, issue: Issue): void {
		card.addEventListener('mouseenter', () => this.hover(issue.id));
		card.addEventListener('mouseleave', () => {
			if (this.hovered === issue.id) this.hover(null);
		});
		// Clicking anywhere on the card (except its controls) jumps to the text in the note.
		card.addEventListener('click', (evt) => {
			const t = evt.target;
			if (t instanceof Element && t.closest('input, button, a, label, textarea, select')) return;
			this.jumpTo(issue);
		});
	}

	/** A mark in the note was clicked: bring its card into view and flash both. */
	private focusCard(id: string): void {
		const card = this.cardEl(id);
		if (!card) return;
		this.ignorePanelUntil = Date.now() + 600;
		card.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
		this.flash(id);
	}

	/** Issues sorted by position in the note; unplaceable ones last. */
	private ordered(issues: Issue[], anchors: NoteAnchors | null): Issue[] {
		return sortByPosition(issues, (i) => {
			const loc = anchors?.locate(i.quote);
			return loc?.status === 'unique' ? loc.range.from : null;
		});
	}

	/** Push inline marks for the open, visible issues into the note's editor. */
	private updateMarks(check: NoteCheck | null, anchors: NoteAnchors | null): void {
		const editor = this.editor();
		if (!editor) return;
		if (!check || !anchors) {
			setIssueMarks(editor, []);
			return;
		}
		const marks: MarkSpec[] = [];
		for (const issue of check.issues) {
			if (itemStatus(check, issue.id) !== 'open' || this.hidden.has(issue.kind)) continue;
			const r = markRange(anchors, this.effective(check, issue));
			if (r) marks.push({ id: issue.id, kind: issue.kind, from: r.from, to: r.to });
		}
		setIssueMarks(editor, marks);
		if (this.hovered && !marks.some((m) => m.id === this.hovered)) this.hover(null);
	}

	// ---- scroll alignment ----------------------------------------------------

	private cards(): HTMLElement[] {
		return this.body
			? Array.from(this.body.querySelectorAll<HTMLElement>('.gramspell-card[data-from]'))
			: [];
	}

	private markSynced(id: string | null): void {
		this.synced = id;
		for (const c of this.cards()) c.toggleClass('is-synced', c.getAttribute('data-id') === id);
	}

	/** Panel scrolled: bring the note to the card at the top of the panel. */
	private alignNoteToPanel(): void {
		const editor = this.editor();
		if (!editor) return;
		const top = this.contentEl.getBoundingClientRect().top;
		const card = this.cards().find((c) => c.getBoundingClientRect().bottom > top + 12);
		if (!card) return;
		const id = card.getAttribute('data-id');
		if (id === this.synced) return;
		this.markSynced(id);
		this.ignoreEditorUntil = Date.now() + 250;
		scrollOffsetToTop(editor, Number(card.getAttribute('data-from')));
	}

	/** Note scrolled: bring the panel to the first issue at the top of the note. */
	private alignPanelToNote(): void {
		const editor = this.editor();
		if (!editor) return;
		const top = topVisibleOffset(editor);
		if (top === null) return;
		const cards = this.cards();
		const positions: CardPos[] = cards.map((c) => ({
			id: c.getAttribute('data-id') ?? '',
			from: Number(c.getAttribute('data-from')),
			to: Number(c.getAttribute('data-to')),
		}));
		const id = cardAtNotePosition(positions, top);
		const card = cards.find((c) => c.getAttribute('data-id') === id);
		if (!card || id === this.synced) return;
		this.markSynced(id);
		this.ignorePanelUntil = Date.now() + 250;
		const delta = card.getBoundingClientRect().top - this.contentEl.getBoundingClientRect().top;
		this.contentEl.scrollTop += delta - 8;
	}

	// ---- rendering ---------------------------------------------------------

	/**
	 * Show model-written text with its formulas typeset. Everything else stays plain text: rendering
	 * it as Markdown would load any remote image a web page talked the model into adding.
	 */
	private async renderMathText(el: HTMLElement, src: string): Promise<void> {
		await loadMathJax();
		for (const part of mathParts(src)) {
			if (part.type === 'text') el.appendText(part.text);
			else el.appendChild(renderMath(part.text, part.type === 'block'));
		}
		await finishRenderMath();
	}

	render(): void {
		const scroller = this.contentEl;
		const samePath = this.renderedPath === this.path;
		const prevTop = samePath ? scroller.scrollTop : 0;
		const prevHeight = samePath ? (this.body?.offsetHeight ?? 0) : 0;
		this.renderedPath = this.path;
		this.pending = [];
		this.applyBtn = null;
		// A re-render must not steal the cursor from an own-fix box being typed in.
		const active = activeDocument.activeElement;
		const typing =
			active instanceof HTMLTextAreaElement && active.hasClass('gramspell-own-input')
				? {
						id: active.getAttribute('data-id'),
						start: active.selectionStart,
						end: active.selectionEnd,
					}
				: null;
		scroller.empty();
		scroller.addClass('gramspell-scroller');
		const root = scroller.createDiv({ cls: 'gramspell' });
		this.body = root;
		// Hold the old height until the formulas have rendered, so the scroll position survives.
		if (prevHeight > 0) root.setCssProps({ '--gramspell-hold-height': `${prevHeight}px` });
		const text = this.editor()?.getValue() ?? null;
		const anchors = text === null ? null : this.anchorsFor(text);
		this.build(root, anchors);
		if (typing?.id) {
			const box = root.querySelector<HTMLTextAreaElement>(
				`.gramspell-own-input[data-id="${CSS.escape(typing.id)}"]`,
			);
			if (box) {
				box.focus({ preventScroll: true });
				box.setSelectionRange(typing.start, typing.end);
			}
		}
		this.updateMarks(this.check(), anchors);
		// Restoring the panel's own scroll position must not move the note.
		this.ignorePanelUntil = Date.now() + 300;
		scroller.scrollTop = prevTop;
		const pending = this.pending;
		void Promise.allSettled(pending).then(() => {
			if (this.body !== root) return;
			// Restoring the panel's own scroll position must not move the note.
			this.ignorePanelUntil = Date.now() + 300;
			scroller.scrollTop = prevTop;
			root.setCssProps({ '--gramspell-hold-height': '0px' });
		});
	}

	private build(root: HTMLElement, anchors: NoteAnchors | null): void {
		if (!this.path) {
			root.createDiv({
				cls: 'gramspell-empty',
				text: 'Open a note, pick a check and press Check.',
			});
			return;
		}
		const check = this.check();
		const name = this.path.split('/').pop() ?? this.path;

		const header = root.createDiv({ cls: 'gramspell-header' });
		header.createDiv({ cls: 'gramspell-title', text: name.replace(/\.md$/, '') });
		const run = header.createDiv({ cls: 'gramspell-run' });
		const s = this.plugin.settings;
		const busy = (check?.busy ?? false) || (check?.scoring ?? false);
		const picker = run.createEl('select', {
			cls: 'dropdown gramspell-mode',
			attr: { 'aria-label': 'Check to run' },
		});
		for (const [id, label] of Object.entries(CHECK_MODE_LABEL))
			picker.createEl('option', { value: id, text: label });
		picker.value = s.checkMode;
		picker.disabled = busy;
		picker.addEventListener('change', () => {
			s.checkMode = picker.value as CheckMode;
			void this.plugin.saveSettings();
			this.render();
		});
		const ran = this.plugin.controller.modesFor(s.checkMode);
		const runBtn = run.createEl('button', {
			cls: 'mod-cta',
			text: check?.busy
				? check.total
					? `Checking ${check.done}/${check.total}…`
					: 'Checking…'
				: ran.length && ran.every((m) => check?.covered.has(m))
					? 'Check again'
					: 'Check',
		});
		runBtn.disabled = busy;
		runBtn.addEventListener('click', () => void this.runCheck());
		if (check && busy) {
			const cancel = run.createEl('button', {
				text: 'Cancel',
				attr: { title: 'Stop waiting for Claude. Requests already sent may still be billed.' },
			});
			cancel.addEventListener('click', () => this.plugin.controller.cancel(check.path));
		}

		// No check run yet (a check may exist only to hold on-demand scores or a start-up error).
		if (!check || (!check.finished && !check.busy)) {
			root.createDiv({ cls: 'gramspell-empty', text: 'Not checked yet in this session.' });
			for (const err of check?.errors ?? []) root.createDiv({ cls: 'gramspell-error', text: err });
			if (this.plugin.settings.checkScores || check?.scores) this.renderScores(root, check);
			return;
		}
		if (check.busy) {
			const prog = root.createDiv({ cls: 'gramspell-status' });
			prog.setText(
				check.total > 1
					? `Claude is checking the note (${check.done} of ${check.total} requests done)…`
					: 'Claude is checking the note…',
			);
		}
		for (const err of check.errors) root.createDiv({ cls: 'gramspell-error', text: err });

		const status = (id: string): ItemStatus => itemStatus(check, id);
		const open = check.issues.filter((i) => status(i.id) === 'open');

		// Filter chips with open counts per kind.
		const chips = root.createDiv({ cls: 'gramspell-chips' });
		for (const kind of KIND_ORDER) {
			const n = open.filter((i) => i.kind === kind).length;
			const chip = chips.createEl('button', {
				cls: `gramspell-chip gramspell-chip-${kind}${this.hidden.has(kind) ? ' is-off' : ''}`,
				text: `${KIND_TITLE[kind]} ${n}`,
				attr: { 'aria-pressed': String(!this.hidden.has(kind)), title: 'Show or hide' },
			});
			chip.addEventListener('click', () => {
				if (this.hidden.has(kind)) this.hidden.delete(kind);
				else this.hidden.add(kind);
				this.render();
			});
		}

		const anchorNote = (issue: Issue): string | null => {
			const loc = anchors?.locate(issue.quote);
			if (loc?.status === 'none') return 'changed — check again';
			if (loc?.status === 'multiple') return 'appears more than once';
			return null;
		};

		const section = (title: string, list: Issue[], showKind: boolean): void => {
			if (!list.length) return;
			const sec = root.createDiv({ cls: 'gramspell-section' });
			const h = sec.createDiv({ cls: 'gramspell-section-head' });
			h.createEl('h4', { text: `${title} (${list.length})` });
			const all = list.every((i) => check.items.get(i.id)?.checked);
			const toggleAll = h.createEl('a', {
				cls: 'gramspell-link',
				text: all ? 'Untick all' : 'Tick all',
			});
			toggleAll.addEventListener('click', () => {
				for (const i of list) {
					const st = check.items.get(i.id);
					if (st) st.checked = !all;
				}
				this.render();
			});
			for (const issue of list)
				this.renderCard(sec, issue, check, anchorNote(issue), anchors, showKind);
		};
		const visible = open.filter((i) => !this.hidden.has(i.kind));
		if (this.plugin.settings.groupByKind) {
			for (const kind of KIND_ORDER)
				section(
					KIND_TITLE[kind],
					this.ordered(
						visible.filter((i) => i.kind === kind),
						anchors,
					),
					false,
				);
		} else {
			section('Issues', this.ordered(visible, anchors), true);
		}

		if (check.finished && open.length === 0 && check.errors.length === 0) {
			root.createDiv({ cls: 'gramspell-empty', text: 'No open issues.' });
		}

		const handled = check.issues.filter((i) => status(i.id) !== 'open');
		if (handled.length) {
			const det = root.createEl('details', { cls: 'gramspell-handled' });
			det.createEl('summary', { text: `Handled (${handled.length})` });
			for (const h of handled) {
				const row = det.createDiv({ cls: 'gramspell-handled-row' });
				row.createSpan({ cls: 'gramspell-tag', text: status(h.id) });
				row.createSpan({ text: ` ${h.quote} → ${this.effective(check, h).replacement}` });
			}
		}

		const footer = root.createDiv({ cls: 'gramspell-footer' });
		const apply = footer.createEl('button', { cls: 'mod-cta' });
		this.applyBtn = apply;
		this.updateApplyButton();
		apply.addEventListener('click', () => void this.applySelected());

		const stampRow = footer.createDiv({ cls: 'gramspell-stamp' });
		if (check.stamped) {
			stampRow.setText(`Stamped gramcheck: ${check.stamped}`);
		} else if (check.finished && !check.busy) {
			const b = stampRow.createEl('button', { text: 'Stamp gramcheck' });
			b.addEventListener('click', () => void this.plugin.controller.stamp(check));
		}
		if (check.usage.length) {
			const u = footer.createEl('details', { cls: 'gramspell-usage' });
			u.createEl('summary', { text: `Token use (${check.usage.length} requests)` });
			for (const line of check.usage) u.createDiv({ text: line });
		}

		if (this.plugin.settings.checkScores || check.scores) this.renderScores(root, check);
	}

	private renderScores(root: HTMLElement, check: NoteCheck | null): void {
		const collapsed = this.plugin.settings.scoresCollapsed;
		const strip = root.createDiv({ cls: `gramspell-scores${collapsed ? ' is-collapsed' : ''}` });
		const head = strip.createDiv({ cls: 'gramspell-scores-head' });
		const toggle = head.createDiv({
			cls: 'gramspell-scores-toggle',
			attr: {
				role: 'button',
				tabindex: '0',
				'aria-expanded': String(!collapsed),
				'aria-label': collapsed ? 'Expand scores' : 'Collapse scores',
			},
		});
		setIcon(
			toggle.createSpan({ cls: 'gramspell-chevron' }),
			collapsed ? 'chevron-right' : 'chevron-down',
		);
		toggle.createEl('h4', { text: 'Scores' });
		if (collapsed && check?.scores) {
			const sc = check.scores;
			toggle.createSpan({
				cls: 'gramspell-scores-compact',
				text: `${sc.flow.score} · ${sc.clarity.score} · ${sc.reasoning.score}`,
				attr: { title: 'Flow · Clarity · Reasoning' },
			});
		}
		const flip = async (): Promise<void> => {
			this.plugin.settings.scoresCollapsed = !collapsed;
			await this.plugin.saveSettings();
			this.render();
		};
		toggle.addEventListener('click', () => void flip());
		toggle.addEventListener('keydown', (e) => {
			if (e.key === 'Enter' || e.key === ' ') {
				e.preventDefault();
				void flip();
			}
		});
		const btn = head.createEl('button', {
			text: check?.scoring ? 'Scoring…' : check?.scores ? 'Rescore' : 'Score',
		});
		btn.disabled = (check?.scoring ?? false) || (check?.busy ?? false);
		btn.addEventListener('click', () => {
			if (this.path) void this.plugin.controller.rescore(this.path);
		});
		if (collapsed) return;
		if (!check) {
			strip.createDiv({
				cls: 'gramspell-status',
				text: 'Not scored yet. Press Score to score the note.',
			});
			return;
		}
		if (check.scoresError) strip.createDiv({ cls: 'gramspell-error', text: check.scoresError });
		if (!check.scores) {
			if (!check.scoring && !check.scoresError)
				strip.createDiv({
					cls: 'gramspell-status',
					text: 'Not scored yet. Press Score to score the note.',
				});
			else if (check.scoring)
				strip.createDiv({ cls: 'gramspell-status', text: 'Claude is scoring the note…' });
			return;
		}
		const rows: Array<[string, keyof Scores]> = [
			['Flow', 'flow'],
			['Clarity', 'clarity'],
			['Reasoning', 'reasoning'],
		];
		for (const [label, key] of rows) {
			const sc = check.scores[key];
			const band = scoreBand(sc.score);
			const row = strip.createDiv({ cls: `gramspell-score band-${band}` });
			const top = row.createDiv({ cls: 'gramspell-score-top' });
			top.createSpan({ cls: 'gramspell-score-label', text: label });
			top.createSpan({
				cls: 'gramspell-score-value',
				text: `${sc.score}`,
				attr: { title: BAND_LABEL[band] },
			});
			const bar = row.createDiv({ cls: 'gramspell-bar' });
			bar
				.createDiv({ cls: 'gramspell-bar-fill' })
				.setCssProps({ '--gramspell-score': `${sc.score}%` });
			row.createDiv({ cls: 'gramspell-score-reason', text: sc.reason });
		}
	}

	/** Update the Apply button's count without a full re-render (keeps scroll position). */
	private updateApplyButton(): void {
		const check = this.check();
		const btn = this.applyBtn;
		if (!btn || !check) return;
		const ticked = tickedIssues(check, this.hidden).length;
		btn.setText(`Apply selected (${ticked})`);
		btn.disabled = ticked === 0;
	}

	private renderDiff(parent: HTMLElement, issue: Issue, box?: HTMLElement): HTMLElement {
		if (box) box.empty();
		else box = parent.createDiv({ cls: 'gramspell-diff', attr: { title: 'Jump to this text' } });
		box.removeClass('is-blocks');
		// Quotes with math show before and after in full, so equations display.
		if (hasMath(issue.quote)) {
			box.addClass('is-blocks');
			this.pending.push(
				this.renderMathText(box.createDiv({ cls: 'gramspell-before' }), issue.quote),
				this.renderMathText(box.createDiv({ cls: 'gramspell-after' }), issue.replacement),
			);
			return box;
		}
		for (const part of wordDiff(issue.quote, issue.replacement)) {
			const cls =
				part.op === 'eq' ? 'gramspell-eq' : part.op === 'del' ? 'gramspell-del' : 'gramspell-ins';
			box.createSpan({ cls, text: part.text });
		}
		return box;
	}

	private renderCard(
		parent: HTMLElement,
		issue: Issue,
		check: NoteCheck,
		anchor: string | null,
		anchors: NoteAnchors | null,
		showKind: boolean,
	): void {
		const st = check.items.get(issue.id);
		if (!st) return;
		const card = parent.createDiv({
			cls: `gramspell-card gramspell-card-${issue.kind}${issue.id === this.synced ? ' is-synced' : ''}${issue.id === this.hovered ? ' is-hover' : ''}`,
			attr: { 'data-id': issue.id },
		});
		// Where the card's text sits in the note, for keeping the panel and note aligned.
		const range = anchors && markRange(anchors, issue);
		if (range) {
			card.setAttr('data-from', String(range.from));
			card.setAttr('data-to', String(range.to));
		}
		this.wireCard(card, issue);

		const head = card.createDiv({ cls: 'gramspell-card-head' });
		const tick = head.createEl('label', { cls: 'gramspell-tick' });
		const cb = tick.createEl('input', { type: 'checkbox' });
		cb.checked = st.checked;
		cb.disabled = anchor !== null;
		tick.appendText(' Fix');
		cb.addEventListener('change', () => {
			st.checked = cb.checked;
			this.updateApplyButton();
		});
		if (showKind)
			head.createSpan({
				cls: `gramspell-kind gramspell-kind-${issue.kind}`,
				text: KIND_LABEL[issue.kind],
			});
		if ((issue.kind === 'grammar' || issue.kind === 'forbidden') && issue.category)
			head.createSpan({ cls: 'gramspell-tag', text: issue.category });
		if (issue.kind === 'fact')
			head.createSpan({
				cls: `gramspell-tag conf-${issue.confidence.toLowerCase()}`,
				text: `${issue.confidence === 'High' ? 'High' : 'Medium'} confidence`,
			});
		if (anchor) head.createSpan({ cls: 'gramspell-tag is-warn', text: anchor });

		const diffBox = this.renderDiff(card, this.effective(check, issue));
		if (issue.explanation) card.createDiv({ cls: 'gramspell-explain', text: issue.explanation });
		if (issue.kind === 'fact' && issue.sourceUrl) {
			const src = card.createDiv({ cls: 'gramspell-source' });
			src.appendText('Source: ');
			src.createEl('a', {
				text: issue.sourceTitle || issue.sourceUrl,
				href: issue.sourceUrl,
				attr: { target: '_blank', rel: 'noopener' },
			});
		}

		// The author's own fix: overrides Claude's replacement for this card.
		const own = card.createDiv({ cls: 'gramspell-own' });
		const input = own.createEl('textarea', {
			cls: 'gramspell-own-input',
			attr: {
				rows: '2',
				placeholder: 'Your own fix: type the corrected text for the red/green passage…',
				'data-id': issue.id,
				'aria-label': 'Your own fix',
			},
		});
		input.value = st.custom ?? '';
		const ownNote = own.createDiv({ cls: 'gramspell-own-note' });
		const showOwnNote = (): void => {
			ownNote.empty();
			if (st.custom === null) return;
			ownNote.appendText(
				st.custom === issue.quote ? 'Your fix leaves the text unchanged. ' : 'Using your fix. ',
			);
			const reset = ownNote.createEl('a', {
				cls: 'gramspell-link',
				text: "Use Claude's suggestion",
			});
			reset.addEventListener('click', () => {
				st.custom = null;
				input.value = '';
				update();
			});
		};
		const update = (): void => {
			this.renderDiff(card, this.effective(check, issue), diffBox);
			showOwnNote();
			const cb = card.querySelector<HTMLInputElement>('.gramspell-tick input');
			if (cb) cb.checked = st.checked;
			this.updateApplyButton();
		};
		// Start from Claude's suggestion, all selected: type to replace it, or arrow keys to edit it.
		const prefill = (): void => {
			if (input.value !== '') return;
			input.value = issue.replacement;
			input.select();
		};
		input.addEventListener('focus', prefill);
		input.addEventListener('click', prefill);
		input.addEventListener('input', () => {
			const v = input.value;
			st.custom = v === '' || v === issue.replacement ? null : v;
			if (st.custom !== null) st.checked = true;
			update();
		});
		input.addEventListener('blur', () => {
			if (st.custom === null) input.value = '';
		});
		showOwnNote();

		const actions = card.createDiv({ cls: 'gramspell-actions' });
		const ignoreBtn = actions.createEl('button', { text: 'Ignore' });
		ignoreBtn.addEventListener('click', () => void this.plugin.controller.ignore(check, issue));
		if (issue.kind === 'spelling') {
			const word = flaggedWord(issue);
			if (word) {
				const add = actions.createEl('button', { text: 'Add to dictionary' });
				add.setAttr('title', `Add "${word}" to ${this.plugin.settings.dictionaryPath}`);
				add.addEventListener('click', () => void this.addWord(issue));
			}
		}
		if (st.message) card.createDiv({ cls: 'gramspell-error', text: st.message });
	}
}
