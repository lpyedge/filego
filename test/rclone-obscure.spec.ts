import { describe, expect, it } from 'vitest';
import { rcloneObscure, rcloneReveal } from '../src/worker/rclone/obscure';

/**
 * The RC setup wizard relies on this to store provider secrets the way real
 * rclone does. A single wrong byte in the key (or a mode/padding mismatch) still
 * round-trips locally but is unreadable to rclone itself, which breaks every
 * password-authenticated remote at verify time — so these vectors were produced by
 * `rclone obscure` itself and must keep decrypting to the original text.
 */
const CLI_VECTORS: Array<[cipher: string, plain: string]> = [
	['J24DtCqPAXT71ZEXLQemyZqZta6oPT3YjQvy', 'hello-world'],
	['E99s6dPfPdrUGWhn7boK1aDm3ALOZpdgMcIcfvuTWQC7Ig3zbbMdX8kgLwY', 'p@ss:w0rd/with special+chars'],
];

describe('rclone-compatible password obscuring', () => {
	it('reveals secrets obscured by the real rclone CLI', async () => {
		for (const [cipher, plain] of CLI_VECTORS) {
			await expect(rcloneReveal(cipher)).resolves.toBe(plain);
		}
	});

	it('round-trips through its own seal', async () => {
		const sealed = await rcloneObscure('sftptestpass0123456789');
		expect(typeof sealed).toBe('string');
		expect(sealed.length).toBeGreaterThan(16);
		await expect(rcloneReveal(sealed)).resolves.toBe('sftptestpass0123456789');
	});
});
