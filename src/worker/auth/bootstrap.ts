/**
 * First setup. The Worker generates the first owner password: 32 random bytes, base64url, stored once in a private R2
 * object (auth/initial-owner-password.txt, create-only). The owner record keeps only its keyed hash, and no person
 * types a password. The generated path runs only when the deployer has armed setup (SETUP_ARMED, set by
 * scripts/deploy-core.mjs after the bucket was proven private), so an unauthenticated request cannot make a credential
 * on an unchecked bucket.
 *
 * Setup is claimed in this order:
 *   1. the credential is made (create-only); if another request made it first, that one is used
 *   2. the marker is written with If-None-Match, so only one request can ever claim setup
 *   3. the owner record is created with If-None-Match
 * A stopped attempt is finished with the same credential on the next request. If step 3 fails the marker stays and
 * setup never reopens by itself: the deployer clears the marker with scripts/recover-bootstrap.mjs (docs/RECOVERY.md).
 * An existing owner always closes setup for good; nothing here can change or replace it.
 */
import { dataRoot } from './keyring';
import { toBase64Url } from './encoding';
import { buildFirstOwner, loadOwner, mutateOwner, OWNER_KEY, storeFirstOwner } from './owner';
import { hashPassword, verifyPassword } from './password';
import { passwordProblem } from './password-policy';

export const BOOTSTRAP_MARKER_KEY = 'auth/bootstrap-marker';
export const INITIAL_PASSWORD_KEY = 'auth/initial-owner-password.txt';

export interface BootstrapEnv {
	R2_STORAGE: R2Bucket;
	// Optional kill switch: only the exact value "false" turns automatic setup off
	BOOTSTRAP_ENABLED?: string;
	// Set by the deployer only after the bucket was proven private: the exact value "yes" arms generated setup
	SETUP_ARMED?: string;
	// Optional owner password supplied by the deployment (e.g. a TapDeploy secret input).
	// Used only on first setup instead of generating one; never written to R2.
	OWNER_SETUP_PASSWORD?: string;
	// Signing secret that wraps the independent data key
	JWT_SECRET: string;
	JWT_SECRET_PREVIOUS?: string;
}

/**
 * ready              an owner exists; sign-in works
 * initializing       another request is creating the owner right now; try again in a moment
 * password-missing   no owner, and the deployment has no usable setup password
 * recovery-required  setup was claimed earlier but never finished; the deployer must recover it
 * failed             setup could not be completed this time; nothing was claimed, try again
 */
export type SetupState = 'ready' | 'initializing' | 'password-missing' | 'recovery-required' | 'failed';

// A claim younger than this is another request still working; older means it stopped halfway
const CLAIM_IN_PROGRESS_SECONDS = 60;

export function setupArmed(env: Pick<BootstrapEnv, 'BOOTSTRAP_ENABLED' | 'SETUP_ARMED'>): boolean {
	return env.SETUP_ARMED === 'yes' && env.BOOTSTRAP_ENABLED !== 'false';
}

/** The stored credential, or a new one made now. Create-only: a request that loses the race reads the winner's copy. */
export async function initialPassword(bucket: R2Bucket): Promise<string> {
	const existing = await bucket.get(INITIAL_PASSWORD_KEY);
	if (existing) return existing.text();
	const password = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
	const stored = await bucket.put(INITIAL_PASSWORD_KEY, password, {
		httpMetadata: { contentType: 'text/plain; charset=utf-8' },
		onlyIf: new Headers({ 'If-None-Match': '*' }),
	});
	if (stored !== null) return password;
	const winner = await bucket.get(INITIAL_PASSWORD_KEY);
	if (!winner) throw new Error('the initial password was not readable after another request stored it');
	return winner.text();
}

/**
 * Removes the initial credential once the owner password has been changed (it no longer signs in). Only that one
 * exact object is deleted. A failed delete is retried by the next call, so cleanup is never lost. Sign-in is never
 * blocked by this: errors are logged by name only and the credential stays until a later call succeeds.
 */
export async function retireInitialPassword(env: Pick<BootstrapEnv, 'R2_STORAGE' | 'JWT_SECRET' | 'JWT_SECRET_PREVIOUS'>): Promise<void> {
	try {
		if (!(await env.R2_STORAGE.head(INITIAL_PASSWORD_KEY))) return;
		const loaded = await loadOwner(env.R2_STORAGE);
		const credential = await env.R2_STORAGE.get(INITIAL_PASSWORD_KEY);
		if (!loaded || !credential) return;
		// With no password hash configured, the initial credential cannot sign in and is removed too
		const hash = loaded.owner.methods.password.hash;
		const stillValid = hash !== null && (await verifyPassword(await credential.text(), hash, await dataRoot(env)));
		if (!stillValid) await env.R2_STORAGE.delete(INITIAL_PASSWORD_KEY);
	} catch (error) {
		console.error('Removing the initial password is pending:', error instanceof Error ? error.name : 'error');
	}
}

export async function ensureOwner(env: BootstrapEnv, now: number = Math.floor(Date.now() / 1000)): Promise<SetupState> {
	if (await env.R2_STORAGE.head(OWNER_KEY)) {
		await retireInitialPassword(env);
		return 'ready';
	}

	const marker = await env.R2_STORAGE.head(BOOTSTRAP_MARKER_KEY);
	if (marker) {
		// Claimed, no owner: either a request is finishing right now, or it stopped and needs the deployer
		return now - Math.floor(marker.uploaded.getTime() / 1000) < CLAIM_IN_PROGRESS_SECONDS ? 'initializing' : 'recovery-required';
	}
	if (!setupArmed(env)) return 'password-missing';

	// A deployer-supplied password wins over the generated one: the owner typed it at install,
	// so there is nothing to reveal and no private object is written for it. A value that fails
	// the password policy is refused loudly and a password is generated instead: silently
	// accepting a weak chosen password would be worse than ignoring the choice.
	const supplied = typeof env.OWNER_SETUP_PASSWORD === 'string' && env.OWNER_SETUP_PASSWORD.length > 0 ? env.OWNER_SETUP_PASSWORD : null;
	let setupPassword = supplied;
	if (setupPassword !== null && passwordProblem(setupPassword) !== null) {
		console.error(
			'Ignoring OWNER_SETUP_PASSWORD: it does not meet the password policy (8+ characters with letters and digits); generating one instead.',
		);
		setupPassword = null;
	}

	try {
		const password = setupPassword ?? (await initialPassword(env.R2_STORAGE));
		const owner = await buildFirstOwner(password, await dataRoot(env));
		const claimed = await env.R2_STORAGE.put(BOOTSTRAP_MARKER_KEY, new Date(now * 1000).toISOString(), {
			onlyIf: new Headers({ 'If-None-Match': '*' }),
		});
		if (claimed === null) return 'initializing';
		await storeFirstOwner(env.R2_STORAGE, owner);
		return 'ready';
	} catch (error) {
		console.error('Automatic first setup did not complete:', error instanceof Error ? error.name : 'error');
		return 'failed';
	}
}

/**
 * Reset by deployment: sets the Owner password to `password` and force-enables password sign-in, whatever the Owner
 * changed before. Used by the Node runtime when a password is passed at start (a start with only the password is a
 * reset). A no-op when the password is already the current one and enabled, so a routine restart does not sign anyone
 * out; otherwise authVersion is bumped, which ends every existing session. Without an Owner nothing is done here: first
 * setup uses the same password. Returns what happened.
 */
export async function resetOwnerPassword(
	env: Pick<BootstrapEnv, 'R2_STORAGE' | 'JWT_SECRET' | 'JWT_SECRET_PREVIOUS'>,
	password: string,
): Promise<'no-owner' | 'unchanged' | 'reset' | 'rejected'> {
	if (passwordProblem(password) !== null) return 'rejected';
	const loaded = await loadOwner(env.R2_STORAGE);
	if (!loaded) return 'no-owner';
	const root = await dataRoot(env);
	const current = loaded.owner.methods.password;
	if (current.enabled && current.hash !== null && (await verifyPassword(password, current.hash, root))) return 'unchanged';
	const hash = await hashPassword(password, root);
	await mutateOwner(env.R2_STORAGE, (owner) => ({
		...owner,
		authVersion: owner.authVersion + 1,
		methods: { ...owner.methods, password: { enabled: true, hash } },
	}));
	await retireInitialPassword(env);
	return 'reset';
}
