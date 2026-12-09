import { describe, it, expect } from 'vitest';
import { homeUrlFor, isRetrievePath, retrieveUrlFor } from '../../src/web/shared/lib/home';
import { LOCALES } from '../../src/web/shared/i18n';

describe('N2-05 the way back home keeps the language', () => {
	it('maps each language to its own static home page', () => {
		expect(homeUrlFor('zh-Hant')).toBe('/zh/');
		expect(homeUrlFor('ja')).toBe('/ja/');
		expect(homeUrlFor('en')).toBe('/');
	});

	it('has a home page for every supported language', () => {
		for (const locale of LOCALES) expect(homeUrlFor(locale)).toMatch(/^\/(ja\/|zh\/)?$/);
	});

	it('names the language in the retrieve page address, and never touches a share fragment', () => {
		expect(retrieveUrlFor('ja')).toBe('/retrieve/ja/');
		expect(retrieveUrlFor('zh-Hant')).toBe('/retrieve/zh/');
		expect(retrieveUrlFor('en')).toBe('/retrieve/');
		for (const locale of LOCALES) expect(isRetrievePath(retrieveUrlFor(locale))).toBe(true);
		expect(isRetrievePath('/retrieve/')).toBe(true);
		expect(isRetrievePath('/portal/')).toBe(false);
	});
});
