import { commentRanges, doNotEditStart } from './protect';

/** Left in place of a removed comment, so the model knows text was cut there. */
export const COMMENT_MARK = '%%%%';

/**
 * The note as it may be sent to Claude: `%%comments%%` are replaced by `mark` and
 * everything from a DO NOT EDIT heading on is dropped. Frontmatter is left for
 * the caller to remove.
 */
export function redactNote(text: string, mark = COMMENT_MARK): string {
	const end = doNotEditStart(text) ?? text.length;
	let out = '';
	let at = 0;
	for (const r of commentRanges(text)) {
		if (r.from >= end) break;
		out += text.slice(at, r.from) + mark;
		at = r.to;
	}
	return at < end ? out + text.slice(at, end) : out;
}

/** True when nothing but whitespace and removed-comment marks is left. */
export function isBlankPayload(text: string): boolean {
	return text.split(COMMENT_MARK).join('').trim() === '';
}
