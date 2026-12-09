import { describe, it, expect } from 'vitest';
import headersFile from '../../public/_headers?raw';
import tapdeployScript from '../../scripts/build-tapdeploy-zip.mjs?raw';
import serverMain from '../../server/main.ts?raw';
import wranglerConfig from '../../wrangler.jsonc?raw';
import { CONTENT_SECURITY_POLICY, STATIC_SECURITY_HEADERS } from '../../server/security-headers';

// Review 2026-12, item 5: the CSP is enforced, and every runtime (Cloudflare static assets, the TapDeploy bundle and
// the Node server) sends the same static-page headers.
describe('static security headers', () => {
	const rootBlock = headersFile.split(/\n(?=\S)/)[0];
	const declared = new Map(
		rootBlock
			.split('\n')
			.slice(1)
			.map((line) => line.trim())
			.filter(Boolean)
			.map((line) => [line.slice(0, line.indexOf(':')), line.slice(line.indexOf(':') + 1).trim()] as const),
	);

	it('public/_headers enforces the CSP (not report-only)', () => {
		expect(declared.get('Content-Security-Policy')).toBe(CONTENT_SECURITY_POLICY);
		expect(headersFile).not.toContain('Report-Only');
	});

	it('HTTPS is forced: HSTS is declared for every runtime', () => {
		expect(declared.get('Strict-Transport-Security')).toBe('max-age=31536000; includeSubDomains');
		expect(STATIC_SECURITY_HEADERS['Strict-Transport-Security']).toBe('max-age=31536000; includeSubDomains');
		expect(tapdeployScript).toContain("'Strict-Transport-Security':");
	});

	it('the Node server sends exactly what public/_headers declares for every page', () => {
		expect(Object.fromEntries(declared)).toEqual(STATIC_SECURITY_HEADERS);
	});

	it('the TapDeploy bundle enforces the same policy', () => {
		expect(tapdeployScript).toContain("'Content-Security-Policy':");
		expect(tapdeployScript).not.toContain('Report-Only');
		expect(tapdeployScript).toContain(JSON.stringify(CONTENT_SECURITY_POLICY).slice(1, -1));
	});
});

describe('rate-limit bindings', () => {
	const names = [...wranglerConfig.matchAll(/"name":\s*"([A-Z_]+_LIMITER)"/g)].map((match) => match[1]);

	it('every limiter in wrangler.jsonc also exists in the Node runtime', () => {
		expect(names).toContain('RETRIEVE_GLOBAL_LIMITER');
		for (const name of names) expect(serverMain).toContain(`${name}: new MemoryRateLimiter(`);
	});
});
