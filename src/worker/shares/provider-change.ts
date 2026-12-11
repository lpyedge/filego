import { ApiError } from '../errors';
import { dataBucket } from '../storage/buckets';
import type { Env } from '../types';
import { getCurrentTimestamp } from '../utils';
import { listShares, readManifest, revokeShare } from './store';

/** Check all live shares before an existing provider is redirected. */
export async function confirmProviderChange(env: Env, storageId: string, choice: unknown, confirmed: unknown): Promise<void> {
	const now = getCurrentTimestamp();
	const affected: { sessionId: string; title: string | null }[] = [];
	let cursor: string | null = null;
	do {
		const page = await listShares(env.R2_STORAGE, now, 50, cursor ?? undefined);
		for (const share of page.shares) {
			const manifest = await readManifest(env.R2_STORAGE, share.retrievalCode);
			const source = manifest?.source;
			if (source?.kind === 'reference' && source.entries.some((entry) => (entry.storageId ?? source.storageId) === storageId)) {
				affected.push({ sessionId: share.sessionId, title: share.title });
			}
		}
		cursor = page.cursor;
	} while (cursor);
	if (affected.length === 0) return;
	const ids = affected.map((share) => share.sessionId).sort();
	if (
		(choice !== 'keep' && choice !== 'revoke') ||
		!Array.isArray(confirmed) ||
		confirmed.length !== ids.length ||
		confirmed.some((id, index) => typeof id !== 'string' || id !== ids[index])
	) {
		throw new ApiError(
			409,
			'SHARES_CONFIRMATION_REQUIRED',
			JSON.stringify(affected.sort((a, b) => a.sessionId.localeCompare(b.sessionId))),
		);
	}
	if (choice === 'revoke') {
		for (const id of ids) await revokeShare(env.R2_STORAGE, id, now, dataBucket(env));
	}
}
