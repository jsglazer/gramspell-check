import { ISSUE_KINDS, type IssueKind, type RawIssue } from './types';

/** A fix the author rejected for one note. */
export interface IgnoredFix {
	kind: IssueKind;
	quote: string;
	replacement: string;
}

/** Rejected fixes per note path. */
export type IgnoredMap = Record<string, IgnoredFix[]>;

export function toIgnored(issue: Pick<RawIssue, 'kind' | 'quote' | 'replacement'>): IgnoredFix {
	const norm = (s: string): string => s.replace(/\s+/g, ' ').trim();
	return { kind: issue.kind, quote: norm(issue.quote), replacement: norm(issue.replacement) };
}

function isKind(x: unknown): x is IssueKind {
	return ISSUE_KINDS.some((k) => k === x);
}

/**
 * Read one stored entry. Up to 1.0.7 entries were `kind|quote|replacement` strings with
 * unescaped text. A fix nearly always keeps the quote's own pipes, so the middle pipe is
 * the separator.
 */
function parseEntry(entry: unknown): IgnoredFix | null {
	if (typeof entry === 'string') {
		const [kind, ...parts] = entry.split('|');
		if (!isKind(kind) || parts.length < 2) return null;
		const half = Math.ceil(parts.length / 2);
		return {
			kind,
			quote: parts.slice(0, half).join('|'),
			replacement: parts.slice(half).join('|'),
		};
	}
	if (typeof entry !== 'object' || entry === null) return null;
	const { kind, quote, replacement } = entry as Partial<Record<keyof IgnoredFix, unknown>>;
	if (!isKind(kind) || typeof quote !== 'string' || typeof replacement !== 'string') return null;
	return { kind, quote, replacement };
}

/** Stored ignore lists (old or new format) as a fresh map; unreadable entries are dropped. */
export function parseIgnored(data: unknown): IgnoredMap {
	const out: IgnoredMap = {};
	if (typeof data !== 'object' || data === null) return out;
	for (const [path, list] of Object.entries(data)) {
		if (!Array.isArray(list)) continue;
		const fixes = list.map(parseEntry).filter((x): x is IgnoredFix => x !== null);
		if (fixes.length) out[path] = fixes;
	}
	return out;
}

/** Keys of `map` for a note, or for every note inside a folder. */
function pathsUnder(map: IgnoredMap, path: string): string[] {
	return Object.keys(map).filter((p) => p === path || p.startsWith(`${path}/`));
}

/** Follow a note or folder rename. Returns true when anything moved. */
export function renameIgnored(map: IgnoredMap, oldPath: string, newPath: string): boolean {
	const paths = pathsUnder(map, oldPath);
	const moved = paths.map((p) => [newPath + p.slice(oldPath.length), map[p]] as const);
	for (const p of paths) delete map[p];
	for (const [p, list] of moved) map[p] = list;
	return paths.length > 0;
}

/** Forget a deleted note or folder. Returns true when anything was removed. */
export function pruneIgnored(map: IgnoredMap, path: string): boolean {
	const paths = pathsUnder(map, path);
	for (const p of paths) delete map[p];
	return paths.length > 0;
}
