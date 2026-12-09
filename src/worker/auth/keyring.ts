import { ApiError } from '../errors';
import { fromBase64Url, toBase64Url } from './encoding';

export const KEYRING_KEY = 'auth/keyring.json';
export interface KeyringEnv {
	R2_STORAGE: R2Bucket;
	JWT_SECRET: string;
	JWT_SECRET_PREVIOUS?: string;
}
interface KeyringRecord {
	version: 1;
	iv: string;
	wrapped: string;
	rotated: boolean;
}
const locked = () =>
	new ApiError(500, 'KEYRING_LOCKED', 'Cannot unlock the data key; restore the correct secret or follow the recovery instructions');
const aad = (rotated: boolean) => new TextEncoder().encode(`filego/v2/keyring/${rotated ? 'rotated' : 'initial'}`);
async function kek(secret: string): Promise<CryptoKey> {
	if (secret.length < 16) throw locked();
	const ikm = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), 'HKDF', false, ['deriveKey']);
	return crypto.subtle.deriveKey(
		{ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info: new TextEncoder().encode('filego/v2/kek') },
		ikm,
		{ name: 'AES-GCM', length: 256 },
		false,
		['encrypt', 'decrypt'],
	);
}
async function wrap(root: string, secret: string, rotated: boolean): Promise<KeyringRecord> {
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const ciphertext = await crypto.subtle.encrypt(
		{ name: 'AES-GCM', iv, additionalData: aad(rotated) },
		await kek(secret),
		new TextEncoder().encode(root),
	);
	return { version: 1, iv: toBase64Url(iv), wrapped: toBase64Url(new Uint8Array(ciphertext)), rotated };
}
async function unwrap(record: KeyringRecord, secret: string): Promise<string | null> {
	try {
		const root = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
			await crypto.subtle.decrypt(
				{ name: 'AES-GCM', iv: fromBase64Url(record.iv), additionalData: aad(record.rotated) },
				await kek(secret),
				fromBase64Url(record.wrapped),
			),
		);
		return root.length >= 16 ? root : null;
	} catch {
		return null;
	}
}
/** New installations generate an independent data key; rotation only rewraps it. */
export async function loadKeyring(env: KeyringEnv): Promise<{ root: string; rotated: boolean }> {
	if (typeof env.JWT_SECRET !== 'string' || env.JWT_SECRET.length < 16)
		throw new ApiError(500, 'AUTH_NOT_CONFIGURED', 'Sign-in is not configured');
	for (let attempt = 0; attempt < 4; attempt++) {
		const object = await env.R2_STORAGE.get(KEYRING_KEY);
		if (!object) {
			// Never guess which root encrypted existing records. Initialize before changing the secret.
			if (env.JWT_SECRET_PREVIOUS) throw locked();
			const root = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
			const record = await wrap(root, env.JWT_SECRET, false);
			if (
				await env.R2_STORAGE.put(KEYRING_KEY, JSON.stringify(record), {
					onlyIf: new Headers({ 'If-None-Match': '*' }),
					httpMetadata: { contentType: 'application/json' },
				})
			)
				return { root, rotated: false };
			continue;
		}
		let record: KeyringRecord;
		try {
			record = JSON.parse(await object.text()) as KeyringRecord;
			if (
				record.version !== 1 ||
				typeof record.iv !== 'string' ||
				typeof record.wrapped !== 'string' ||
				typeof record.rotated !== 'boolean'
			)
				throw locked();
		} catch {
			throw locked();
		}
		const root = await unwrap(record, env.JWT_SECRET);
		if (root !== null) return { root, rotated: record.rotated };
		if (!env.JWT_SECRET_PREVIOUS) throw locked();
		const oldRoot = await unwrap(record, env.JWT_SECRET_PREVIOUS);
		if (oldRoot === null) throw locked();
		const next = await wrap(oldRoot, env.JWT_SECRET, true);
		if (
			await env.R2_STORAGE.put(KEYRING_KEY, JSON.stringify(next), {
				onlyIf: { etagMatches: object.etag },
				httpMetadata: { contentType: 'application/json' },
			})
		)
			return { root: oldRoot, rotated: true };
	}
	throw new ApiError(409, 'CONFLICT', 'The keyring changed; retry');
}
export async function dataRoot(env: KeyringEnv): Promise<string> {
	return (await loadKeyring(env)).root;
}
