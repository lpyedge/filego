import { describe, it, expect } from 'vitest';
import deployment from '../../DEPLOYMENT.md?raw';
import deploymentZh from '../../DEPLOYMENT.zh-Hant.md?raw';
import deploymentJa from '../../DEPLOYMENT.ja.md?raw';

describe('recovery documentation', () => {
	const guides = [deployment, deploymentZh, deploymentJa];

	it('documents the same recovery commands and safety boundaries in each language', () => {
		for (const text of guides) {
			expect(text).toContain('node scripts/recover-bootstrap.mjs --bucket filego');
			expect(text).toContain('auth/initial-owner-password.txt');
			expect(text).toContain('auth/owner.json');
			expect(text).toContain('auth/keyring.json');
			expect(text).toContain('SETUP_ARMED');
			expect(text).toContain('HMAC-SHA256-KEYED-V1');
			expect(text).toContain('wrangler r2 object delete');
			expect(text).not.toMatch(/reset-owner-password\.mjs --bucket/);
		}
	});

	it('explains that Workers passwords cannot be reset offline using R2 alone', () => {
		expect(deployment).toContain('password cannot be reset offline');
		expect(deploymentZh).toContain('不能離線重設密碼');
		expect(deploymentJa).toContain('パスワードをオフラインでリセットできません');
	});
});
