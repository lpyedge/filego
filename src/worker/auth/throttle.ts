/**
 * Sign-in lockouts, in two layers that are checked together:
 *
 *  - Owner level, per method: the counters belong to the owner, not to a client address, so changing IP does not reset
 *    them. Password and authenticator code count separately: a locked password does not block the authenticator.
 *  - Client level, per method and client network (an IPv4 address or an IPv6 /64): a client that keeps guessing is
 *    locked out on its own, with a cooldown that grows up to a day. Its limit is below the owner-level one, so a single
 *    guessing client is stopped before it can lock the owner out of the method from everywhere else.
 */
import { ApiError } from '../errors';
import { scanBatch, ScanState } from './scan';

export type ThrottledMethod = 'password' | 'totp';

interface ThrottlePolicy {
	failureLimit: number;
	windowSeconds: number;
	baseCooldownSeconds: number;
	maxCooldownSeconds: number;
	// After this long without any failure, the repeat-offender count starts again
	memorySeconds: number;
}

export const FAILURE_LIMIT = 5;
export const FAILURE_WINDOW_SECONDS = 5 * 60;
const OWNER_POLICY: ThrottlePolicy = {
	failureLimit: FAILURE_LIMIT,
	windowSeconds: FAILURE_WINDOW_SECONDS,
	baseCooldownSeconds: 60,
	maxCooldownSeconds: 15 * 60,
	memorySeconds: 24 * 60 * 60,
};

// Below FAILURE_LIMIT on purpose: one client is locked before it alone can trip the owner-level lock
export const CLIENT_FAILURE_LIMIT = 4;
export const CLIENT_POLICY: ThrottlePolicy = {
	failureLimit: CLIENT_FAILURE_LIMIT,
	windowSeconds: 15 * 60,
	baseCooldownSeconds: 15 * 60,
	maxCooldownSeconds: 24 * 60 * 60,
	memorySeconds: 7 * 24 * 60 * 60,
};
export const CLIENT_THROTTLE_PREFIX = 'auth/throttle-client/';

const ATTEMPTS = 20;
// A guess that is being checked holds a place for at most this long; a request that died cannot hold it for ever
const RESERVATION_SECONDS = 60;

export interface ThrottleRecord {
	version: 1;
	windowStart: number | null;
	failureCount: number;
	blockedUntil: number | null;
	strikes: number;
	lastActivityAt: number;
	// Guesses that are being checked right now (see reserveAttempt)
	inflight?: { id: string; at: number }[];
}

const METHODS: ThrottledMethod[] = ['password', 'totp'];

export function throttleKey(method: ThrottledMethod): string {
	return `auth/throttle/${method}.json`;
}

/** The record of one client network for one method. `clientHash` is a hash of the network, never the address. */
export function clientThrottleKey(method: ThrottledMethod, clientHash: string): string {
	return `${CLIENT_THROTTLE_PREFIX}${method}/${clientHash}.json`;
}

/** Which counter a guess is charged to: the owner's, or one client's. */
export interface ThrottleTarget {
	key: string;
	policy: ThrottlePolicy;
}

export const ownerTarget = (method: ThrottledMethod): ThrottleTarget => ({ key: throttleKey(method), policy: OWNER_POLICY });
export const clientTarget = (method: ThrottledMethod, clientHash: string): ThrottleTarget => ({
	key: clientThrottleKey(method, clientHash),
	policy: CLIENT_POLICY,
});

const asTarget = (target: ThrottledMethod | ThrottleTarget): ThrottleTarget => (typeof target === 'string' ? ownerTarget(target) : target);

function emptyRecord(now: number): ThrottleRecord {
	return { version: 1, windowStart: null, failureCount: 0, blockedUntil: null, strikes: 0, lastActivityAt: now };
}

function isNullableNumber(value: unknown): value is number | null {
	return value === null || (typeof value === 'number' && Number.isFinite(value));
}

// Fails closed: a record that cannot be read is an error, never a fresh start
function parseRecord(text: string): ThrottleRecord {
	const parsed = JSON.parse(text) as Partial<ThrottleRecord>;
	if (
		parsed.version !== 1 ||
		!isNullableNumber(parsed.windowStart) ||
		!isNullableNumber(parsed.blockedUntil) ||
		typeof parsed.failureCount !== 'number' ||
		typeof parsed.strikes !== 'number' ||
		typeof parsed.lastActivityAt !== 'number'
	) {
		throw new Error('Corrupt throttle record');
	}
	if (parsed.inflight !== undefined && !Array.isArray(parsed.inflight)) {
		throw new Error('Corrupt throttle record');
	}
	return parsed as ThrottleRecord;
}

async function readRecord(bucket: R2Bucket, key: string): Promise<ThrottleRecord> {
	const object = await bucket.get(key);
	return object ? parseRecord(await object.text()) : emptyRecord(0);
}

// Applies `mutate` with a conditional write, so a concurrent failure is never lost
async function updateRecord(
	bucket: R2Bucket,
	key: string,
	now: number,
	mutate: (current: ThrottleRecord) => ThrottleRecord,
): Promise<ThrottleRecord> {
	for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
		if (attempt > 0) {
			await new Promise((resolve) => setTimeout(resolve, Math.random() * 10 * attempt));
		}
		const object = await bucket.get(key);
		const current = object ? parseRecord(await object.text()) : emptyRecord(now);
		const next = mutate(current);
		// Nothing to change (a refusal): answer from what was read, without a write. Refusing on a read is safe:
		// only a write can ever let an attempt through, and that stays a compare-and-swap.
		if (next === current) {
			return current;
		}
		const stored = await bucket.put(key, JSON.stringify(next), {
			httpMetadata: { contentType: 'application/json' },
			onlyIf: object ? { etagMatches: object.etag } : new Headers({ 'If-None-Match': '*' }),
		});
		if (stored !== null) {
			return next;
		}
	}
	throw new ApiError(409, 'CONFLICT', 'Sign-in is busy, try again');
}

const live = (record: ThrottleRecord, now: number) => (record.inflight ?? []).filter((entry) => now - entry.at < RESERVATION_SECONDS);

/**
 * Takes one place in the guess budget before the password or code is checked. Failures already counted plus
 * guesses being checked right now may never exceed the limit, so any number of parallel guesses (from any
 * addresses) gets at most FAILURE_LIMIT checks before the lock takes effect. Returns the reservation id to
 * hand to recordFailure, clearFailures or releaseAttempt.
 */
export async function reserveAttempt(bucket: R2Bucket, target: ThrottledMethod | ThrottleTarget, now: number): Promise<string> {
	const { key, policy } = asTarget(target);
	const id = crypto.randomUUID();
	let refusal: ApiError | null = null;
	await updateRecord(bucket, key, now, (record) => {
		refusal = null;
		if (record.blockedUntil !== null && record.blockedUntil > now) {
			refusal = new ApiError(429, 'AUTH_TEMPORARILY_LOCKED', 'Too many failed attempts; try again later', {
				'Retry-After': String(record.blockedUntil - now),
			});
			return record;
		}
		const inWindow = record.windowStart !== null && now - record.windowStart < policy.windowSeconds;
		const counted = inWindow ? record.failureCount : 0;
		const inflight = live(record, now);
		if (counted + inflight.length >= policy.failureLimit) {
			refusal = new ApiError(429, 'AUTH_TEMPORARILY_LOCKED', 'Other attempts are being checked; try again shortly', {
				'Retry-After': '5',
			});
			return record;
		}
		return { ...record, inflight: [...inflight, { id, at: now }] };
	});
	if (refusal) throw refusal;
	return id;
}

const without = (record: ThrottleRecord, id: string | undefined, now: number) => live(record, now).filter((entry) => entry.id !== id);

/** Gives a place back without counting a failure: the attempt ended in a way that was not a wrong guess. */
export async function releaseAttempt(bucket: R2Bucket, target: ThrottledMethod | ThrottleTarget, id: string, now: number): Promise<void> {
	await updateRecord(bucket, asTarget(target).key, now, (record) => ({ ...record, inflight: without(record, id, now) }));
}

export async function recordFailure(
	bucket: R2Bucket,
	target: ThrottledMethod | ThrottleTarget,
	now: number,
	reservation?: string,
): Promise<void> {
	const { key, policy } = asTarget(target);
	await updateRecord(bucket, key, now, (current) => {
		const record = { ...current, inflight: without(current, reservation, now) };
		// A lock already in effect absorbs the failure without changing the lock
		if (record.blockedUntil !== null && record.blockedUntil > now) {
			return record;
		}
		const inWindow = record.windowStart !== null && now - record.windowStart < policy.windowSeconds;
		const failureCount = (inWindow ? record.failureCount : 0) + 1;
		if (failureCount < policy.failureLimit) {
			return { ...record, windowStart: inWindow ? record.windowStart : now, failureCount, lastActivityAt: now };
		}

		const remembered = now - record.lastActivityAt < policy.memorySeconds ? record.strikes : 0;
		const strikes = remembered + 1;
		const cooldown = Math.min(policy.baseCooldownSeconds * 2 ** Math.min(strikes - 1, 30), policy.maxCooldownSeconds);
		return {
			version: 1,
			windowStart: null,
			failureCount: 0,
			blockedUntil: now + cooldown,
			strikes,
			lastActivityAt: now,
		};
	});
}

/** A success clears this method's failures and repeat count. A lock that is still running is kept. */
export async function clearFailures(
	bucket: R2Bucket,
	target: ThrottledMethod | ThrottleTarget,
	now: number,
	reservation?: string,
): Promise<void> {
	await updateRecord(bucket, asTarget(target).key, now, (record) => {
		const stillLocked = record.blockedUntil !== null && record.blockedUntil > now;
		return { ...emptyRecord(now), blockedUntil: stillLocked ? record.blockedUntil : null, inflight: without(record, reservation, now) };
	});
}

/**
 * Resets records that have been quiet for a long time and are not locked. Only two records exist, so
 * this is a reset in place rather than a delete: a failure that lands meanwhile is never lost.
 */
export async function cleanupThrottles(bucket: R2Bucket, now: number): Promise<number> {
	let reset = 0;
	for (const method of METHODS) {
		const key = throttleKey(method);
		const before = await readRecord(bucket, key);
		const quiet = now - before.lastActivityAt >= OWNER_POLICY.memorySeconds;
		const locked = before.blockedUntil !== null && before.blockedUntil > now;
		if (!quiet || locked || (before.failureCount === 0 && before.strikes === 0 && before.blockedUntil === null)) {
			continue;
		}
		await updateRecord(bucket, key, now, (current) => {
			const stillQuiet = now - current.lastActivityAt >= OWNER_POLICY.memorySeconds;
			const stillLocked = current.blockedUntil !== null && current.blockedUntil > now;
			return stillQuiet && !stillLocked ? emptyRecord(now) : current;
		});
		reset++;
	}
	return reset;
}

/**
 * Deletes client records that can no longer matter: not locked, and quiet for longer than the client memory, so the
 * repeat-offender count they hold would start again anyway. Bounded per run; the position persists (see scanBatch).
 */
export async function cleanupClientThrottles(bucket: R2Bucket, now: number, limit = 500, state?: ScanState): Promise<number> {
	return scanBatch(bucket, CLIENT_THROTTLE_PREFIX, limit, state, async (key) => {
		const stored = await bucket.get(key);
		if (!stored) return false;
		let stale: boolean;
		try {
			const record = parseRecord(await stored.text());
			const locked = record.blockedUntil !== null && record.blockedUntil > now;
			stale = !locked && now - record.lastActivityAt >= CLIENT_POLICY.memorySeconds && live(record, now).length === 0;
		} catch {
			stale = true; // an unreadable client record protects nothing; the owner-level counter still stands
		}
		if (stale) await bucket.delete(key);
		return stale;
	});
}
