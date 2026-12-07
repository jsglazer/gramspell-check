import { describe, expect, it, vi } from 'vitest';
import type { CallOptions, CallResult } from '../src/claude';
import { CheckController, tickedIssues, type CheckHost } from '../src/controller';
import { mergeSettings } from '../src/settings';

const P = 'a.md';

const result = (text: string): CallResult => ({ text, usage: 'u', searches: 0 });
const spelling = (...pairs: Array<[string, string]>): CallResult =>
	result(
		JSON.stringify({
			spelling: pairs.map(([quote, replacement]) => ({ quote, replacement, explanation: 'e' })),
		}),
	);
const one = { score: 80, reason: 'r' };
const SCORES = result(JSON.stringify({ flow: one, clarity: one, reasoning: one }));

/** Calls wait in `calls` until the test answers them; like the SDK, they reject on abort. */
function setup(text: string | null = 'Teh cat.') {
	const settings = mergeSettings({ checkGrammar: false, checkJudgement: false, checkFacts: false });
	const calls: Array<{
		opts: CallOptions;
		resolve: (r: CallResult) => void;
		reject: (e: Error) => void;
	}> = [];
	const host = {
		settings: () => settings,
		saveSettings: vi.fn(() => Promise.resolve()),
		apiKey: vi.fn((): string | null => 'k'),
		readNote: vi.fn((_path: string) => Promise.resolve(text)),
		readDictionary: () => Promise.resolve(new Set<string>()),
		flushNote: vi.fn((_path: string) => Promise.resolve()),
		writeStamp: vi.fn((_path: string, _value: string) => Promise.resolve(true)),
		callClaude: vi.fn(
			(opts: CallOptions) =>
				new Promise<CallResult>((resolve, reject) => {
					calls.push({ opts, resolve, reject });
					opts.signal?.addEventListener('abort', () => reject(new Error('aborted')));
				}),
		),
		notify: vi.fn(),
		changed: vi.fn(),
	} satisfies CheckHost;
	const c = new CheckController(host);
	const called = (n: number) => vi.waitFor(() => expect(calls).toHaveLength(n));
	return { c, host, settings, calls, called };
}

describe('runCheck', () => {
	it('ignores a second start while the first is still reading the note', async () => {
		const { c, host, calls, called } = setup();
		const first = c.runCheck(P, 'all');
		expect(c.get(P)?.busy).toBe(true);
		const second = c.runCheck(P, 'all');
		const score = c.rescore(P);
		await called(1);
		calls[0].resolve(spelling(['Teh', 'The']));
		await Promise.all([first, second, score]);
		expect(host.readNote).toHaveBeenCalledTimes(1);
		expect(host.callClaude).toHaveBeenCalledTimes(1);
		expect(c.get(P)).toMatchObject({ busy: false, finished: true, run: null, errors: [] });
		expect(c.get(P)?.issues.map((i) => i.id)).toEqual(['s1']);
		expect(host.writeStamp).not.toHaveBeenCalled();
	});

	it('recovers when the key is missing or the note cannot be read', async () => {
		const { c, host } = setup(null);
		host.apiKey.mockReturnValueOnce(null);
		await c.runCheck(P, 'all');
		expect(c.get(P)?.errors[0]).toContain('No API key');
		await c.runCheck(P, 'all');
		expect(c.get(P)).toMatchObject({ errors: ['The note could not be read.'], busy: false });
		host.readNote.mockRejectedValueOnce(new Error('disk'));
		await c.runCheck(P, 'all');
		expect(c.get(P)).toMatchObject({ errors: ['disk'], busy: false, run: null, finished: false });
	});

	it('cancels at once, keeps found cards, starts no more requests and allows a new run', async () => {
		const { c, host, calls, called } = setup(`Teh cat.\n\n${'word '.repeat(12000)}`);
		const run = c.runCheck(P, 'spelling');
		await called(3);
		calls[0].resolve(spelling(['Teh', 'The']));
		await called(4);
		c.cancel(P);
		expect(c.get(P)).toMatchObject({ busy: false, finished: true, errors: ['Check cancelled.'] });
		expect(calls[1].opts.signal?.aborted).toBe(true);
		await run;
		expect(host.callClaude).toHaveBeenCalledTimes(4);
		expect(c.get(P)?.issues).toHaveLength(1);
		expect(c.get(P)?.errors).toEqual(['Check cancelled.']);
		void c.runCheck(P, 'spelling');
		await called(7);
		expect(c.get(P)?.busy).toBe(true);
		c.dispose();
	});

	it('drops an answer that arrives after cancelling', async () => {
		const { c, host, calls, called } = setup();
		host.callClaude.mockImplementation(
			(opts) => new Promise((resolve, reject) => calls.push({ opts, resolve, reject })),
		);
		const run = c.runCheck(P, 'all');
		await called(1);
		c.cancel(P);
		const next = c.runCheck(P, 'all');
		await called(2);
		calls[0].resolve(spelling(['cat', 'dog']));
		await run;
		expect(c.get(P)).toMatchObject({ busy: true, issues: [], usage: [] });
		calls[1].resolve(spelling(['Teh', 'The']));
		await next;
		expect(c.get(P)?.issues.map((i) => i.quote)).toEqual(['Teh']);
	});

	it('sends neither comments nor text below DO NOT EDIT', async () => {
		const { c, calls, called } = setup('Teh %%secret%% cat.\n# DO NOT EDIT\nprivate');
		void c.runCheck(P, 'all');
		await called(1);
		expect(calls[0].opts.user).toContain('Teh %%%% cat.');
		expect(calls[0].opts.user).not.toMatch(/secret|private/);
		c.dispose();
	});

	it('makes no request when only comments are left', async () => {
		const { c, host } = setup('%%secret%%');
		await c.runCheck(P, 'all');
		expect(host.callClaude).not.toHaveBeenCalled();
		expect(c.get(P)?.errors).toEqual(['The note has no text to check.']);
	});
});

describe('rescore', () => {
	it('makes one request on a double click and redacts the note', async () => {
		const { c, host, calls, called } = setup('A %%secret%% b.');
		const both = [c.rescore(P), c.rescore(P)];
		await called(1);
		expect(calls[0].opts.user).not.toContain('secret');
		calls[0].resolve(SCORES);
		await Promise.all(both);
		expect(host.callClaude).toHaveBeenCalledTimes(1);
		expect(c.get(P)).toMatchObject({ scoring: false, run: null, scores: { flow: one } });
	});

	it('can be cancelled', async () => {
		const { c, called } = setup();
		const run = c.rescore(P);
		await called(1);
		c.cancel(P);
		await run;
		expect(c.get(P)).toMatchObject({ scoring: false, scoresError: 'Scoring cancelled.' });
		expect(c.get(P)?.finished).toBe(false);
	});
});

describe('stamp', () => {
	it('flushes and stamps the checked note, following a rename during the check', async () => {
		const { c, host, calls, called } = setup();
		const run = c.runCheck(P, 'all');
		await called(1);
		c.rename(P, 'b.md');
		calls[0].resolve(spelling());
		await run;
		expect(host.flushNote).toHaveBeenCalledExactlyOnceWith('b.md');
		expect(host.writeStamp).toHaveBeenCalledExactlyOnceWith('b.md', c.get('b.md')?.stamped);
		expect(host.flushNote.mock.invocationCallOrder[0]).toBeLessThan(
			host.writeStamp.mock.invocationCallOrder[0],
		);
	});

	it('does not stamp after a cancelled re-run, even when another check then passes', async () => {
		const { c, host, settings, calls, called } = setup();
		settings.autoStamp = false;
		const first = c.runCheck(P, 'all');
		await called(1);
		calls[0].resolve(spelling());
		await first;
		settings.autoStamp = true;
		const again = c.runCheck(P, 'spelling');
		await called(2);
		c.cancel(P);
		await again;
		const other = c.runCheck(P, 'grammar');
		await called(3);
		calls[2].resolve(result('{"grammar":[]}'));
		await other;
		expect(c.get(P)?.errors).toEqual([]);
		expect(host.writeStamp).not.toHaveBeenCalled();
	});

	it('does not stamp a note deleted during the check', async () => {
		const { c, host, calls, called } = setup();
		const run = c.runCheck(P, 'all');
		await called(1);
		c.remove(P);
		calls[0].resolve(spelling());
		await run;
		expect(c.get(P)).toBeNull();
		expect(host.writeStamp).not.toHaveBeenCalled();
	});
});

describe('cards', () => {
	it('remembers an ignored fix with pipes, tells Claude, and stamps when nothing is open', async () => {
		const { c, host, settings, calls, called } = setup('See [[T|teh]] cat.');
		const run = c.runCheck(P, 'all');
		await called(1);
		calls[0].resolve(spelling(['[[T|teh]]', '[[T|the]]']));
		await run;
		const check = c.get(P)!;
		await c.ignore(check, check.issues[0]);
		expect(settings.ignored[P]).toEqual([
			{ kind: 'spelling', quote: '[[T|teh]]', replacement: '[[T|the]]' },
		]);
		expect(host.saveSettings).toHaveBeenCalledTimes(1);
		expect(host.writeStamp).toHaveBeenCalledTimes(1);
		void c.runCheck(P, 'all');
		await called(2);
		expect(calls[1].opts.user).toContain('- "[[T|teh]]" → "[[T|the]]"');
		c.dispose();
	});

	it('tickedIssues skips hidden kinds, unticked and handled cards', async () => {
		const { c, calls, called } = setup('aa bb cc');
		const run = c.runCheck(P, 'all');
		await called(1);
		calls[0].resolve(spelling(['aa', 'a'], ['bb', 'b'], ['cc', 'c']));
		await run;
		const check = c.get(P)!;
		check.items.get('s1')!.checked = false;
		await c.settle(check, { edits: [], applied: ['s2'], rejected: [] });
		expect(tickedIssues(check, new Set()).map((i) => i.id)).toEqual(['s3']);
		expect(tickedIssues(check, new Set(['spelling']))).toEqual([]);
	});
});
