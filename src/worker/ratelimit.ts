import { ApiError } from './errors';
import type { RateLimitBinding } from './types';

// The namespace_ids in wrangler.jsonc are shared by every Worker in the same Cloudflare account, so two
// installations would count each other's requests under the same key. Every key therefore starts with an id that is
// unique to this installation and the same on every hostname it answers on (workers.dev and a custom domain count
// together). It is chosen once, stored with the data in the installation's own bucket, and never changes on upgrade.
const INSTANCE_ID_KEY = 'maintenance/instance-id';
const FALLBACK_SCOPE = 'shared';
let scope: string | null = null;

/** Forgets the resolved scope (tests that switch installations). */
export function resetRateLimitScope(): void {
	scope = null;
}

/**
 * Settles the key prefix for this installation. An explicit INSTANCE_ID wins; otherwise a random id is created once
 * in the bucket (conditional write, so two first requests agree). If the bucket cannot be read the requests are still
 * limited, under a shared prefix, and the next request tries again.
 */
export async function resolveRateLimitScope(env: { INSTANCE_ID?: string; R2_STORAGE: R2Bucket }): Promise<void> {
	if (scope !== null) return;
	const explicit = env.INSTANCE_ID?.trim();
	if (explicit) {
		scope = explicit.slice(0, 32);
		return;
	}
	try {
		const existing = await env.R2_STORAGE.get(INSTANCE_ID_KEY);
		let id = existing ? (await existing.text()).trim() : '';
		if (!id) {
			const fresh = [...crypto.getRandomValues(new Uint8Array(16))].map((byte) => byte.toString(16).padStart(2, '0')).join('');
			const stored = await env.R2_STORAGE.put(INSTANCE_ID_KEY, fresh, { onlyIf: new Headers({ 'If-None-Match': '*' }) });
			id = stored ? fresh : ((await (await env.R2_STORAGE.get(INSTANCE_ID_KEY))?.text()) ?? '').trim();
		}
		if (/^[0-9a-f]{32}$/.test(id)) scope = id.slice(0, 16);
	} catch (error) {
		console.error('Could not resolve the rate limit scope; using the shared one for now:', error instanceof Error ? error.name : 'error');
	}
}

/**
 * The network a client is counted as. An IPv4 address is itself; an IPv6 address counts as its /64, because a single
 * subscriber is usually handed a whole /64 and could otherwise take a fresh address for every request. Anything that
 * does not parse as an address is used as it is.
 */
export function clientNetwork(address: string | null): string {
	const value = (address ?? '').trim();
	if (value === '') return 'unknown';
	if (!value.includes(':')) return value;
	// IPv4 written inside IPv6 (::ffff:a.b.c.d) is that IPv4 client
	const embedded = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(value);
	if (embedded) return embedded[1];
	const groups = expandIpv6(value);
	return groups ? `${groups.slice(0, 4).join(':')}::/64` : value;
}

// Eight four-digit lower-case groups, or null when the text is not an IPv6 address
function expandIpv6(text: string): string[] | null {
	const address = text.split('%')[0].toLowerCase();
	if (!/^[0-9a-f:]+$/.test(address) || (address.match(/::/g)?.length ?? 0) > 1) return null;
	const [head, tail] = address.includes('::') ? address.split('::') : [address, null];
	const front = head === '' ? [] : head.split(':');
	const back = tail === null || tail === '' ? [] : tail.split(':');
	const missing = 8 - front.length - back.length;
	if (tail === null ? missing !== 0 : missing < 1) return null;
	const groups = [...front, ...Array(tail === null ? 0 : missing).fill('0'), ...back];
	if (groups.some((group) => !/^[0-9a-f]{1,4}$/.test(group))) return null;
	return groups.map((group) => group.padStart(4, '0'));
}

/** The client network of a request (see clientNetwork). */
export function requestClientNetwork(request: Request): string {
	return clientNetwork(request.headers.get('CF-Connecting-IP'));
}

/**
 * Runtime rate limit for one kind of request, keyed by client network (see clientNetwork). Cloudflare counts per location,
 * so the limit is approximate across the world. The address is only a bucket key, never an identity:
 * the owner-level lockout in auth/throttle.ts is what protects the owner's sign-in.
 */
export async function enforceRateLimit(limiter: RateLimitBinding | undefined, request: Request, route: string): Promise<void> {
	if (!limiter) {
		throw new ApiError(500, 'RATE_LIMIT_NOT_CONFIGURED', 'Rate limiting is not configured');
	}
	const client = requestClientNetwork(request);
	const { success } = await limiter.limit({ key: `${scope ?? FALLBACK_SCOPE}:${route}:${client}` });
	if (!success) {
		throw new ApiError(429, 'RATE_LIMITED', 'Too many requests, slow down', { 'Retry-After': '60' });
	}
}

/**
 * One limit shared by every client of this installation (per Cloudflare location). It caps what many addresses
 * together can do, which per-client limits cannot; normal use stays far below it.
 */
export async function enforceGlobalRateLimit(limiter: RateLimitBinding | undefined, route: string): Promise<void> {
	if (!limiter) {
		throw new ApiError(500, 'RATE_LIMIT_NOT_CONFIGURED', 'Rate limiting is not configured');
	}
	const { success } = await limiter.limit({ key: `${scope ?? FALLBACK_SCOPE}:${route}:all` });
	if (!success) {
		throw new ApiError(429, 'RATE_LIMITED', 'Too many requests, slow down', { 'Retry-After': '60' });
	}
}
