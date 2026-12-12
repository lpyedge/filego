import { ApiError } from '../errors';
import type { Env } from '../types';
import { getCurrentTimestamp } from '../utils';
import { listLiveChests, SHARES_PAGE_MAX } from './store';

/** Check all live shares before an existing provider is redirected. */
export async function confirmProviderChange(env: Env, storageId: string, choice: unknown, confirmed: unknown): Promise<void> {
	const now = getCurrentTimestamp();
	const affected: { sessionId: string; title: string | null }[] = [];
	let cursor: string | null = null;
	do {
		const page = await listLiveChests(env.R2_STORAGE, now, SHARES_PAGE_MAX, cursor ?? undefined);
		for (const { chest } of page.chests) {
			const source = chest.source;
			if (source?.kind === 'reference' && source.entries.some((entry) => entry.storageId === storageId)) {
				affected.push({ sessionId: chest.sessionId, title: typeof chest.title === 'string' && chest.title !== '' ? chest.title : null });
			}
		}
		cursor = page.cursor;
	} while (cursor);
	if (affected.length === 0) return;
	const ids = affected.map((share) => share.sessionId).sort();
	if (
		choice !== 'keep' ||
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
}
