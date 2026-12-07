import { describe, expect, it } from 'vitest';
import { hasMath, mathParts } from '../src/core/math';

describe('mathParts', () => {
	it('splits formulas from text', () => {
		expect(mathParts('Let $x_1$ be\n$$y^2$$.')).toEqual([
			{ type: 'text', text: 'Let ' },
			{ type: 'inline', text: 'x_1' },
			{ type: 'text', text: ' be\n' },
			{ type: 'block', text: 'y^2' },
			{ type: 'text', text: '.' },
		]);
	});
	it('treats prices and escaped dollars as text', () => {
		expect(hasMath('from $5 to $6')).toBe(false);
		expect(hasMath('costs \\$5 and \\$6')).toBe(false);
		expect(mathParts('$5 and $x$').map((p) => p.type)).toEqual(['text', 'inline']);
	});
	it('never turns images, embeds or HTML into anything but text', () => {
		const src = '![](https://evil.test/?q=1) ![[Note]] <img src="https://evil.test"> $x$';
		expect(mathParts(src)).toEqual([
			{ type: 'text', text: src.slice(0, -3) },
			{ type: 'inline', text: 'x' },
		]);
	});
	it('refuses TeX that could load a remote resource or hide a command that does', () => {
		for (const tex of [
			'\\bbox[background:url(https://evil.test)]{x}',
			'\\style{background:red}{x}',
			'\\href{https://evil.test}{x}',
			'\\csname style\\endcsname{a}{x}',
			'\\let\\q=\\frac x',
			'\\mmlToken{mi}[style="a"]{x}',
		])
			expect(mathParts(`$${tex}$`), tex).toEqual([{ type: 'text', text: `$${tex}$` }]);
		expect(hasMath('$\\left(\\frac{a}{b}\\right) \\leq \\delta$')).toBe(true);
	});
});
