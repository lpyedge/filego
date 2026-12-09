import type { Env } from '../types';

/**
 * Extra R2 buckets bound to this Worker, found by what they are rather than by name: the deployer binds any
 * number of buckets under any binding names (TapDeploy "additional resources", or `r2_buckets` in wrangler.jsonc),
 * and each one can become a provider. R2_STORAGE (the private control plane) and R2_FILES (the My Files and share
 * bytes bucket) are never offered: the first would expose accounts and sessions as files, the second already is
 * the built-in My Files storage. Only workerd's own R2 binding class qualifies: a service binding such as ASSETS
 * answers every method name, so a method check would take it for a bucket.
 */
const SYSTEM_BINDINGS: readonly string[] = ['R2_STORAGE', 'R2_FILES'];

function isBucket(value: unknown): value is R2Bucket {
	return typeof value === 'object' && value !== null && value.constructor?.name === 'R2Bucket';
}

/** The binding names of the extra buckets, sorted. Empty on Node, where no binding is an R2 bucket. */
export function extraBucketBindings(env: Env): string[] {
	const bindings = env as unknown as Record<string, unknown>;
	return Object.keys(bindings)
		.filter((name) => !SYSTEM_BINDINGS.includes(name) && isBucket(bindings[name]))
		.sort();
}

/** The extra bucket bound under `binding`, or null when there is none (removed, renamed, or a system binding). */
export function extraBucket(env: Env, binding: string): R2Bucket | null {
	return extraBucketBindings(env).includes(binding) ? ((env as unknown as Record<string, R2Bucket>)[binding] ?? null) : null;
}
