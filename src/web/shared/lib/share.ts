// Retrieval codes: 8 characters, digits and A-Z without I and O (must match the backend's isValidRetrievalCode)
export const RETRIEVAL_CODE_LENGTH = 8;
const RETRIEVAL_CODE_PATTERN = /^[A-HJ-NP-Z0-9]{8}$/;

// Upper case; I and O read as the digits they look like (codes never contain those letters); spaces and dashes,
// which people add when they read a code out or copy it, dropped. Anything else is kept, so it can fail validation.
function codeCharacters(value: string): string {
	return value.toUpperCase().replace(/O/g, '0').replace(/I/g, '1').replace(/[\s-]/g, '');
}

/** The text field's value while the person types or pastes: code characters only, never longer than a code. */
export function cleanCodeInput(value: string): string {
	return codeCharacters(value)
		.replace(/[^A-Z0-9]/g, '')
		.slice(0, RETRIEVAL_CODE_LENGTH);
}

/** A complete code, or null. Nothing is cut off: a value that is too long is not a code. */
export function normalizeRetrievalCode(value: string): string | null {
	const code = codeCharacters(value);
	return RETRIEVAL_CODE_PATTERN.test(code) ? code : null;
}

// Reads the code from a fragment such as "#AB12CD34". Malformed percent-encoding is treated as no code.
export function parseCodeFromHash(hash: string): string | null {
	let decoded: string;
	try {
		decoded = decodeURIComponent(hash.replace(/^#/, ''));
	} catch {
		return null;
	}
	return normalizeRetrievalCode(decoded);
}

export function readCodeFromLocation(): string | null {
	return parseCodeFromHash(window.location.hash);
}

export function getRetrievePageUrl(): string {
	return `${window.location.origin}/retrieve/`;
}

export function getShareLink(code: string): string {
	return `${getRetrievePageUrl()}#${code}`;
}
