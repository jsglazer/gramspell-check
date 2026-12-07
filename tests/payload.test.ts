import { describe, expect, it } from 'vitest';
import { isBlankPayload, redactNote } from '../src/core/payload';

describe('redactNote', () => {
	it('removes comments and everything from a DO NOT EDIT heading', () => {
		const text = 'One %%secret%% two.\n%%\nmulti\nline\n%%\nThree.\n## Log - DO NOT EDIT\nprivate';
		expect(redactNote(text)).toBe('One %%%% two.\n%%%%\nThree.\n');
		expect(redactNote(text, '')).toBe('One  two.\n\nThree.\n');
	});
	it('drops a comment that runs past the DO NOT EDIT heading', () => {
		expect(redactNote('A %%x\n# DO NOT EDIT\ny%% z')).toBe('A %%%%');
	});
	it('keeps prose between code cells that use %% magics, and unclosed %%', () => {
		const text =
			'```python\n%%time\n```\nProse here.\n```python\n%%bash\n```\nUse `%%` or 5%% off.';
		expect(redactNote(text)).toBe(text);
	});
	it('leaves frontmatter alone', () => {
		const text = '---\na: "%%"\n---\nB %%c%%';
		expect(redactNote(text)).toBe('---\na: "%%"\n---\nB %%%%');
	});
	it('recognises a payload with nothing left', () => {
		expect(isBlankPayload(redactNote('%%a%%\n\n%%b%%\n'))).toBe(true);
		expect(isBlankPayload(redactNote('%%a%% b'))).toBe(false);
	});
});
