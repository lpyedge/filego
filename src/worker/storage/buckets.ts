import type { Env } from '../types';

/**
 * The bucket that holds durable user bytes: My Files trees (`files/` and extra R2
 * prefixes) and share/staging content objects (`{sessionId}/{fileId}`). Everything
 * else - sessions, share manifests, auth, provider definitions, sealed credentials and maintenance indexes - lives in R2_STORAGE, the control plane.
 *
 * R2_FILES is optional: when it is unset the deployment runs the single-bucket
 * layout and all bytes live in R2_STORAGE.
 */
export function dataBucket(env: Env): R2Bucket {
	return env.R2_FILES ?? env.R2_STORAGE;
}
