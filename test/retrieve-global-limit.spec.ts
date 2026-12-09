import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, it, expect, beforeEach } from 'vitest';
import worker from '../src/worker/index';
import { enforceGlobalRateLimit } from '../src/worker/ratelimit';
import { ApiError } from '../src/worker/errors';
import type { Env, RateLimitBinding } from '../src/worker/types';
import { randomClientIp, resetStorage, TEST_ORIGIN } from './utils/test-setup';

/**
 * Review 2026-12, item 3: besides the per-client limit, retrieval-code lookups from all clients together share one
 * limit, so many addresses (a botnet, rotating IPv6 addresses) cannot multiply the guessing rate.
 */
const bindings = env as unknown as Env;

function countingLimiter(max: number): RateLimitBinding & { keys: string[] } {
	const keys: string[] = [];
	return {
		keys,
		limit: async ({ key }) => {
			keys.push(key);
			return { success: keys.length <= max };
		},
	};
}

async function retrieve(testEnv: Env, ip: string): Promise<Response> {
	const ctx = createExecutionContext();
	const request = new Request(`${TEST_ORIGIN}/api/retrieve`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': ip },
		body: JSON.stringify({ code: 'ZZZZ2222' }),
	});
	const response = await worker.fetch(request, testEnv, ctx);
	await waitOnExecutionContext(ctx);
	return response;
}

describe('global retrieval limit', () => {
	beforeEach(async () => {
		await resetStorage();
	});

	it('uses one key for every client', async () => {
		const limiter = countingLimiter(100);
		await enforceGlobalRateLimit(limiter, 'retrieve');
		await enforceGlobalRateLimit(limiter, 'retrieve');
		expect(new Set(limiter.keys).size).toBe(1);
		expect(limiter.keys[0]).toMatch(/:retrieve:all$/);
	});

	it('refuses with 429 once the shared limit is used up, whatever address the request comes from', async () => {
		const testEnv = { ...bindings, RETRIEVE_GLOBAL_LIMITER: countingLimiter(3) } as Env;
		const statuses: number[] = [];
		for (let i = 0; i < 5; i++) statuses.push((await retrieve(testEnv, randomClientIp())).status);
		expect(statuses).toEqual([404, 404, 404, 429, 429]);
	});

	it('fails closed when the binding is missing', async () => {
		await expect(enforceGlobalRateLimit(undefined, 'retrieve')).rejects.toBeInstanceOf(ApiError);
		const testEnv = { ...bindings, RETRIEVE_GLOBAL_LIMITER: undefined } as Env;
		expect((await retrieve(testEnv, randomClientIp())).status).toBe(500);
	});

	it('is configured', () => {
		expect(bindings.RETRIEVE_GLOBAL_LIMITER).toBeDefined();
	});
});
