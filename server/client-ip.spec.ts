import { describe, expect, it } from 'vitest';
import { clientAddress } from './client-ip';

// The Worker keys every per-client rate limit by CF-Connecting-IP. On Node that header comes from the client,
// so a forged one must never become the key (review 2026-12, item 1).
describe('clientAddress (Node rate-limit key)', () => {
	it('ignores a client-sent CF-Connecting-IP and uses the socket peer', () => {
		expect(clientAddress({ 'cf-connecting-ip': '10.0.0.99' }, '203.0.113.7', false)).toBe('203.0.113.7');
	});

	it('ignores X-Forwarded-For unless the deployment trusts its proxy', () => {
		expect(clientAddress({ 'x-forwarded-for': '198.51.100.1' }, '203.0.113.7', false)).toBe('203.0.113.7');
	});

	it('behind a trusted proxy, takes the entry the proxy appended (the last), not what the client claimed', () => {
		expect(clientAddress({ 'x-forwarded-for': '1.2.3.4, 198.51.100.1' }, '10.0.0.2', true)).toBe('198.51.100.1');
		expect(clientAddress({ 'x-forwarded-for': ['9.9.9.9', '198.51.100.1'] }, '10.0.0.2', true)).toBe('198.51.100.1');
	});

	it('falls back to the socket when the forwarded value is missing or not an address', () => {
		expect(clientAddress({}, '10.0.0.2', true)).toBe('10.0.0.2');
		expect(clientAddress({ 'x-forwarded-for': 'evil.example' }, '10.0.0.2', true)).toBe('10.0.0.2');
	});

	it('reports IPv4 peers of a dual-stack socket in IPv4 form', () => {
		expect(clientAddress({}, '::ffff:203.0.113.7', false)).toBe('203.0.113.7');
		expect(clientAddress({}, '2001:db8::1', false)).toBe('2001:db8::1');
	});

	it('never returns an empty key', () => {
		expect(clientAddress({}, undefined, false)).toBe('unknown');
	});
});
