import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, mergeSettings } from '../src/settings';

describe('mergeSettings', () => {
	it('returns the defaults for missing data, without sharing lists', () => {
		const s = mergeSettings(null);
		expect(s).toEqual(DEFAULT_SETTINGS);
		s.blockedDomains.push('x.test');
		s.ignored['a.md'] = [];
		expect(DEFAULT_SETTINGS.blockedDomains).not.toContain('x.test');
		expect(DEFAULT_SETTINGS.ignored).toEqual({});
	});
	it('keeps saved values, including an emptied list', () => {
		const s = mergeSettings({ model: 'm', webSearch: false, blockedDomains: [] });
		expect(s).toMatchObject({ model: 'm', webSearch: false, blockedDomains: [], autoStamp: true });
	});
	it('migrates old ignore strings', () => {
		expect(mergeSettings({ ignored: { 'a.md': ['spelling|teh|the'] } }).ignored).toEqual({
			'a.md': [{ kind: 'spelling', quote: 'teh', replacement: 'the' }],
		});
	});
});
