import { describe, expect, it, vi, afterEach } from 'vitest';
import { describeAuthError, isIpLiteralHostname, warnPasskeyFailure } from '../../src/web/shared/lib/auth-errors';
import { AuthRequestError } from '../../src/web/shared/lib/auth-api';
import type { MessageKey } from '../../src/web/shared/i18n/I18nProvider';

const t = ((key: MessageKey) => key) as (key: MessageKey, params?: Record<string, string | number>) => string;
const fail = (status: number, code: string) => new AuthRequestError(status, code, code, null);

describe('passkey failures show the sign-in retry prompt', () => {
	it('maps technical verify failures to auth.failed in the passkey context', () => {
		expect(describeAuthError(fail(400, 'PASSKEY_VERIFY_FAILED'), t, 'passkey')).toBe('auth.failed');
		expect(describeAuthError(fail(401, 'AUTH_INVALID_CREDENTIALS'), t, 'passkey')).toBe('auth.failed');
		expect(describeAuthError(new Error('boom'), t, 'passkey')).toBe('auth.failed');
	});

	it('keeps lockout, re-entry and cancellation prompts in the passkey context', () => {
		expect(describeAuthError(new AuthRequestError(429, 'RATE_LIMITED', 'slow down', 60), t, 'passkey')).toBe('auth.locked');
		expect(describeAuthError(fail(403, 'REAUTH_REQUIRED'), t, 'passkey')).toBe('code.REAUTH_REQUIRED');
		const cancelled = new DOMException('The operation was cancelled', 'NotAllowedError');
		expect(describeAuthError(cancelled, t, 'passkey')).toBe('auth.passkeyCancelled');
	});

	it('leaves the default context untouched', () => {
		expect(describeAuthError(fail(400, 'PASSKEY_VERIFY_FAILED'), t)).toBe('code.PASSKEY_VERIFY_FAILED');
		expect(describeAuthError(fail(401, 'AUTH_INVALID_CREDENTIALS'), t)).toBe('code.AUTH_INVALID_CREDENTIALS');
	});

	it('detects IP-literal hosts', () => {
		expect(isIpLiteralHostname('10.0.0.8')).toBe(true);
		expect(isIpLiteralHostname('127.0.0.1')).toBe(true);
		expect(isIpLiteralHostname('::1')).toBe(true);
		expect(isIpLiteralHostname('filego.local')).toBe(false);
		expect(isIpLiteralHostname('example.com')).toBe(false);
		expect(isIpLiteralHostname('localhost')).toBe(false);
	});

	describe('on an IP-literal host', () => {
		afterEach(() => {
			delete (globalThis as unknown as { window?: unknown }).window;
		});

		const onIp = (hostname: string): void => {
			(globalThis as unknown as { window?: unknown }).window = { location: { hostname }, isSecureContext: true };
		};

		it('points passkey failures at the domain instead of the generic retry', () => {
			onIp('10.0.0.8');
			expect(describeAuthError(fail(400, 'PASSKEY_VERIFY_FAILED'), t, 'passkey')).toBe('auth.passkeyNeedsDomain');
			expect(describeAuthError(new Error('boom'), t, 'passkey')).toBe('auth.passkeyNeedsDomain');
		});

		it('keeps lockout, re-entry and cancellation prompts on IP', () => {
			onIp('10.0.0.8');
			expect(describeAuthError(new AuthRequestError(429, 'RATE_LIMITED', 'slow down', 60), t, 'passkey')).toBe('auth.locked');
			expect(describeAuthError(fail(403, 'REAUTH_REQUIRED'), t, 'passkey')).toBe('code.REAUTH_REQUIRED');
			const cancelled = new DOMException('The operation was cancelled', 'NotAllowedError');
			expect(describeAuthError(cancelled, t, 'passkey')).toBe('auth.passkeyCancelled');
		});

		it('leaves the default context untouched on IP', () => {
			onIp('10.0.0.8');
			expect(describeAuthError(fail(400, 'PASSKEY_VERIFY_FAILED'), t)).toBe('code.PASSKEY_VERIFY_FAILED');
		});

		it('keeps the generic retry on domain hosts', () => {
			onIp('filego.local');
			expect(describeAuthError(new Error('boom'), t, 'passkey')).toBe('auth.failed');
		});
	});

	it('logs only the error shape for F12 diagnosis', () => {
		const warned: string[] = [];
		const spy = vi.spyOn(console, 'warn').mockImplementation((message: string) => warned.push(message));
		try {
			warnPasskeyFailure('register', fail(400, 'PASSKEY_VERIFY_FAILED'));
			warnPasskeyFailure('register', new DOMException('Not supported', 'NotSupportedError'));
			warnPasskeyFailure('register', new Error('boom'));
			warnPasskeyFailure('register', null);
		} finally {
			spy.mockRestore();
		}
		expect(warned).toEqual([
			'passkey register failed: server 400 PASSKEY_VERIFY_FAILED [webauthn=? secure=?]',
			'passkey register failed: browser NotSupportedError: Not supported [webauthn=? secure=?]',
			'passkey register failed: Error: boom [webauthn=? secure=?]',
			'passkey register failed: unknown [webauthn=? secure=?]',
		]);
	});
});
