import { AuthRequestError } from './auth-api';
import { codeKeyFor } from './errors';
import type { MessageKey } from '../i18n/I18nProvider';

// Explains a failed attempt in the current language. Lockouts show how long to wait, so the page never looks stuck.
// Server text is never shown: the code is looked up in the local table, and anything unknown gets a generic line.
// Passkey ceremonies get the plain sign-in failure line instead of technical verify messages:
// whether the authenticator, the browser or the check refused, the next step is always to try again.

// Some authenticator apps (notably extension-based managers) refuse an IP-literal
// relying party, while the platform itself accepts it. When the page is served from
// such an address and a passkey ceremony fails, point at the domain instead of the
// generic retry line: retrying from the same IP cannot succeed there.
export function isIpLiteralHostname(hostname: string): boolean {
	if (hostname.includes(':')) return true; // IPv6: location.hostname strips the brackets
	return /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname);
}

function needsDomainHint(): boolean {
	if (typeof window === 'undefined' || !window.location) return false;
	try {
		return isIpLiteralHostname(window.location.hostname);
	} catch {
		return false;
	}
}

// One line for F12 diagnosis; the page itself keeps the user-facing prompt. Only the
// error shape is logged (status/code/name), plus the browser-generated message and
// capability flags. Server text never appears here: server refusals arrive as
// AuthRequestError, whose message is deliberately excluded.
function hasWebAuthn(): boolean {
	try {
		return typeof window.PublicKeyCredential === 'function';
	} catch {
		return false;
	}
}

function browserContext(): string {
	if (typeof window === 'undefined') return 'webauthn=? secure=?';
	const secure = window.isSecureContext === true;
	return `webauthn=${hasWebAuthn() ? 'y' : 'n'} secure=${secure ? 'y' : 'n'}`;
}

export function warnPasskeyFailure(where: string, error: unknown): void {
	const context = browserContext();
	if (error instanceof AuthRequestError) {
		console.warn(`passkey ${where} failed: server ${error.status} ${error.code} [${context}]`);
	} else if (error instanceof DOMException) {
		console.warn(`passkey ${where} failed: browser ${error.name}: ${error.message} [${context}]`);
	} else if (error instanceof Error) {
		console.warn(`passkey ${where} failed: ${error.name}: ${error.message} [${context}]`);
	} else {
		console.warn(`passkey ${where} failed: unknown [${context}]`);
	}
}

export function describeAuthError(
	error: unknown,
	t: (key: MessageKey, params?: Record<string, string | number>) => string,
	context?: 'passkey',
): string {
	if (error instanceof AuthRequestError) {
		if (error.status === 429 && error.retryAfter !== null) {
			return t('auth.locked', { seconds: error.retryAfter });
		}
		if (error.status === 429) {
			return t('auth.lockedNoTime');
		}
		if (error.code === 'REAUTH_REQUIRED' || error.code === 'REAUTH_METHOD_REQUIRED' || error.code === 'REAUTH_OTHER_METHOD_REQUIRED') {
			return t(codeKeyFor(error.code) ?? 'auth.failed');
		}
		if (context === 'passkey') {
			// On an IP-literal host the failure is usually the manager refusing the
			// address itself: say so instead of a retry line that cannot succeed.
			if (needsDomainHint()) return t('auth.passkeyNeedsDomain');
			return t('auth.failed');
		}
		return t(codeKeyFor(error.code) ?? 'auth.failed');
	}
	if (typeof DOMException !== 'undefined' && error instanceof DOMException && error.name === 'NotAllowedError') {
		return t('auth.passkeyCancelled');
	}
	if (context === 'passkey' && needsDomainHint()) return t('auth.passkeyNeedsDomain');
	return t('auth.failed');
}
