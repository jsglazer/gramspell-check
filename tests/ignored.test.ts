import { describe, expect, it } from 'vitest';
import { parseIgnored, pruneIgnored, renameIgnored, toIgnored } from '../src/core/ignored';
import { fingerprint } from '../src/core/review-state';
import type { IssueKind } from '../src/core/types';

const fix = (quote: string, replacement = 'x', kind: IssueKind = 'grammar') => ({
	kind,
	quote,
	replacement,
});

describe('parseIgnored', () => {
	it('splits old strings correctly when the text contains pipes, keeping the fingerprint', () => {
		const old = 'grammar|see [[T|teh]]|see [[T|the]]';
		const map = parseIgnored({ 'a.md': [old, 'spelling|very|'] });
		expect(map['a.md']).toEqual([
			fix('see [[T|teh]]', 'see [[T|the]]'),
			fix('very', '', 'spelling'),
		]);
		expect(fingerprint(map['a.md'][0])).toBe(old);
	});
	it('keeps new entries and drops unreadable ones', () => {
		const good = toIgnored(fix('a  |  b', 'a | c'));
		expect(good.quote).toBe('a | b');
		expect(parseIgnored({ 'a.md': [good, 'junk', 3, null, { kind: 'x' }], 'b.md': 'no' })).toEqual({
			'a.md': [good],
		});
		expect(parseIgnored(undefined)).toEqual({});
	});
});

describe('renameIgnored / pruneIgnored', () => {
	it('follows note and folder renames', () => {
		const map = { 'a.md': [fix('1')], 'd/b.md': [fix('2')], 'dd/c.md': [fix('3')] };
		expect(renameIgnored(map, 'a.md', 'z.md')).toBe(true);
		expect(renameIgnored(map, 'd', 'e')).toBe(true);
		expect(renameIgnored(map, 'none.md', 'q.md')).toBe(false);
		expect(map).toEqual({ 'z.md': [fix('1')], 'e/b.md': [fix('2')], 'dd/c.md': [fix('3')] });
	});
	it('forgets deleted notes and folders', () => {
		const map = { 'a.md': [fix('1')], 'd/b.md': [fix('2')], 'dd/c.md': [fix('3')] };
		expect(pruneIgnored(map, 'a.md')).toBe(true);
		expect(pruneIgnored(map, 'd')).toBe(true);
		expect(pruneIgnored(map, 'a.md')).toBe(false);
		expect(Object.keys(map)).toEqual(['dd/c.md']);
	});
});
