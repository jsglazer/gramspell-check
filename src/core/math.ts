/** A run of plain text, or one formula (`text` then excludes the dollar signs). */
export interface MathPart {
	type: 'text' | 'inline' | 'block';
	text: string;
}

/**
 * An escaped character (skipped), `$$block$$` or `$inline$`. Obsidian's rules: inline math has
 * no space just inside the dollars and no digit after them. No lookbehind: it would stop the
 * plugin loading on iOS before 16.4.
 */
const MATH =
	/\\[\s\S]|\$\$((?:\\[\s\S]|[^\\$]|\$(?!\$))+)\$\$|\$(?![\s$])((?:\\[^\n]|[^$\\\n])*?(?:\\[^\n]|[^$\\\s]))\$(?![\d$])/g;

/**
 * TeX that can attach CSS, links or extensions to the output, or define macros that
 * hide such commands. `\bbox[background:url(...)]` would fetch a remote image.
 */
const UNSAFE_TEX =
	/\\(?:style|class|cssId|data|href|url|require|csname|mmlToken|includegraphics|bbox|def|gdef|edef|xdef|let|futurelet|(?:re)?newcommand|providecommand|(?:re)?newenvironment|DeclareMathOperator|DeclarePairedDelimiters?\w*)(?![A-Za-z])|url\s*\(|:\/\//i;

/**
 * Split model-written text into plain text and formulas that are safe to typeset.
 * Formulas with unsafe commands stay plain text.
 */
export function mathParts(src: string): MathPart[] {
	const out: MathPart[] = [];
	const addText = (text: string): void => {
		if (!text) return;
		const last = out[out.length - 1];
		if (last?.type === 'text') last.text += text;
		else out.push({ type: 'text', text });
	};
	let at = 0;
	for (const m of src.matchAll(MATH)) {
		const tex: string | undefined = m[1] ?? m[2];
		if (tex === undefined) continue;
		addText(src.slice(at, m.index));
		at = m.index + m[0].length;
		if (UNSAFE_TEX.test(tex)) addText(m[0]);
		else out.push({ type: m[1] === undefined ? 'inline' : 'block', text: tex });
	}
	addText(src.slice(at));
	return out;
}

export function hasMath(src: string): boolean {
	return mathParts(src).some((p) => p.type !== 'text');
}
