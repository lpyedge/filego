/**
 * Sign-in methods the owner can use. Each method is checked on its own; a method that is not enabled
 * (or not configured) never grants access, whatever the others say.
 */
import { dataRoot } from './keyring';
import { ApiError } from '../errors';
import { ensureOwner, retireInitialPassword, SetupState } from './bootstrap';
import { isUsable, loadOwner, mutateOwner, Method, OwnerConflictError, OwnerRecord } from './owner';
import { verifyPassword } from './password';
import { matchTotpStep, openSeed } from './totp';
import {
	clearFailures,
	clientTarget,
	ownerTarget,
	recordFailure,
	releaseAttempt,
	reserveAttempt,
	ThrottledMethod,
	ThrottleTarget,
} from './throttle';
import { issueOwnerSession, LoadedSession, markReauthenticated } from './sessions';
import { sha256Hex } from '../utils';

export interface AuthEnv {
	R2_STORAGE: R2Bucket;
	JWT_SECRET: string;
	JWT_SECRET_PREVIOUS?: string;
	BOOTSTRAP_ENABLED?: string;
	SETUP_ARMED?: string;
}

export interface MethodsStatus {
	// 'ready' once the owner exists; anything else says why sign-in is not available yet
	setup: SetupState;
	methods: Record<Method, { enabled: boolean }>;
}

// Only reveals whether a method is usable, never seeds, hashes or credential data. On a fresh installation this is also
// where the owner is created from the deployment's setup password (see bootstrap.ts), so the page that follows is the
// ordinary sign-in, not a second setup step.
export async function authMethods(env: AuthEnv): Promise<MethodsStatus> {
	let loaded = await loadOwner(env.R2_STORAGE);
	let setup: SetupState = 'ready';
	if (loaded === null) {
		setup = await ensureOwner(env);
		if (setup === 'ready') {
			loaded = await loadOwner(env.R2_STORAGE);
		}
	} else {
		// Finishes removing the one-time initial password after an owner password change, if that did not happen yet
		await retireInitialPassword(env);
	}
	const methods: Record<Method, { enabled: boolean }> = {
		password: { enabled: loaded ? isUsable(loaded.owner, 'password') : false },
		totp: { enabled: loaded ? isUsable(loaded.owner, 'totp') : false },
		passkey: { enabled: loaded ? isUsable(loaded.owner, 'passkey') : false },
	};
	return { setup, methods };
}

// Returns the owner the password was checked against, so callers use that same state
async function checkPassword(env: AuthEnv, password: string): Promise<OwnerRecord> {
	const loaded = await loadOwner(env.R2_STORAGE);
	if (!loaded) {
		throw new ApiError(401, 'AUTH_INVALID_CREDENTIALS', 'Invalid credentials');
	}
	const { owner } = loaded;
	if (!isUsable(owner, 'password') || owner.methods.password.hash === null) {
		throw new ApiError(403, 'AUTH_METHOD_DISABLED', 'Password sign-in is not enabled');
	}
	if (!(await verifyPassword(password, owner.methods.password.hash, await dataRoot(env)))) {
		throw new ApiError(401, 'AUTH_INVALID_CREDENTIALS', 'Invalid credentials');
	}
	return owner;
}

/**
 * Runs one credential attempt under both lockouts (auth/throttle.ts): refused while either the calling client or the
 * method as a whole is locked, a wrong credential counts as a failure on both, and a success clears both for this
 * method only. `client` is the caller's network (ratelimit.ts clientNetwork); without one only the owner level applies.
 */
async function guarded<T>(
	env: AuthEnv,
	method: ThrottledMethod,
	now: number,
	client: string | null,
	attempt: () => Promise<T>,
): Promise<T> {
	// The client is checked first: a client that is locked never takes a place in the owner's guess budget, so it
	// cannot keep the owner locked out of this method from everywhere else
	const targets: ThrottleTarget[] = [];
	if (client !== null) targets.push(clientTarget(method, await sha256Hex(`client:${client}`)));
	targets.push(ownerTarget(method));

	// A place in each guess budget is taken before anything is checked (see reserveAttempt), so parallel
	// guesses cannot all slip past a lock that has not been written yet
	const held: { target: ThrottleTarget; id: string }[] = [];
	try {
		for (const target of targets) {
			held.push({ target, id: await reserveAttempt(env.R2_STORAGE, target, now) });
		}
	} catch (error) {
		for (const { target, id } of held) await releaseAttempt(env.R2_STORAGE, target, id, now).catch(() => undefined);
		throw error;
	}

	try {
		const result = await attempt();
		for (const { target, id } of held) await clearFailures(env.R2_STORAGE, target, now, id);
		return result;
	} catch (error) {
		const wrongGuess = error instanceof ApiError && error.code === 'AUTH_INVALID_CREDENTIALS';
		for (const { target, id } of held) {
			if (wrongGuess) {
				await recordFailure(env.R2_STORAGE, target, now, id);
			} else {
				// Not a wrong guess (a storage fault, a disabled method): the place is given back, nothing is counted
				await releaseAttempt(env.R2_STORAGE, target, id, now).catch(() => undefined);
			}
		}
		throw error;
	}
}

// Signs the owner in with the password, starting a new session (new id, so no fixation)
export async function loginWithPassword(
	env: AuthEnv,
	password: string,
	now: number,
	client: string | null = null,
): Promise<{ sid: string; csrfToken: string; cookie: string }> {
	return guarded(env, 'password', now, client, async () => {
		const owner = await checkPassword(env, password);
		return issueOwnerSession(env.R2_STORAGE, env.JWT_SECRET, owner.authVersion, now);
	});
}

// Re-confirms the owner's password inside an existing session, opening the reauth window
export async function reauthWithPassword(
	env: AuthEnv,
	session: LoadedSession,
	password: string,
	now: number,
	client: string | null = null,
): Promise<void> {
	await guarded(env, 'password', now, client, async () => {
		await checkPassword(env, password);
		await markReauthenticated(env.R2_STORAGE, session.sid, now, 'password');
	});
}

// Raised inside the owner update when the code cannot be accepted any more
class TotpRejectedError extends Error {}

/**
 * Checks a TOTP code and records its time step, so the same step is never accepted twice. The
 * step is recorded with an owner CAS, so two requests carrying the same code cannot both succeed.
 */
async function consumeTotpCode(env: AuthEnv, code: string, now: number): Promise<OwnerRecord> {
	const loaded = await loadOwner(env.R2_STORAGE);
	if (!loaded) {
		throw new ApiError(401, 'AUTH_INVALID_CREDENTIALS', 'Invalid credentials');
	}
	const sealed = loaded.owner.methods.totp.encryptedSecret;
	if (!isUsable(loaded.owner, 'totp') || sealed === null) {
		throw new ApiError(403, 'AUTH_METHOD_DISABLED', 'Authenticator sign-in is not enabled');
	}
	const seed = await openSeed(sealed, await dataRoot(env));
	const step = await matchTotpStep(seed, code, now);
	if (step === null) {
		throw new ApiError(401, 'AUTH_INVALID_CREDENTIALS', 'Invalid credentials');
	}

	try {
		return await mutateOwner(env.R2_STORAGE, (latest) => {
			const totp = latest.methods.totp;
			// The seed or the method may have changed since it was read; the code is then not accepted
			if (!isUsable(latest, 'totp') || totp.encryptedSecret?.ct !== sealed.ct) {
				throw new TotpRejectedError();
			}
			if (totp.lastAcceptedStep !== null && step <= totp.lastAcceptedStep) {
				throw new TotpRejectedError();
			}
			return { ...latest, methods: { ...latest.methods, totp: { ...totp, lastAcceptedStep: step } } };
		});
	} catch (error) {
		if (error instanceof TotpRejectedError) {
			throw new ApiError(401, 'AUTH_INVALID_CREDENTIALS', 'Invalid credentials');
		}
		if (error instanceof OwnerConflictError) {
			throw new ApiError(409, 'CONFLICT', 'Sign-in is busy, try again');
		}
		throw error;
	}
}

// Signs the owner in with an authenticator code alone; the password is not needed
export async function loginWithTotp(
	env: AuthEnv,
	code: string,
	now: number,
	client: string | null = null,
): Promise<{ sid: string; csrfToken: string; cookie: string }> {
	return guarded(env, 'totp', now, client, async () => {
		const owner = await consumeTotpCode(env, code, now);
		return issueOwnerSession(env.R2_STORAGE, env.JWT_SECRET, owner.authVersion, now);
	});
}

// Re-confirms the owner with an authenticator code inside an existing session
export async function reauthWithTotp(
	env: AuthEnv,
	session: LoadedSession,
	code: string,
	now: number,
	client: string | null = null,
): Promise<void> {
	await guarded(env, 'totp', now, client, async () => {
		await consumeTotpCode(env, code, now);
		await markReauthenticated(env.R2_STORAGE, session.sid, now, 'totp');
	});
}
