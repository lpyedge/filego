import { dataRoot } from '../src/worker/auth/keyring';
import { env } from 'cloudflare:test';
import { describe, it, expect, beforeEach } from 'vitest';
import { resetStorage, testFetch, TEST_ORIGIN, TEST_OWNER_PASSWORD } from './utils/test-setup';
import { createOwnerOnce, mutateOwner } from '../src/worker/auth/owner';
import { loginWithPassword, loginWithTotp } from '../src/worker/auth/login';
import { sealSeed, totpCodeAt } from '../src/worker/auth/totp';
import {
	CLIENT_FAILURE_LIMIT,
	CLIENT_POLICY,
	CLIENT_THROTTLE_PREFIX,
	cleanupClientThrottles,
	FAILURE_LIMIT,
	throttleKey,
} from '../src/worker/auth/throttle';
import { clientNetwork } from '../src/worker/ratelimit';
import { ApiError } from '../src/worker/errors';

/**
 * Review 2026-12, item 2: TOTP stays an independent sign-in method, and a client that keeps guessing is locked out
 * on its own (per IPv4 address or IPv6 /64), with a cooldown that grows to a day. The owner-level lock stays as it was.
 */
const bucket = () => env.R2_STORAGE;
const NOW = 1_800_000_000;
const SEED = new Uint8Array(20).map((_, index) => 90 + index);
const WRONG_SEED = new Uint8Array(20).fill(0x77);
const ATTACKER = '203.0.113.50';
const OWNER_IP = '198.51.100.20';

async function failureOf(promise: Promise<unknown>): Promise<ApiError> {
	const outcome = await promise.then(
		() => null,
		(caught: unknown) => caught,
	);
	expect(outcome).toBeInstanceOf(ApiError);
	return outcome as ApiError;
}

async function wrongCode(at: number): Promise<string> {
	return totpCodeAt(WRONG_SEED, at);
}

describe('clientNetwork', () => {
	it('keeps an IPv4 address as it is', () => {
		expect(clientNetwork('203.0.113.7')).toBe('203.0.113.7');
	});

	it('counts every IPv6 address of one /64 as the same client, however it is written', () => {
		const a = clientNetwork('2001:db8:aa:bb::1');
		expect(a).toBe('2001:0db8:00aa:00bb::/64');
		expect(clientNetwork('2001:DB8:AA:BB:ffff:ffff:ffff:fffe')).toBe(a);
		expect(clientNetwork('2001:0db8:00aa:00bb:0:0:0:9')).toBe(a);
		expect(clientNetwork('2001:db8:aa:bc::1')).not.toBe(a);
		expect(clientNetwork('::1')).toBe('0000:0000:0000:0000::/64');
		expect(clientNetwork('fe80::1%eth0')).toBe('fe80:0000:0000:0000::/64');
	});

	it('reads IPv4 written as IPv6 as the IPv4 client', () => {
		expect(clientNetwork('::ffff:203.0.113.7')).toBe('203.0.113.7');
	});

	it('never returns an empty key, and leaves junk as it is', () => {
		expect(clientNetwork(null)).toBe('unknown');
		expect(clientNetwork('')).toBe('unknown');
		expect(clientNetwork('1:2:3')).toBe('1:2:3');
		expect(clientNetwork('1::2::3')).toBe('1::2::3');
	});
});

describe('per-client sign-in lockout', () => {
	beforeEach(async () => {
		await resetStorage();
		await createOwnerOnce(bucket(), TEST_OWNER_PASSWORD, await dataRoot(env));
		const sealed = await sealSeed(SEED, await dataRoot(env));
		await mutateOwner(bucket(), (owner) => ({
			...owner,
			methods: { ...owner.methods, totp: { enabled: true, encryptedSecret: sealed, lastAcceptedStep: null } },
		}));
	});

	it('stays below the owner-level limit, so one client is stopped first', () => {
		expect(CLIENT_FAILURE_LIMIT).toBeLessThan(FAILURE_LIMIT);
	});

	it('locks a guessing client out, even with the right code, while the owner signs in from elsewhere', async () => {
		for (let i = 0; i < CLIENT_FAILURE_LIMIT; i++) {
			expect((await failureOf(loginWithTotp(env, await wrongCode(NOW + i), NOW + i, ATTACKER))).status).toBe(401);
		}
		const locked = await failureOf(loginWithTotp(env, await totpCodeAt(SEED, NOW + 10), NOW + 10, ATTACKER));
		expect(locked.status).toBe(429);
		expect(locked.code).toBe('AUTH_TEMPORARILY_LOCKED');
		expect(Number(locked.headers?.['Retry-After'])).toBeGreaterThan(0);

		// The method itself is not locked: the owner from another network gets in
		await expect(loginWithTotp(env, await totpCodeAt(SEED, NOW + 10), NOW + 10, OWNER_IP)).resolves.toMatchObject({
			csrfToken: expect.any(String),
		});
	});

	it('treats the whole IPv6 /64 as one client', async () => {
		for (let i = 0; i < CLIENT_FAILURE_LIMIT; i++) {
			await failureOf(loginWithTotp(env, await wrongCode(NOW + i), NOW + i, clientNetwork(`2001:db8:1:2::${i + 1}`)));
		}
		const refused = await failureOf(loginWithTotp(env, await wrongCode(NOW + 10), NOW + 10, clientNetwork('2001:db8:1:2:dead::beef')));
		expect(refused.status).toBe(429);
	});

	it('counts password and authenticator separately for a client', async () => {
		for (let i = 0; i < CLIENT_FAILURE_LIMIT; i++) {
			await failureOf(loginWithTotp(env, await wrongCode(NOW + i), NOW + i, ATTACKER));
		}
		await expect(loginWithPassword(env, TEST_OWNER_PASSWORD, NOW + 10, ATTACKER)).resolves.toBeDefined();
	});

	it('applies to the password too', async () => {
		for (let i = 0; i < CLIENT_FAILURE_LIMIT; i++) {
			expect((await failureOf(loginWithPassword(env, 'wrong-password-1', NOW + i, ATTACKER))).status).toBe(401);
		}
		expect((await failureOf(loginWithPassword(env, TEST_OWNER_PASSWORD, NOW + 10, ATTACKER))).status).toBe(429);
		await expect(loginWithPassword(env, TEST_OWNER_PASSWORD, NOW + 10, OWNER_IP)).resolves.toBeDefined();
	});

	it('grows the cooldown for a client that comes back', async () => {
		let now = NOW;
		const lockFor = async (): Promise<number> => {
			for (let i = 0; i < CLIENT_FAILURE_LIMIT; i++) {
				now += 1;
				await failureOf(loginWithTotp(env, await wrongCode(now), now, ATTACKER));
			}
			now += 1;
			const locked = await failureOf(loginWithTotp(env, await wrongCode(now), now, ATTACKER));
			expect(locked.status).toBe(429);
			const wait = Number(locked.headers?.['Retry-After']);
			now += wait;
			return wait;
		};
		const first = await lockFor();
		const second = await lockFor();
		expect(first).toBeGreaterThanOrEqual(CLIENT_POLICY.baseCooldownSeconds - 5);
		expect(second).toBeGreaterThan(first);
	});

	it('a success from a client clears that client', async () => {
		for (let i = 0; i < CLIENT_FAILURE_LIMIT - 1; i++) {
			await failureOf(loginWithTotp(env, await wrongCode(NOW + i), NOW + i, ATTACKER));
		}
		await loginWithTotp(env, await totpCodeAt(SEED, NOW + 30), NOW + 30, ATTACKER);
		// Three more wrong codes would have locked it without the reset
		for (let i = 0; i < CLIENT_FAILURE_LIMIT - 1; i++) {
			expect((await failureOf(loginWithTotp(env, await wrongCode(NOW + 40 + i), NOW + 40 + i, ATTACKER))).status).toBe(401);
		}
	});

	it('cuts one client to a handful of guesses a day and never locks the owner out from it', async () => {
		let now = NOW;
		const end = NOW + 24 * 60 * 60;
		let checked = 0;
		while (now < end) {
			try {
				await loginWithTotp(env, await wrongCode(now), now, ATTACKER);
			} catch (error) {
				if (!(error instanceof ApiError)) throw error;
				if (error.status === 401) {
					checked++;
					now += 1;
					continue;
				}
				expect(error.status).toBe(429);
				now += Math.max(1, Number(error.headers?.['Retry-After'] ?? '1'));
			}
		}
		// Before this change one client could have 495 codes checked in 24 hours
		expect(checked).toBeLessThanOrEqual(32);
		const ownerRecord = await bucket().get(throttleKey('totp'));
		const owner = ownerRecord ? (JSON.parse(await ownerRecord.text()) as { blockedUntil: number | null }) : null;
		expect(owner?.blockedUntil ?? null).toBeNull();
	}, 120_000);

	it('the HTTP endpoint counts the caller by its connecting address', async () => {
		const post = (code: string, ip: string) =>
			testFetch(`${TEST_ORIGIN}/api/auth/login/totp`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', Origin: TEST_ORIGIN, 'CF-Connecting-IP': ip },
				body: JSON.stringify({ code }),
			});
		const now = Math.floor(Date.now() / 1000);
		for (let i = 0; i < CLIENT_FAILURE_LIMIT; i++) {
			expect((await post(await wrongCode(now), '2001:db8:9:9::1')).status).toBe(401);
		}
		expect((await post(await totpCodeAt(SEED, now), '2001:db8:9:9::2')).status).toBe(429);
		expect((await post(await totpCodeAt(SEED, now), OWNER_IP)).status).toBe(200);
	});

	it('cleanup removes client records only once they are unlocked and quiet for the whole memory period', async () => {
		for (let i = 0; i < CLIENT_FAILURE_LIMIT; i++) {
			await failureOf(loginWithTotp(env, await wrongCode(NOW + i), NOW + i, ATTACKER));
		}
		await failureOf(loginWithTotp(env, await wrongCode(NOW), NOW, OWNER_IP));
		const count = async () => (await bucket().list({ prefix: CLIENT_THROTTLE_PREFIX })).objects.length;
		expect(await count()).toBe(2);
		// Still within memory: nothing goes
		expect(await cleanupClientThrottles(bucket(), NOW + 60)).toBe(0);
		expect(await cleanupClientThrottles(bucket(), NOW + CLIENT_POLICY.memorySeconds + 10)).toBe(2);
		expect(await count()).toBe(0);
	});
});
