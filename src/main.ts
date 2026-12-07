import { MarkdownView, normalizePath, Notice, Plugin, TFile, type WorkspaceLeaf } from 'obsidian';
import { callClaude } from './claude';
import { issueMarksExtension } from './cm-marks';
import { CheckController } from './controller';
import { parseDictionary } from './core/dictionary';
import { pruneIgnored, renameIgnored } from './core/ignored';
import { GramspellSettingTab, mergeSettings, type GramspellSettings } from './settings';
import { GramspellView, VIEW_TYPE_GRAMSPELL } from './view';

export default class GramspellPlugin extends Plugin {
	settings: GramspellSettings = mergeSettings(null);
	/** Runs checks and keeps each note's check state for the session. */
	readonly controller = new CheckController({
		settings: () => this.settings,
		saveSettings: () => this.saveSettings(),
		apiKey: () => {
			const id = this.settings.apiKeySecret;
			return id ? this.app.secretStorage.getSecret(id) : null;
		},
		readNote: async (path) => {
			const editor = this.markdownView(path)?.editor;
			if (editor) return editor.getValue();
			const f = this.file(path);
			return f ? this.app.vault.read(f) : null;
		},
		readDictionary: async () => {
			const f = this.file(normalizePath(this.settings.dictionaryPath));
			return f ? parseDictionary(await this.app.vault.cachedRead(f)) : new Set();
		},
		flushNote: async (path) => this.markdownView(path)?.save(),
		writeStamp: async (path, value) => {
			const f = this.file(path);
			if (!f) return false;
			await this.app.fileManager.processFrontMatter(f, (fm: Record<string, unknown>) => {
				fm.gramcheck = value;
			});
			return true;
		},
		callClaude,
		notify: (message) => new Notice(message),
		changed: (path) => this.refreshViews(path),
	});

	async onload(): Promise<void> {
		await this.loadSettings();
		this.applyColors();
		this.registerEditorExtension(issueMarksExtension);
		this.registerView(VIEW_TYPE_GRAMSPELL, (leaf) => new GramspellView(leaf, this));
		this.addRibbonIcon(
			'spell-check',
			'Check note (check picked in the pane)',
			() => void this.checkActiveNote(),
		);
		this.addCommand({
			id: 'check-current-note',
			name: 'Check note (check picked in the pane)',
			checkCallback: (checking) => {
				const file = this.app.workspace.getActiveViewOfType(MarkdownView)?.file;
				if (!file) return false;
				if (!checking) void this.checkActiveNote();
				return true;
			},
		});
		this.addCommand({
			id: 'open-pane',
			name: 'Open pane',
			callback: () => void this.revealView(),
		});
		// Registered here, not in the pane, so ignore lists follow their notes while the pane is closed.
		this.registerEvent(
			this.app.vault.on('rename', (file, oldPath) => {
				this.controller.rename(oldPath, file.path);
				if (renameIgnored(this.settings.ignored, oldPath, file.path)) void this.saveSettings();
			}),
		);
		this.registerEvent(
			this.app.vault.on('delete', (file) => {
				this.controller.remove(file.path);
				if (pruneIgnored(this.settings.ignored, file.path)) void this.saveSettings();
			}),
		);
		this.addSettingTab(new GramspellSettingTab(this.app, this));
	}

	onunload(): void {
		this.controller.dispose();
		// The colour variables live on the main window's body; popout windows fall back to the CSS defaults.
		// eslint-disable-next-line obsidianmd/prefer-active-doc -- deliberate: main window only
		document.body.setCssProps({
			'--gramspell-spelling': '',
			'--gramspell-grammar': '',
			'--gramspell-judgement': '',
			'--gramspell-fact': '',
			'--gramspell-forbidden': '',
		});
	}

	file(path: string): TFile | null {
		const f = this.app.vault.getAbstractFileByPath(path);
		return f instanceof TFile ? f : null;
	}

	/** An open editor view of the note, if there is one. */
	markdownView(path: string): MarkdownView | null {
		for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
			const v = leaf.view;
			if (v instanceof MarkdownView && v.file?.path === path) return v;
		}
		return null;
	}

	/** Re-render open panes: all of them, or only those showing the note at `path`. */
	refreshViews(path?: string): void {
		for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_GRAMSPELL)) {
			if (!(leaf.view instanceof GramspellView)) continue;
			if (path === undefined || leaf.view.shows(path)) leaf.view.render();
		}
	}

	/** Expose the highlight colours as CSS variables used by styles.css. */
	applyColors(): void {
		const s = this.settings;
		// The colour variables live on the main window's body; popout windows fall back to the CSS defaults.
		// eslint-disable-next-line obsidianmd/prefer-active-doc -- deliberate: main window only
		document.body.setCssProps({
			'--gramspell-spelling': s.colorSpelling,
			'--gramspell-grammar': s.colorGrammar,
			'--gramspell-judgement': s.colorJudgement,
			'--gramspell-fact': s.colorFact,
			'--gramspell-forbidden': s.colorForbidden,
		});
	}

	private async revealView(): Promise<GramspellView | null> {
		const { workspace } = this.app;
		let leaf: WorkspaceLeaf | null = workspace.getLeavesOfType(VIEW_TYPE_GRAMSPELL)[0] ?? null;
		if (!leaf) {
			leaf = workspace.getRightLeaf(false);
			if (!leaf) return null;
			await leaf.setViewState({ type: VIEW_TYPE_GRAMSPELL, active: true });
		}
		await workspace.revealLeaf(leaf);
		return leaf.view instanceof GramspellView ? leaf.view : null;
	}

	private async checkActiveNote(): Promise<void> {
		const file = this.app.workspace.getActiveViewOfType(MarkdownView)?.file;
		if (!file) {
			new Notice('Open a Markdown note first.');
			return;
		}
		const view = await this.revealView();
		if (view) await view.startCheck(file.path);
	}

	async loadSettings(): Promise<void> {
		this.settings = mergeSettings(await this.loadData());
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
	}
}
