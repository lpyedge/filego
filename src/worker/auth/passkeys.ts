/**
 * Passkeys (WebAuthn) for the owner. Only the public key and a signature counter are stored; the private
 * key never leaves the authenticator. Options are one-time challenges (auth/challenges.ts), and the
 * relying party is the origin of the request itself, so no other origin can be used.
 */
import {
	generateAuthenticationOptions,
	generateRegistrationOptions,
	verifyAuthenticationResponse,
	verifyRegistrationResponse,
} from '@simplewebauthn/server';
import type { AuthenticationResponseJSON, AuthenticatorTransport, RegistrationResponseJSON } from '@simplewebauthn/server';
import { ApiError } from '../errors';
import { fromBase64Url, toBase64Url } from './encoding';
import { CHALLENGE_SECONDS, consumeChallenge, storeChallenge } from './challenges';
import { clampLabel, isUsable, loadOwner, mutateOwner, OwnerConflictError, OwnerRecord, PasskeyCredential } from './owner';
import { rotate, Rotated } from './security';
import { assertRecentReauth, LoadedSession, markReauthenticated } from './sessions';
import { describeFailure, sha256Hex } from '../utils';

export const RP_NAME = 'FileGo';
const OWNER_USER_NAME = 'owner';
// One owner, so one stable user handle
const OWNER_USER_ID = new Uint8Array(new TextEncoder().encode('filego-owner'));

class CredentialExistsError extends Error {}
class CredentialGoneError extends Error {}

/**
 * The relying party is the origin the request arrived on. When PASSKEY_RP_ID is set, it is the only
 * domain allowed: a request on any other hostname is refused, so passkeys cannot be split across hosts.
 */
export function relyingParty(request: Request, pinnedRpId?: string): { rpID: string; origin: string } {
	const url = new URL(request.url);
	if (pinnedRpId && url.hostname !== pinnedRpId) {
		throw new ApiError(403, 'PASSKEY_DOMAIN_MISMATCH', 'Passkeys are only available on the configured domain');
	}
	return { rpID: pinnedRpId || url.hostname, origin: url.origin };
}

function failed(message = 'Passkey could not be verified'): ApiError {
	return new ApiError(400, 'PASSKEY_VERIFY_FAILED', message);
}

function invalidSignIn(): ApiError {
	return new ApiError(401, 'AUTH_INVALID_CREDENTIALS', 'Invalid credentials');
}

function credentialDescriptors(owner: OwnerRecord) {
	return owner.methods.passkey.credentials.map((credential) => ({
		id: credential.id,
		transports: credential.transports as AuthenticatorTransport[],
	}));
}

async function loadOwnerOrThrow(bucket: R2Bucket, failure: () => ApiError): Promise<OwnerRecord> {
	const loaded = await loadOwner(bucket);
	if (!loaded) {
		throw failure();
	}
	return loaded.owner;
}

// --- Registration (signed-in owner, recent password/TOTP/passkey re-entry required) ---

export async function registrationOptions(bucket: R2Bucket, request: Request, session: LoadedSession, now: number, pinnedRpId?: string) {
	assertRecentReauth(session, now);
	const owner = await loadOwnerOrThrow(bucket, () => new ApiError(401, 'AUTH_REQUIRED', 'Sign in required'));
	const { rpID } = relyingParty(request, pinnedRpId);
	const options = await generateRegistrationOptions({
		rpName: RP_NAME,
		rpID,
		userName: OWNER_USER_NAME,
		userID: OWNER_USER_ID,
		attestationType: 'none',
		excludeCredentials: credentialDescriptors(owner),
		authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
		timeout: CHALLENGE_SECONDS * 1000,
	});
	await storeChallenge(bucket, options.challenge, 'register', await sha256Hex(session.sid), now);
	return options;
}

export async function registrationVerify(
	bucket: R2Bucket,
	request: Request,
	session: LoadedSession,
	body: { challenge: string; response: RegistrationResponseJSON; label?: unknown },
	now: number,
	pinnedRpId?: string,
	jwtSecret?: string,
): Promise<{ credentialId: string; rotated: Rotated | null }> {
	assertRecentReauth(session, now);
	await consumeChallenge(bucket, body.challenge, 'register', await sha256Hex(session.sid), now);

	const { rpID, origin } = relyingParty(request, pinnedRpId);
	const verification = await verifyRegistrationResponse({
		response: body.response,
		expectedChallenge: body.challenge,
		expectedOrigin: origin,
		expectedRPID: rpID,
		requireUserVerification: true,
	}).catch((error: unknown) => {
		// The client only gets the generic failure; the reason stays in the server log for diagnosis.
		console.warn(`passkey registration rejected for rpID ${rpID}: ${describeFailure(error)}`);
		return null;
	});
	if (!verification?.verified || !verification.registrationInfo) {
		throw failed();
	}

	const info = verification.registrationInfo.credential;
	const credential: PasskeyCredential = {
		id: info.id,
		publicKey: toBase64Url(info.publicKey),
		counter: info.counter,
		label: clampLabel(body.label),
		createdAt: now,
		lastUsedAt: null,
		transports: info.transports ?? [],
	};
	let firstPasskey = false;
	let written: OwnerRecord;
	try {
		// The first passkey switches the method on in the same change (it was just proved to work). A method the owner
		// switched off on purpose stays off when another passkey is added, and then nothing about sign-in changes.
		written = await mutateOwner(bucket, (owner) => {
			firstPasskey = owner.methods.passkey.credentials.length === 0;
			// Checked in the same swap as the write: a session from before a password reset must not add a passkey
			if (owner.authVersion !== session.record.ownerAuthVersion) {
				throw new ApiError(401, 'AUTH_INVALID', 'Sign in required');
			}
			if (owner.methods.passkey.credentials.some((existing) => existing.id === credential.id)) {
				throw new CredentialExistsError();
			}
			const passkey = { ...owner.methods.passkey, credentials: [...owner.methods.passkey.credentials, credential] };
			if (firstPasskey) {
				// A change in how the owner signs in: every other session ends and this one is replaced below
				return { ...owner, authVersion: owner.authVersion + 1, methods: { ...owner.methods, passkey: { ...passkey, enabled: true } } };
			}
			return { ...owner, methods: { ...owner.methods, passkey } };
		});
	} catch (error) {
		if (error instanceof CredentialExistsError) {
			throw new ApiError(409, 'PASSKEY_ALREADY_REGISTERED', 'This passkey is already registered');
		}
		if (error instanceof OwnerConflictError) {
			throw new ApiError(409, 'CONFLICT', 'Owner settings changed, try again');
		}
		throw error;
	}
	// Only a change that bumped authVersion replaces the session; the caller stays signed in with the new cookie
	if (!firstPasskey) return { credentialId: credential.id, rotated: null };
	if (!jwtSecret) throw new Error('A secret is needed to replace the session');
	return { credentialId: credential.id, rotated: await rotate({ R2_STORAGE: bucket, JWT_SECRET: jwtSecret }, session, written, now) };
}

// --- Sign-in and re-entry with an existing passkey ---

type AssertionPurpose = 'login' | 'reauth';

// Sign-in and re-entry need the passkey switched on
const allowed = (owner: OwnerRecord) => isUsable(owner, 'passkey');

export async function assertionOptions(
	bucket: R2Bucket,
	request: Request,
	purpose: AssertionPurpose,
	session: LoadedSession | null,
	now: number,
	pinnedRpId?: string,
) {
	const owner = await loadOwnerOrThrow(bucket, invalidSignIn);
	if (!allowed(owner)) {
		throw new ApiError(403, 'AUTH_METHOD_DISABLED', 'Passkey sign-in is not enabled');
	}
	const { rpID } = relyingParty(request, pinnedRpId);
	const options = await generateAuthenticationOptions({
		rpID,
		allowCredentials: credentialDescriptors(owner),
		userVerification: 'required',
		timeout: CHALLENGE_SECONDS * 1000,
	});
	const sessionHash = session ? await sha256Hex(session.sid) : null;
	await storeChallenge(bucket, options.challenge, purpose, sessionHash, now);
	return options;
}

// Verifies the assertion against the stored credential and advances its counter. Returns the owner
// as it was when the assertion was accepted.
async function verifyAssertion(
	bucket: R2Bucket,
	request: Request,
	purpose: AssertionPurpose,
	session: LoadedSession | null,
	body: { challenge: string; response: AuthenticationResponseJSON },
	now: number,
	pinnedRpId?: string,
): Promise<OwnerRecord> {
	const sessionHash = session ? await sha256Hex(session.sid) : null;
	await consumeChallenge(bucket, body.challenge, purpose, sessionHash, now);

	const owner = await loadOwnerOrThrow(bucket, invalidSignIn);
	const stored = owner.methods.passkey.credentials.find((credential) => credential.id === body.response?.id);
	if (!stored || !allowed(owner)) {
		throw invalidSignIn();
	}

	const { rpID, origin } = relyingParty(request, pinnedRpId);
	const verification = await verifyAuthenticationResponse({
		response: body.response,
		expectedChallenge: body.challenge,
		expectedOrigin: origin,
		expectedRPID: rpID,
		requireUserVerification: true,
		credential: {
			id: stored.id,
			publicKey: new Uint8Array(fromBase64Url(stored.publicKey)),
			counter: stored.counter,
			transports: stored.transports as AuthenticatorTransport[],
		},
	}).catch((error: unknown) => {
		// The client only gets the generic failure; the reason stays in the server log for diagnosis.
		console.warn(`passkey assertion rejected for rpID ${rpID}: ${describeFailure(error)}`);
		return null;
	});
	if (!verification?.verified) {
		throw invalidSignIn();
	}

	const newCounter = verification.authenticationInfo.newCounter;
	const credentialId = stored.id;
	try {
		return await mutateOwner(bucket, (latest) => {
			const current = latest.methods.passkey.credentials.find((credential) => credential.id === credentialId);
			if (!current || !allowed(latest)) {
				throw new CredentialGoneError();
			}
			// The signature was checked against `stored`. If the key was replaced, or another sign-in moved the
			// counter on in the meantime, this assertion is stale and must not overwrite the newer state.
			// Authenticators that always report 0 (some synced passkeys) have no counter to compare.
			const countsUp = newCounter !== 0 || current.counter !== 0;
			if (current.publicKey !== stored.publicKey || (countsUp && newCounter <= current.counter)) {
				throw new CredentialGoneError();
			}
			const credentials = latest.methods.passkey.credentials.map((credential) =>
				credential.id === credentialId ? { ...credential, counter: newCounter, lastUsedAt: now } : credential,
			);
			return { ...latest, methods: { ...latest.methods, passkey: { ...latest.methods.passkey, credentials } } };
		});
	} catch (error) {
		if (error instanceof CredentialGoneError) {
			throw invalidSignIn();
		}
		if (error instanceof OwnerConflictError) {
			throw new ApiError(409, 'CONFLICT', 'Sign-in is busy, try again');
		}
		throw error;
	}
}

export async function loginVerify(
	bucket: R2Bucket,
	request: Request,
	body: { challenge: string; response: AuthenticationResponseJSON },
	now: number,
	pinnedRpId?: string,
) {
	return verifyAssertion(bucket, request, 'login', null, body, now, pinnedRpId);
}

export async function reauthVerify(
	bucket: R2Bucket,
	request: Request,
	session: LoadedSession,
	body: { challenge: string; response: AuthenticationResponseJSON },
	now: number,
	pinnedRpId?: string,
): Promise<void> {
	await verifyAssertion(bucket, request, 'reauth', session, body, now, pinnedRpId);
	await markReauthenticated(bucket, session.sid, now, 'passkey');
}
