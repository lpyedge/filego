import { ApiError } from '../errors';
import type { Env } from '../types';
import { dataRoot } from '../auth/keyring';
import { providerCredentialsAesKey } from '../auth/keys';
import { fromBase64Url, toBase64Url } from '../auth/encoding';
import type { EncryptedSecret } from '../auth/owner';

export type StorageType = 'r2' | 's3' | 'webdav' | 'local' | 'rclone-rc';

export interface StorageConfigEntry {
	id: string;
	/** Only the server-side RC wizard can create these fields. */
	remoteName?: string;
	backendType?: string;
	name?: string;
	type: StorageType;
	endpoint?: string;
	region?: string;
	bucket?: string;
	/** An r2 provider on an extra bucket bound to the Worker under this name (src/worker/storage/r2-bindings.ts); unset: a prefix of the My Files bucket. */
	binding?: string;
	root?: string;
	/** Safe display label for an rclone gateway (for example "gdrive:backup"). */
	remote?: string;
	/** OAuth linking for an rclone remote (preset name, or custom endpoints). Never a secret. */
	readOnly?: boolean;
	pathStyle?: boolean;
	capabilities?: { nativeCopy?: boolean; nativeMove?: boolean; rangeRead?: boolean };
}

/** Inline credential field names accepted from the Owner; values stay server-side. */
export const CREDENTIAL_SUFFIXES = ['ACCESS_KEY_ID', 'SECRET_ACCESS_KEY', 'SESSION_TOKEN', 'USERNAME', 'PASSWORD', 'TOKEN'] as const;

/** Structural validation of inline credentials; null means valid. Values are bounded like request bodies. */
export function validateProviderCredentials(value: unknown): string | null {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) return 'The credentials are not valid';
	const input = value as Record<string, unknown>;
	const keys = Object.keys(input);
	if (keys.length > CREDENTIAL_SUFFIXES.length) return 'The credentials are not valid';
	for (const key of keys) {
		if (!(CREDENTIAL_SUFFIXES as readonly string[]).includes(key)) return 'The credentials are not valid';
		const field = input[key];
		if (typeof field !== 'string' || field === '' || new TextEncoder().encode(field).byteLength > 4096) {
			return 'The credentials are not valid';
		}
	}
	return null;
}

// The registry publishes definitions and encrypted credentials with one conditional write.
export const REGISTRY_KEY = 'storages/registry-v2.json';
export interface RegistryState {
	revision: number;
	entries: StorageConfigEntry[];
	secrets: Record<string, Record<string, string>>;
	etag: string | null;
}

function registryUnavailable(): ApiError {
	return new ApiError(503, 'STORAGE_UNAVAILABLE', 'The storage registry could not be read or committed safely');
}

async function readRegistryObject(env: Env, key: string): Promise<{ value: Record<string, unknown>; etag: string } | null> {
	try {
		const object = await env.R2_STORAGE.get(key);
		if (!object) return null;
		const value: unknown = await object.json();
		if (typeof value !== 'object' || !value || Array.isArray(value)) throw registryUnavailable();
		return { value: value as Record<string, unknown>, etag: object.etag };
	} catch {
		throw registryUnavailable();
	}
}

function registryEntries(value: unknown): StorageConfigEntry[] {
	if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'object' || !entry || Array.isArray(entry)))
		throw registryUnavailable();
	return value as StorageConfigEntry[];
}

export async function saveRegistry(env: Env, next: RegistryState): Promise<void> {
	const body = JSON.stringify({
		version: 2,
		revision: next.revision + 1,
		entries: next.entries,
		sealedCredentials: await sealSecrets(next.secrets, await dataRoot(env)),
	});
	const onlyIf = next.etag
		? new Headers({ 'If-Match': `"${next.etag.replace(/^W\//, '').replace(/^"(.*)"$/, '$1')}"` })
		: new Headers({ 'If-None-Match': '*' });
	let result;
	try {
		result = await env.R2_STORAGE.put(REGISTRY_KEY, body, { httpMetadata: { contentType: 'application/json' }, onlyIf });
	} catch {
		throw registryUnavailable();
	}
	if (!result) throw new ApiError(409, 'CONFLICT', 'The provider list changed; please try again');
}

export async function loadRegistry(env: Env): Promise<RegistryState> {
	for (let attempt = 0; attempt < 3; attempt++) {
		const current = await readRegistryObject(env, REGISTRY_KEY);
		if (current) {
			const v = current.value;
			// Registries written before the default flag was removed still carry
			// a defaultStorageId field; it is ignored, never required.
			if (v.version !== 2 || typeof v.revision !== 'number' || !Number.isSafeInteger(v.revision) || v.revision < 1 || !v.sealedCredentials)
				throw registryUnavailable();
			const state: RegistryState = {
				revision: v.revision,
				entries: registryEntries(v.entries),
				secrets: await openSecrets(v.sealedCredentials as EncryptedSecret, await dataRoot(env)),
				etag: current.etag,
			};
			return state;
		}
		// A fresh deployment starts with an empty registry: the Owner creates the
		// first provider explicitly, so no id is ever special.
		try {
			await saveRegistry(env, { revision: 0, entries: [], secrets: {}, etag: null });
		} catch (error) {
			if (!(error instanceof ApiError && error.code === 'CONFLICT')) throw error;
		}
	}
	throw registryUnavailable();
}

// Registry accessors for fixtures and internal consumers. Mutations that change several fields
// use one saveRegistry call.
export async function loadManagedProvidersState(env: Env) {
	const { entries, etag } = await loadRegistry(env);
	return { entries, etag };
}
export async function saveManagedProviders(env: Env, entries: StorageConfigEntry[], expectedEtag: string | null): Promise<void> {
	const state = await loadRegistry(env);
	if (state.etag !== expectedEtag) throw new ApiError(409, 'CONFLICT', 'The provider list changed');
	await saveRegistry(env, { ...state, entries });
}

// --- Owner-managed inline credentials -------------------------------------------
// Credential VALUES entered in the WebUI are sealed with AES-256-GCM under a dedicated
// JWT_SECRET-derived key and stored per storage id beside the definitions. Inline values
// win over deployment variables; listings and definitions never contain values.

async function sealSecrets(plain: Record<string, Record<string, string>>, root: string | undefined): Promise<EncryptedSecret> {
	const key = await providerCredentialsAesKey(root);
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const ciphertext = new Uint8Array(
		await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(JSON.stringify(plain))),
	);
	return { v: 1, iv: toBase64Url(iv), ct: toBase64Url(ciphertext) };
}

async function openSecrets(sealed: EncryptedSecret, root: string | undefined): Promise<Record<string, Record<string, string>>> {
	const key = await providerCredentialsAesKey(root);
	try {
		const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromBase64Url(sealed.iv) }, key, fromBase64Url(sealed.ct));
		const value = JSON.parse(new TextDecoder().decode(plain)) as unknown;
		if (
			sealed.v !== 1 ||
			typeof value !== 'object' ||
			value === null ||
			Array.isArray(value) ||
			Object.values(value).some((fields) => validateProviderCredentials(fields) !== null)
		)
			throw new Error('bad shape');
		return Object.assign(Object.create(null) as Record<string, Record<string, string>>, value);
	} catch {
		throw registryUnavailable();
	}
}

/** Registry secret accessors; callers get one snapshot, never cached secrets. */
export async function loadProviderSecretsState(env: Env) {
	const { secrets, etag } = await loadRegistry(env);
	return { secrets, etag };
}
export async function saveProviderSecrets(
	env: Env,
	secrets: Record<string, Record<string, string>>,
	expectedEtag: string | null,
): Promise<void> {
	const state = await loadRegistry(env);
	if (state.etag !== expectedEtag) throw new ApiError(409, 'CONFLICT', 'The provider list changed');
	await saveRegistry(env, { ...state, secrets });
}
