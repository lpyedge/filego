import { ApiError } from '../errors';
import { json, readJson } from '../http';
import { enforceRateLimit, requestClientNetwork } from '../ratelimit';
import { Env } from '../types';
import { getCurrentTimestamp } from '../utils';
import { authMethods, loginWithPassword, reauthWithPassword, loginWithTotp, reauthWithTotp } from './login';
import type { Method } from './owner';
import { registrationOptions, registrationVerify, assertionOptions, loginVerify, reauthVerify } from './passkeys';
import {
	Rotated,
	securityStatus,
	setMethodEnabled,
	changePassword,
	prepareTotp,
	confirmTotp,
	removePasskey,
	renamePasskey,
} from './security';
import { requireOwner, csrfTokenFor, clearedSessionCookie, assertSameOrigin, issueOwnerSession } from './sessions';
import type { RegistrationResponseJSON, AuthenticationResponseJSON } from '@simplewebauthn/server';

// GET /api/auth/session - Whether the caller is signed in as the owner, and the CSRF token for this session
export async function handleOwnerSessionStatus(request: Request, env: Env): Promise<Response> {
	try {
		const session = await requireOwner(request, env.R2_STORAGE, env.JWT_SECRET, { mutating: false });
		return json({ authenticated: true, csrfToken: await csrfTokenFor(env.JWT_SECRET, session.sid) }, 200, { 'Cache-Control': 'no-store' });
	} catch (error) {
		if (error instanceof ApiError && error.status === 401) {
			return json({ authenticated: false });
		}
		throw error;
	}
}

// POST /api/auth/logout - Ends the current owner session and clears its cookie
export async function handleLogout(request: Request, env: Env): Promise<Response> {
	const session = await requireOwner(request, env.R2_STORAGE, env.JWT_SECRET, { mutating: true });
	await env.R2_STORAGE.delete(session.key);
	return json({ signedOut: true }, 200, { 'Set-Cookie': clearedSessionCookie() });
}

// --- Handlers ---

// GET /api/auth/methods - Which sign-in methods are usable, and whether first-time setup is open
export async function handleAuthMethods(env: Env): Promise<Response> {
	return json(await authMethods(env), 200, { 'Cache-Control': 'no-store' });
}

// POST /api/auth/login/password - Starts an owner session when the password is correct
export async function handlePasswordLogin(request: Request, env: Env): Promise<Response> {
	assertSameOrigin(request);
	await enforceRateLimit(env.AUTH_LIMITER, request, 'login-password');
	const { password } = await readJson<{ password?: unknown }>(request);
	if (typeof password !== 'string' || password.length === 0 || password.length > 1024) {
		throw new ApiError(401, 'AUTH_INVALID_CREDENTIALS', 'Invalid credentials');
	}
	const issued = await loginWithPassword(env, password, getCurrentTimestamp(), requestClientNetwork(request));
	return json({ authenticated: true, csrfToken: issued.csrfToken }, 200, { 'Set-Cookie': issued.cookie });
}

// POST /api/auth/reauth/password - Re-enters the password inside a signed-in session
export async function handlePasswordReauth(request: Request, env: Env): Promise<Response> {
	const session = await requireOwner(request, env.R2_STORAGE, env.JWT_SECRET, { mutating: true });
	await enforceRateLimit(env.AUTH_LIMITER, request, 'reauth-password');
	const { password } = await readJson<{ password?: unknown }>(request);
	if (typeof password !== 'string' || password.length === 0 || password.length > 1024) {
		throw new ApiError(401, 'AUTH_INVALID_CREDENTIALS', 'Invalid credentials');
	}
	await reauthWithPassword(env, session, password, getCurrentTimestamp(), requestClientNetwork(request));
	return json({ reauthenticated: true }, 200, { 'Cache-Control': 'no-store' });
}

// Reads the six-digit code; anything malformed gets the same answer as a wrong code
async function readTotpCode(request: Request): Promise<string> {
	const { code } = await readJson<{ code?: unknown }>(request).catch(() => ({ code: undefined }));
	return typeof code === 'string' ? code : '';
}

// POST /api/auth/login/totp - Starts an owner session with an authenticator code, no password needed
export async function handleTotpLogin(request: Request, env: Env): Promise<Response> {
	assertSameOrigin(request);
	await enforceRateLimit(env.AUTH_LIMITER, request, 'login-totp');
	const code = await readTotpCode(request);
	const issued = await loginWithTotp(env, code, getCurrentTimestamp(), requestClientNetwork(request));
	return json({ authenticated: true, csrfToken: issued.csrfToken }, 200, { 'Set-Cookie': issued.cookie });
}

// POST /api/auth/reauth/totp - Re-enters an authenticator code inside a signed-in session
export async function handleTotpReauth(request: Request, env: Env): Promise<Response> {
	const session = await requireOwner(request, env.R2_STORAGE, env.JWT_SECRET, { mutating: true });
	await enforceRateLimit(env.AUTH_LIMITER, request, 'reauth-totp');
	const code = await readTotpCode(request);
	await reauthWithTotp(env, session, code, getCurrentTimestamp(), requestClientNetwork(request));
	return json({ reauthenticated: true }, 200, { 'Cache-Control': 'no-store' });
}

// --- Security settings (signed-in owner) ---

// A change that bumps authVersion answers with the replacement session, so the caller stays signed in
function rotatedResponse(result: Rotated): Response {
	return json({ security: result.security, csrfToken: result.csrfToken }, 200, {
		'Cache-Control': 'no-store',
		'Set-Cookie': result.cookie,
	});
}

// GET /api/admin/security - Which methods are set up and on; never the secrets themselves
export async function handleSecurityStatus(request: Request, env: Env): Promise<Response> {
	await requireOwner(request, env.R2_STORAGE, env.JWT_SECRET, { mutating: false });
	return json(await securityStatus(env.R2_STORAGE), 200, { 'Cache-Control': 'no-store' });
}

// PATCH /api/admin/security/methods - Switches one method on or off
export async function handleSetMethod(request: Request, env: Env): Promise<Response> {
	const session = await requireOwner(request, env.R2_STORAGE, env.JWT_SECRET, { mutating: true });
	const body = await readJson<{ method?: unknown; enabled?: unknown }>(request);
	if ((body.method !== 'password' && body.method !== 'totp' && body.method !== 'passkey') || typeof body.enabled !== 'boolean') {
		throw new ApiError(400, 'INVALID_REQUEST', 'A method and an enabled flag are required');
	}
	const result = await setMethodEnabled(env, session, body.method as Method, body.enabled, getCurrentTimestamp());
	return rotatedResponse(result);
}

// POST /api/admin/security/password - Changes the password; every other session ends
export async function handleChangePassword(request: Request, env: Env): Promise<Response> {
	const session = await requireOwner(request, env.R2_STORAGE, env.JWT_SECRET, { mutating: true });
	const body = await readJson<{ newPassword?: unknown; confirmPassword?: unknown }>(request);
	const result = await changePassword(env, session, body.newPassword, body.confirmPassword, getCurrentTimestamp());
	return rotatedResponse(result);
}

// POST /api/admin/security/totp/prepare - A new seed, kept sealed until it is confirmed
export async function handlePrepareTotp(request: Request, env: Env): Promise<Response> {
	const session = await requireOwner(request, env.R2_STORAGE, env.JWT_SECRET, { mutating: true });
	const prepared = await prepareTotp(env, session, getCurrentTimestamp());
	return json(prepared, 200, { 'Cache-Control': 'no-store' });
}

// POST /api/admin/security/totp/confirm - Replaces the seed once the new code is checked
export async function handleConfirmTotp(request: Request, env: Env): Promise<Response> {
	const session = await requireOwner(request, env.R2_STORAGE, env.JWT_SECRET, { mutating: true });
	await enforceRateLimit(env.AUTH_LIMITER, request, 'totp-confirm');
	const body = await readJson<{ challenge?: unknown; code?: unknown }>(request);
	if (typeof body.challenge !== 'string' || typeof body.code !== 'string') {
		throw new ApiError(400, 'INVALID_REQUEST', 'A challenge and a code are required');
	}
	const result = await confirmTotp(env, session, body.challenge, body.code, getCurrentTimestamp());
	return rotatedResponse(result);
}

// DELETE /api/admin/passkeys/:id - Removes one passkey
export async function handleRemovePasskey(request: Request, env: Env, credentialId: string): Promise<Response> {
	const session = await requireOwner(request, env.R2_STORAGE, env.JWT_SECRET, { mutating: true });
	let id: string;
	try {
		id = decodeURIComponent(credentialId);
	} catch {
		// Malformed percent-encoding is a bad request, not a server error
		throw new ApiError(400, 'INVALID_REQUEST', 'Invalid passkey id');
	}
	const result = await removePasskey(env, session, id, getCurrentTimestamp());
	return rotatedResponse(result);
}

// PATCH /api/admin/passkeys/:id - Renames one passkey; the label is display-only
export async function handleRenamePasskey(request: Request, env: Env, credentialId: string): Promise<Response> {
	const session = await requireOwner(request, env.R2_STORAGE, env.JWT_SECRET, { mutating: true });
	await enforceRateLimit(env.AUTH_LIMITER, request, 'passkey-rename');
	let id: string;
	try {
		id = decodeURIComponent(credentialId);
	} catch {
		// Malformed percent-encoding is a bad request, not a server error
		throw new ApiError(400, 'INVALID_REQUEST', 'Invalid passkey id');
	}
	const body = await readJson<{ label?: unknown }>(request);
	await renamePasskey(env, session, id, body.label);
	return json({ renamed: true }, 200, { 'Cache-Control': 'no-store' });
}

// --- Passkeys ---

// The body of a verify call: the one-time challenge and the authenticator's response
async function readPasskeyBody<T>(request: Request): Promise<T & { challenge: string }> {
	const body = await readJson<{ challenge?: unknown; response?: unknown }>(request);
	if (typeof body.challenge !== 'string' || typeof body.response !== 'object' || body.response === null) {
		throw new ApiError(400, 'INVALID_REQUEST', 'A challenge and a response are required');
	}
	return body as T & { challenge: string };
}

// POST /api/admin/passkeys/register/options - Owner, with a recent re-entry, starts registering a passkey
export async function handlePasskeyRegisterOptions(request: Request, env: Env): Promise<Response> {
	const session = await requireOwner(request, env.R2_STORAGE, env.JWT_SECRET, { mutating: true });
	await enforceRateLimit(env.AUTH_LIMITER, request, 'passkey-register-options');
	const options = await registrationOptions(env.R2_STORAGE, request, session, getCurrentTimestamp(), env.PASSKEY_RP_ID);
	return json(options, 200, { 'Cache-Control': 'no-store' });
}

// POST /api/admin/passkeys/register/verify - Stores the new passkey's public key
export async function handlePasskeyRegisterVerify(request: Request, env: Env): Promise<Response> {
	const session = await requireOwner(request, env.R2_STORAGE, env.JWT_SECRET, { mutating: true });
	await enforceRateLimit(env.AUTH_LIMITER, request, 'passkey-register-verify');
	const body = await readPasskeyBody<{ label?: unknown; response: RegistrationResponseJSON }>(request);
	const result = await registrationVerify(env.R2_STORAGE, request, session, body, getCurrentTimestamp(), env.PASSKEY_RP_ID, env.JWT_SECRET);
	if (result.rotated) {
		// The first passkey switched the method on, which replaces the session: the page gets the new cookie and token
		return json(
			{ registered: true, credentialId: result.credentialId, security: result.rotated.security, csrfToken: result.rotated.csrfToken },
			200,
			{
				'Cache-Control': 'no-store',
				'Set-Cookie': result.rotated.cookie,
			},
		);
	}
	return json({ registered: true, credentialId: result.credentialId }, 200, { 'Cache-Control': 'no-store' });
}

// POST /api/auth/passkey/login/options - Starts a passkey sign-in with a one-time challenge
export async function handlePasskeyLoginOptions(request: Request, env: Env): Promise<Response> {
	assertSameOrigin(request);
	await enforceRateLimit(env.AUTH_LIMITER, request, 'passkey-login-options');
	const options = await assertionOptions(env.R2_STORAGE, request, 'login', null, getCurrentTimestamp(), env.PASSKEY_RP_ID);
	return json(options, 200, { 'Cache-Control': 'no-store' });
}

// POST /api/auth/passkey/login/verify - Starts an owner session when the passkey assertion is valid
export async function handlePasskeyLoginVerify(request: Request, env: Env): Promise<Response> {
	assertSameOrigin(request);
	await enforceRateLimit(env.AUTH_LIMITER, request, 'passkey-login-verify');
	const body = await readPasskeyBody<{ response: AuthenticationResponseJSON }>(request);
	const now = getCurrentTimestamp();
	const owner = await loginVerify(env.R2_STORAGE, request, body, now, env.PASSKEY_RP_ID);
	const issued = await issueOwnerSession(env.R2_STORAGE, env.JWT_SECRET, owner.authVersion, now);
	return json({ authenticated: true, csrfToken: issued.csrfToken }, 200, { 'Set-Cookie': issued.cookie });
}

// POST /api/auth/reauth/passkey/options - Signed-in owner re-confirms with a passkey
export async function handlePasskeyReauthOptions(request: Request, env: Env): Promise<Response> {
	const session = await requireOwner(request, env.R2_STORAGE, env.JWT_SECRET, { mutating: true });
	await enforceRateLimit(env.AUTH_LIMITER, request, 'passkey-reauth-options');
	const options = await assertionOptions(env.R2_STORAGE, request, 'reauth', session, getCurrentTimestamp(), env.PASSKEY_RP_ID);
	return json(options, 200, { 'Cache-Control': 'no-store' });
}

// POST /api/auth/reauth/passkey/verify - Opens the reauth window after a valid passkey assertion
export async function handlePasskeyReauthVerify(request: Request, env: Env): Promise<Response> {
	const session = await requireOwner(request, env.R2_STORAGE, env.JWT_SECRET, { mutating: true });
	await enforceRateLimit(env.AUTH_LIMITER, request, 'passkey-reauth-verify');
	const body = await readPasskeyBody<{ response: AuthenticationResponseJSON }>(request);
	await reauthVerify(env.R2_STORAGE, request, session, body, getCurrentTimestamp(), env.PASSKEY_RP_ID);
	return json({ reauthenticated: true }, 200, { 'Cache-Control': 'no-store' });
}
