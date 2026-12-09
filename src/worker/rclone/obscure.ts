/**
 * rclone-compatible password obscuring (fs/config/obscure): AES-256-CTR under rclone's
 * hardcoded key with a random 16-byte IV prepended, RawURL-base64 encoded. Obscuring hides
 * passwords from shoulder-surfing only — exactly as in rclone — so exports carry the same
 * warning rclone itself gives.
 */
import { fromBase64Url, toBase64Url } from '../auth/encoding';

const RCLONE_OBSCURE_KEY = new Uint8Array([
	0x9c, 0x93, 0x5b, 0x48, 0x73, 0x0a, 0x55, 0x4d, 0x6b, 0xfd, 0x7c, 0x63, 0xc8, 0x86, 0xa9, 0x2b, 0xd3, 0x90, 0x19, 0x8e, 0xb8, 0x12, 0x8a,
	0xfb, 0xf4, 0xde, 0x16, 0x2b, 0x8b, 0x95, 0xf6, 0x38,
]);

async function obscureKey(): Promise<CryptoKey> {
	return crypto.subtle.importKey('raw', RCLONE_OBSCURE_KEY, { name: 'AES-CTR', length: 256 }, false, ['encrypt', 'decrypt']);
}

/** Obscures a password the way `rclone obscure` does. */
export async function rcloneObscure(plain: string): Promise<string> {
	const iv = crypto.getRandomValues(new Uint8Array(16));
	const key = await obscureKey();
	const ciphertext = new Uint8Array(
		await crypto.subtle.encrypt({ name: 'AES-CTR', counter: iv, length: 128 }, key, new TextEncoder().encode(plain)),
	);
	const out = new Uint8Array(iv.length + ciphertext.length);
	out.set(iv, 0);
	out.set(ciphertext, iv.length);
	return toBase64Url(out);
}

/** Reveals a value obscured by rclone (or rcloneObscure); throws when malformed. */
export async function rcloneReveal(obscured: string): Promise<string> {
	const raw = fromBase64Url(obscured);
	if (raw.length < 16) throw new Error('input too short');
	const iv = raw.subarray(0, 16);
	const data = raw.subarray(16);
	const key = await obscureKey();
	const plain = await crypto.subtle.decrypt({ name: 'AES-CTR', counter: iv, length: 128 }, key, data);
	return new TextDecoder().decode(plain);
}
