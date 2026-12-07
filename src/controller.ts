import type { CallOptions, CallResult } from './claude';
import { chunkNote } from './core/chunk';
import { filterByDictionary, flaggedWord, normWord } from './core/dictionary';
import type { EditPlan } from './core/edits';
import { findForbidden, parseForbidden } from './core/forbidden';
import { toIgnored } from './core/ignored';
import { stripOutlineLines } from './core/outline';
import { isBlankPayload, redactNote } from './core/payload';
import { runPool } from './core/pool';
import {
	buildCheckMessage,
	buildFactMessage,
	buildScoresMessage,
	CHECK_SYSTEM,
	FACT_SYSTEM,
	SCORES_SYSTEM,
	type CheckOptions,
} from './core/prompt';
import { frontmatterRange } from './core/protect';
import {
	assignIds,
	fingerprint,
	formatStamp,
	nothingOpen,
	type ItemStatus,
} from './core/review-state';
import {
	checkSchema,
	parseCheck,
	parseFactAnswer,
	parseScores,
	SCORES_SCHEMA,
	type CheckKey,
} from './core/schema';
import type { Issue, IssueKind, RawIssue, Scores } from './core/types';
import type { CheckMode, GramspellSettings } from './settings';

export type SingleMode = Exclude<CheckMode, 'all'>;

interface ItemState {
	status: ItemStatus;
	checked: boolean;
	message: string | null;
	/** The author's own replacement for the quote, overriding Claude's; null uses Claude's. */
	custom: string | null;
}

/** Check state for one note, kept for the session so the pane survives note switches. */
export interface NoteCheck {
	path: string;
	issues: Issue[];
	items: Map<string, ItemState>;
	scores: Scores | null;
	scoresError: string | null;
	scoring: boolean;
	busy: boolean;
	/** Aborts the check or scoring in progress; null when idle. Also identifies the current run. */
	run: AbortController | null;
	/** True once a check has run to completion or was cancelled part-way. */
	finished: boolean;
	/** Checks that are complete for this note this session (re-running one replaces only its own open cards). */
	covered: Set<SingleMode>;
	done: number;
	total: number;
	errors: string[];
	usage: string[];
	stamped: string | null;
}

/** What the controller needs from Obsidian, injected so the state machine can be tested. */
export interface CheckHost {
	settings(): GramspellSettings;
	saveSettings(): Promise<void>;
	apiKey(): string | null;
	/** Live editor text when the note is open, else the file on disk; null if it's gone. */
	readNote(path: string): Promise<string | null>;
	readDictionary(): Promise<Set<string>>;
	/** Write unsaved changes of any editor showing the note to disk. */
	flushNote(path: string): Promise<void>;
	/** Set the gramcheck frontmatter field; false if the note is gone. */
	writeStamp(path: string, value: string): Promise<boolean>;
	callClaude(opts: CallOptions): Promise<CallResult>;
	notify(message: string): void;
	/** The note's check state changed: redraw any pane showing it. */
	changed(path: string): void;
}

const SINGLE_MODES: SingleMode[] = ['spelling', 'grammar', 'judgement', 'facts'];

/** Card kinds each check produces (forbidden words ride along with spelling). */
const MODE_KINDS: Record<SingleMode, IssueKind[]> = {
	spelling: ['spelling', 'forbidden'],
	grammar: ['grammar'],
	judgement: ['judgement'],
	facts: ['fact'],
};

/** Request label prefix per check, for Token use. */
const MODE_LABEL: Record<SingleMode, string> = {
	spelling: 'Spelling',
	grammar: 'Grammar',
	judgement: 'Judgement',
	facts: 'Facts',
};

/** Max requests in flight during one check. */
const CONCURRENCY = 3;

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export function itemStatus(check: NoteCheck, id: string): ItemStatus {
	return check.items.get(id)?.status ?? 'open';
}

/** The fixes "Apply selected" applies: open, ticked, and of a kind that isn't hidden. */
export function tickedIssues(check: NoteCheck, hidden: ReadonlySet<IssueKind>): Issue[] {
	return check.issues.filter((i) => {
		const st = check.items.get(i.id);
		return st?.status === 'open' && st.checked && !hidden.has(i.kind);
	});
}

/** Runs checks and scoring, and owns every note's check state. */
export class CheckController {
	private readonly checks = new Map<string, NoteCheck>();

	constructor(private readonly host: CheckHost) {}

	get(path: string): NoteCheck | null {
		return this.checks.get(path) ?? null;
	}

	private getOrCreate(path: string): NoteCheck {
		const existing = this.checks.get(path);
		if (existing) return existing;
		const check: NoteCheck = {
			path,
			issues: [],
			items: new Map(),
			scores: null,
			scoresError: null,
			scoring: false,
			busy: false,
			run: null,
			finished: false,
			covered: new Set(),
			done: 0,
			total: 0,
			errors: [],
			usage: [],
			stamped: null,
		};
		this.checks.set(path, check);
		return check;
	}

	rename(oldPath: string, newPath: string): void {
		const check = this.checks.get(oldPath);
		if (!check) return;
		this.checks.delete(oldPath);
		check.path = newPath;
		this.checks.set(newPath, check);
	}

	/** Forget a deleted note, aborting anything still running on it. */
	remove(path: string): void {
		const check = this.checks.get(path);
		if (!check) return;
		check.run?.abort();
		check.run = null;
		this.checks.delete(path);
	}

	dispose(): void {
		for (const path of [...this.checks.keys()]) this.remove(path);
	}

	/** The single checks "All" runs, per the settings switches. */
	private allModes(): SingleMode[] {
		const s = this.host.settings();
		const on: Record<SingleMode, boolean> = {
			spelling: s.checkSpelling || parseForbidden(s.forbiddenWords).length > 0,
			grammar: s.checkGrammar,
			judgement: s.checkJudgement,
			facts: s.checkFacts,
		};
		return SINGLE_MODES.filter((m) => on[m]);
	}

	modesFor(mode: CheckMode): SingleMode[] {
		return mode === 'all' ? this.allModes() : [mode];
	}

	/** Run a check on a note. Cards from other checks are kept. */
	async runCheck(path: string, mode: CheckMode): Promise<void> {
		const check = this.getOrCreate(path);
		if (check.run) return;
		check.errors = [];
		check.usage = [];
		check.stamped = null;
		const key = this.host.apiKey();
		const modes = this.modesFor(mode);
		if (!key || modes.length === 0) {
			check.errors.push(
				key
					? 'All checks are turned off in settings.'
					: 'No API key found. Set the Anthropic API key secret in the plugin settings.',
			);
			this.host.changed(check.path);
			return;
		}

		// Claim the note before the first await, so a second click can't start another run.
		const run = new AbortController();
		const wasFinished = check.finished;
		check.run = run;
		check.busy = true;
		check.finished = false;
		check.done = 0;
		check.total = 0;
		this.host.changed(check.path);

		let started = false;
		try {
			const text = await this.host.readNote(check.path);
			if (text === null) throw new Error('The note could not be read.');
			const dict = await this.host.readDictionary();
			if (check.run !== run) return;
			started = true;
			await this.runRequests(check, run, { key, mode, modes, text, dict });
		} catch (e) {
			if (check.run === run) check.errors.push(errorText(e));
		}
		// Cancelled (or the note was deleted): cancel() has already settled the state.
		if (check.run !== run) return;
		check.run = null;
		check.busy = false;
		check.finished = started || wasFinished;
		if (check.errors.length === 0) for (const m of modes) check.covered.add(m);
		this.host.changed(check.path);
		await this.maybeAutoStamp(check);
	}

	private async runRequests(
		check: NoteCheck,
		run: AbortController,
		job: { key: string; mode: CheckMode; modes: SingleMode[]; text: string; dict: Set<string> },
	): Promise<void> {
		const { mode, modes, text, dict } = job;
		const s = this.host.settings();

		// Re-running a check replaces its own open cards; handled cards and other checks' cards stay.
		const clearKinds = new Set(modes.flatMap((m) => MODE_KINDS[m]));
		const drop = check.issues.filter(
			(i) => clearKinds.has(i.kind) && itemStatus(check, i.id) === 'open',
		);
		for (const i of drop) check.items.delete(i.id);
		check.issues = check.issues.filter((i) => !drop.includes(i));
		// Not covered again until this run succeeds, so a cancelled re-run can't be auto-stamped.
		for (const m of modes) check.covered.delete(m);

		const forbidden = parseForbidden(s.forbiddenWords);
		const askForbidden = forbidden.filter((f) => f.replacement === null).map((f) => f.term);
		const rejected = s.ignored[check.path] ?? [];
		const ignored = new Set(rejected.map(fingerprint));
		const chunks = chunkNote(redactNote(text)).filter((c) => !isBlankPayload(c.text));
		const partial = chunks.length > 1;
		const shared = {
			variant: s.variant,
			dictionary: [...dict].sort(),
			ignored: rejected.map((f) => `"${f.quote}" → "${f.replacement}"`),
		};
		const base = { apiKey: job.key, model: s.model, effort: s.effort, signal: run.signal };

		const addIssues = (raw: RawIssue[]): void => {
			const fresh = filterByDictionary(raw, dict).filter((i) => !ignored.has(fingerprint(i)));
			for (const issue of assignIds(check.issues, fresh)) {
				check.issues.push(issue);
				check.items.set(issue.id, {
					status: 'open',
					// Judgement calls are opinions: the author ticks the ones they want.
					checked: issue.kind !== 'judgement',
					message: null,
					custom: null,
				});
			}
		};

		/** Model keys for one check; spelling also carries the forbidden terms Claude must reword. */
		const keysFor = (m: SingleMode): CheckKey[] => {
			if (m === 'spelling') {
				const wantSpelling = mode !== 'all' || s.checkSpelling;
				return [
					...(wantSpelling ? (['spelling'] as const) : []),
					...(askForbidden.length ? (['forbidden'] as const) : []),
				];
			}
			if (m === 'facts') return s.webSearch ? [] : ['facts'];
			return [m];
		};

		/** One request; its answer is dropped if the run was cancelled meanwhile. */
		const ask = async (
			what: string,
			opts: Pick<CallOptions, 'system' | 'user' | 'schema' | 'webSearch'>,
			use: (answer: string) => void,
		): Promise<void> => {
			if (check.run !== run) return;
			const res = await this.host.callClaude({ ...base, ...opts });
			if (check.run !== run) return;
			check.usage.push(`${what}: ${res.usage}`);
			use(res.text);
		};

		// Forbidden terms with a fixed replacement are found locally, before any request.
		if (modes.includes('spelling')) addIssues(findForbidden(text, forbidden));

		const tasks: Array<() => Promise<void>> = [];
		const label = (i: number): string => (partial ? ` (part ${i + 1}/${chunks.length})` : '');
		chunks.forEach((chunk, i) => {
			for (const m of modes) {
				const keys = keysFor(m);
				if (keys.length) {
					const opts: CheckOptions = {
						...shared,
						spelling: keys.includes('spelling'),
						grammar: keys.includes('grammar'),
						judgement: keys.includes('judgement'),
						facts: keys.includes('facts'),
						forbidden: keys.includes('forbidden') ? askForbidden : [],
					};
					const request = {
						system: CHECK_SYSTEM,
						user: buildCheckMessage(chunk.text, partial, opts),
						schema: checkSchema(keys),
					};
					tasks.push(() =>
						ask(`${MODE_LABEL[m]}${label(i)}`, request, (answer) => {
							const parsed = parseCheck(answer, keys);
							if (!parsed.ok) throw new Error(`Claude's answer could not be read: ${parsed.error}`);
							addIssues(parsed.value);
						}),
					);
				} else if (m === 'facts') {
					const request = {
						system: FACT_SYSTEM,
						user: buildFactMessage(chunk.text, partial, shared),
						schema: null,
						webSearch: { maxUses: 5, blockedDomains: s.blockedDomains },
					};
					tasks.push(() =>
						ask(`Facts${label(i)}`, request, (answer) => {
							const parsed = parseFactAnswer(answer);
							if (!parsed.ok)
								throw new Error(`The fact-check answer could not be read: ${parsed.error}`);
							addIssues(parsed.value);
						}),
					);
				}
			}
		});
		check.total = tasks.length;
		this.host.changed(check.path);
		await runPool(tasks, CONCURRENCY, (_i, result) => {
			if (check.run !== run) return;
			check.done++;
			if (result.status === 'rejected') check.errors.push(errorText(result.reason));
			this.host.changed(check.path);
		});
		if (chunks.length === 0) throw new Error('The note has no text to check.');
	}

	/** Score (or rescore) the note — the only way scores are made; checks never score. */
	async rescore(path: string): Promise<void> {
		const check = this.getOrCreate(path);
		if (check.run) return;
		check.scoresError = null;
		const key = this.host.apiKey();
		if (!key) {
			check.scoresError = 'No API key found.';
			this.host.changed(check.path);
			return;
		}
		const run = new AbortController();
		check.run = run;
		check.scoring = true;
		this.host.changed(check.path);
		try {
			const text = await this.host.readNote(check.path);
			if (check.run !== run) return;
			if (text === null) throw new Error('The note could not be read.');
			const visible = redactNote(text, '');
			const fm = frontmatterRange(visible);
			// Virtual-outliner entry lines (@, @@, … and @% comments) are structure, not prose: never score them.
			const body = stripOutlineLines(fm ? visible.slice(fm.to) : visible);
			if (body.trim() === '') throw new Error('There is no body text to score.');
			const s = this.host.settings();
			const res = await this.host.callClaude({
				apiKey: key,
				model: s.model,
				effort: s.effort,
				system: SCORES_SYSTEM,
				user: buildScoresMessage(body),
				schema: SCORES_SCHEMA,
				signal: run.signal,
			});
			if (check.run !== run) return;
			check.usage.push(`Scores: ${res.usage}`);
			const parsed = parseScores(res.text);
			if (!parsed.ok) throw new Error(`The scores could not be read: ${parsed.error}`);
			check.scores = parsed.value;
		} catch (e) {
			if (check.run === run) check.scoresError = errorText(e);
		}
		if (check.run !== run) return;
		check.run = null;
		check.scoring = false;
		this.host.changed(check.path);
	}

	/** Stop the check or scoring in progress. Cards already found stay. */
	cancel(path: string): void {
		const check = this.checks.get(path);
		if (!check?.run) return;
		check.run.abort();
		check.run = null;
		if (check.scoring) check.scoresError = 'Scoring cancelled.';
		if (check.busy) {
			check.errors.push('Check cancelled.');
			check.finished = true;
		}
		check.scoring = false;
		check.busy = false;
		this.host.changed(check.path);
	}

	// ---- card actions --------------------------------------------------------

	/** Record the outcome of applying fixes to the note. */
	async settle(check: NoteCheck, plan: EditPlan): Promise<void> {
		for (const id of plan.applied) {
			const st = check.items.get(id);
			if (st) {
				st.status = 'applied';
				st.checked = false;
				st.message = null;
			}
		}
		for (const r of plan.rejected) {
			const st = check.items.get(r.id);
			if (st) {
				st.checked = false;
				st.message = `Not applied: ${r.reason}`;
			}
		}
		this.host.changed(check.path);
		await this.maybeAutoStamp(check);
	}

	/** Hide a fix and remember it for this note. */
	async ignore(check: NoteCheck, issue: Issue): Promise<void> {
		const st = check.items.get(issue.id);
		if (!st) return;
		st.status = 'ignored';
		st.checked = false;
		const { ignored } = this.host.settings();
		const list = (ignored[check.path] ??= []);
		const fp = fingerprint(issue);
		if (!list.some((f) => fingerprint(f) === fp)) list.push(toIgnored(issue));
		await this.host.saveSettings();
		this.host.changed(check.path);
		await this.maybeAutoStamp(check);
	}

	/** A word joined the dictionary: every open spelling card for it goes away. */
	async dismissWord(check: NoteCheck, word: string): Promise<void> {
		const n = normWord(word);
		for (const i of check.issues) {
			if (i.kind !== 'spelling' || normWord(flaggedWord(i)) !== n) continue;
			const st = check.items.get(i.id);
			if (st?.status === 'open') {
				st.status = 'ignored';
				st.checked = false;
			}
		}
		this.host.changed(check.path);
		await this.maybeAutoStamp(check);
	}

	// ---- stamp ---------------------------------------------------------------

	private async maybeAutoStamp(check: NoteCheck): Promise<void> {
		if (
			this.host.settings().autoStamp &&
			check.finished &&
			!check.busy &&
			// Only once every check "All" runs has been done on this note.
			this.allModes().every((m) => check.covered.has(m)) &&
			!check.stamped &&
			check.errors.length === 0 &&
			nothingOpen(check.issues, (id) => itemStatus(check, id))
		)
			await this.stamp(check);
	}

	async stamp(check: NoteCheck): Promise<void> {
		// Flush the checked note (the pane may show another by now) so the frontmatter write can't race it.
		await this.host.flushNote(check.path);
		const value = formatStamp(new Date());
		if (!(await this.host.writeStamp(check.path, value))) return;
		check.stamped = value;
		this.host.notify(`Stamped gramcheck: ${value}`);
		this.host.changed(check.path);
	}
}
