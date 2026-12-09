import { Locale, urlSlug } from '../i18n';

// The static home page of each language. The home pages have no script, so they cannot remember a choice:
// the way back has to name the right one.
const HOME: Record<Locale, string> = { 'zh-Hant': '/zh/', ja: '/ja/', en: '/' };

export function homeUrlFor(locale: Locale): string {
	return HOME[locale];
}

/** The retrieve page in a language: English is the bare /retrieve/, the others have their own suffix. Share links stay /retrieve/#CODE. */
export function retrieveUrlFor(locale: Locale): string {
	return locale === 'en' ? '/retrieve/' : `/retrieve/${urlSlug(locale)}/`;
}

/** Is this the retrieve page, in any language? */
export function isRetrievePath(pathname: string): boolean {
	return /^\/retrieve\/(zh\/|ja\/)?$/.test(pathname);
}
