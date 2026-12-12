import { ApiError } from '../errors';
import { transitionSession, SessionError, getSessionRecord, updateSession, type SessionRecord, requireOpen } from '../session';
import { codeKey, expiryKey, revokedKey } from '../storage/keys';
import { ChestFile, ChestSource, ChestManifest } from '../types';
import { closeSession, removeUnreferencedObjects, deleteKeys, removeSession } from '../uploads/store';
import { generateRetrievalCode, describeFailure } from '../utils';

// --- Chests ---

/**
 * Stores the manifest under a fresh retrieval code and closes the upload session.
 * The conditional put only succeeds if the code is unused, so collisions retry with a new code.
 * Returns null if no free code was found.
 */
export interface FinalizePlan {
	createdAt: number;
	files: ChestFile[];
	expiresAt: number | null;
	validityDays: number;
	/** Owner-given label, already normalized (trimmed, length-capped). */
	title?: string;
	source?: ChestSource;
}

/** Create one share; competing completions reuse the winning session result. */
export async function finalizeChest(
	bucket: R2Bucket,
	sessionId: string,
	plan: FinalizePlan,
	content: R2Bucket = bucket,
): Promise<string | null> {
	const current = (await getSessionRecord(bucket, sessionId))?.record;
	if (current?.status === 'COMPLETED') return current.retrievalCode;
	requireOpen(current);
	if (current.target.kind !== 'share') throw new SessionError('INVALID_TRANSITION', 'Not a share session');
	for (let attempt = 0; attempt < 5; attempt++) {
		const code = generateRetrievalCode();
		const manifest: ChestManifest = {
			version: 1,
			sessionId,
			createdAt: plan.createdAt,
			expiresAt: plan.expiresAt,
			files: plan.files,
			...(plan.title ? { title: plan.title } : {}),
			...(plan.source ? { source: plan.source } : {}),
		};
		if (
			!(await bucket.put(codeKey(code), JSON.stringify(manifest), {
				httpMetadata: { contentType: 'application/json' },
				onlyIf: new Headers({ 'If-None-Match': '*' }),
			}))
		)
			continue;
		if (plan.expiresAt !== null) await bucket.put(expiryKey(plan.expiresAt, code), '');
		// If storage fails before this commit, an orphan manifest remains invisible and is swept later.
		const done = await updateSession(bucket, sessionId, (latest) => {
			if (latest.status === 'COMPLETED') return latest;
			requireOpen(latest);
			return {
				...latest,
				status: 'COMPLETED',
				retrievalCode: code,
				validityDays: plan.validityDays,
				expiresAt: plan.expiresAt,
				fileIds: plan.files.map((file) => file.fileId),
			};
		});
		if (done.retrievalCode !== code) {
			await deleteKeys(bucket, [codeKey(code), ...(plan.expiresAt !== null ? [expiryKey(plan.expiresAt, code)] : [])]).catch(
				() => undefined,
			);
			return done.retrievalCode;
		}
		await closeSession(bucket, sessionId, plan.createdAt);
		await removeUnreferencedObjects(bucket, sessionId, done.fileIds ?? [], content).catch((error) =>
			console.error('Share finalize failed to remove unreferenced objects:', sessionId, error),
		);
		return code;
	}
	return null;
}

export async function readManifest(bucket: R2Bucket, code: string): Promise<ChestManifest | null> {
	const object = await bucket.get(codeKey(code));
	return object ? ((await object.json()) as ChestManifest) : null;
}

/**
 * Returns the chest for a code, or null if it does not exist, has expired, or cannot be trusted.
 *
 * The session record is the authority: the manifest is only a copy that retrieval reads quickly. A chest is
 * served when the session still backs this code and has not expired; a stale manifest copy does not block it.
 * A storage fault is not "not found": it is thrown as 503 so the caller can retry, and a corrupt record fails closed.
 */
export async function getChest(bucket: R2Bucket, code: string, now: number): Promise<ChestManifest | null> {
	let manifest: ChestManifest | null;
	try {
		manifest = await readManifest(bucket, code);
	} catch (error) {
		if (error instanceof SyntaxError) {
			console.error('A chest manifest is not valid JSON');
			return null;
		}
		throw storageUnavailable(error);
	}
	if (!manifest) {
		return null;
	}

	return verifyChest(bucket, manifest, code, now);
}

// The manifest alone is not enough: the session must agree that this code was issued for it
async function verifyChest(bucket: R2Bucket, manifest: ChestManifest, code: string, now: number): Promise<ChestManifest | null> {
	let session: Awaited<ReturnType<typeof getSessionRecord>>;
	try {
		session = await getSessionRecord(bucket, manifest.sessionId);
	} catch (error) {
		if (error instanceof SessionError && error.code === 'CORRUPT_RECORD') {
			console.error(`Session record ${manifest.sessionId} is corrupt; its chest is not served`);
			return null;
		}
		throw storageUnavailable(error);
	}
	if (!session || session.record.status !== 'COMPLETED' || session.record.retrievalCode !== code) {
		return null;
	}
	if (session.record.expiresAt !== null && session.record.expiresAt <= now) return null;
	return { ...manifest, expiresAt: session.record.expiresAt };
}

export interface ShareSummary {
	sessionId: string;
	retrievalCode: string;
	createdAt: number;
	expiresAt: number | null;
	/** Top-level files (directories excluded; undefined kind counts as file). */
	fileCount: number;
	/** Top-level directory references (live folders, resolved on demand). */
	dirCount: number;
	totalSize: number;
	/** Owner-given label; null when the share was created without one. */
	title: string | null;
}

export const SHARES_PAGE_DEFAULT = 20;

export const SHARES_PAGE_MAX = 50;

/**
 * One page of the Owner's live shares. Only chests that getChest would serve are listed: unfinished, expired
 * and corrupt records are skipped (never repaired here), so a page may hold fewer than `limit` entries
 * even when more follow; keep following `cursor` until it is null.
 */
export async function listLiveChests(
	bucket: R2Bucket,
	now: number,
	limit: number,
	cursor?: string,
): Promise<{ chests: { code: string; chest: ChestManifest }[]; cursor: string | null }> {
	let page: R2Objects;
	try {
		page = await bucket.list({ prefix: 'codes/', limit, cursor });
	} catch (error) {
		if (cursor !== undefined) throw new ApiError(400, 'INVALID_CURSOR', 'Invalid listing cursor');
		throw storageUnavailable(error);
	}
	const chests: { code: string; chest: ChestManifest }[] = [];
	for (const object of page.objects) {
		const code = object.key.slice('codes/'.length);
		let manifest: ChestManifest | null;
		try {
			manifest = await readManifest(bucket, code);
		} catch (error) {
			if (error instanceof SyntaxError) continue;
			throw storageUnavailable(error);
		}
		const chest = manifest ? await verifyChest(bucket, manifest, code, now) : null;
		if (chest) chests.push({ code, chest });
	}
	return { chests, cursor: page.truncated ? page.cursor : null };
}

export async function listShares(
	bucket: R2Bucket,
	now: number,
	limit: number,
	cursor?: string,
): Promise<{ shares: ShareSummary[]; cursor: string | null }> {
	const page = await listLiveChests(bucket, now, limit, cursor);
	const shares = page.chests.map(({ code, chest }) => {
		const dirCount = chest.files.filter((file) => file.kind === 'directory').length;
		const fileCount = chest.files.length - dirCount;
		return {
			sessionId: chest.sessionId,
			retrievalCode: code,
			createdAt: chest.createdAt,
			expiresAt: chest.expiresAt,
			fileCount,
			dirCount,
			totalSize: chest.files.reduce((sum, file) => sum + file.size, 0),
			title: typeof chest.title === 'string' && chest.title !== '' ? chest.title : null,
		};
	});
	return { shares, cursor: page.cursor };
}

function storageUnavailable(error: unknown): ApiError {
	console.error('Storage read failed:', describeFailure(error));
	return new ApiError(503, 'STORAGE_UNAVAILABLE', 'Storage is temporarily unavailable, try again', { 'Retry-After': '5' });
}

/** A share label is cosmetic metadata: trimmed, one line, capped. Empty means untitled. */
export function normalizeTitle(value: unknown): string | undefined {
	if (typeof value !== 'string') return undefined;
	// eslint-disable-next-line no-control-regex
	const title = value.trim().replace(/[\u0000-\u001f\u007f]+/g, '');
	if (title === '') return undefined;
	return title.slice(0, 120);
}

/**
 * Renames a live share's label. Only the manifest copy changes: expiry, revocation
 * and content are untouched, so a failure here can never break the share itself.
 * Throws SessionError NOT_FOUND when there is no live share to rename.
 */
export async function updateShareTitle(bucket: R2Bucket, sessionId: string, title: string | undefined): Promise<void> {
	const found = await getSessionRecord(bucket, sessionId);
	if (!found || found.record.status !== 'COMPLETED' || found.record.retrievalCode === null) {
		throw new SessionError('NOT_FOUND', 'No live share for this session');
	}
	const code = found.record.retrievalCode;
	const object = await bucket.get(codeKey(code));
	if (!object) throw new SessionError('NOT_FOUND', 'No live share for this session');
	const manifest = (await object.json()) as ChestManifest;
	if (manifest.sessionId !== sessionId) throw new SessionError('NOT_FOUND', 'No live share for this session');
	const next: ChestManifest = { ...manifest };
	if (title === undefined) delete next.title;
	else next.title = title;
	if (next.title === manifest.title && next.expiresAt === manifest.expiresAt) return;
	await bucket.put(codeKey(code), JSON.stringify(next), { httpMetadata: { contentType: 'application/json' } });
}

/**
 * Withdraws a completed share. The session record decides: COMPLETED -> REVOKED is a compare-and-swap, and from then
 * on getChest refuses the code, whatever else is still stored. Removing the content comes second and may fail; the
 * `revoked/` marker (written first) lets the cleanup job finish it, and a REVOKED session can never become
 * COMPLETED again, so no repair path can bring the share back. Repeating the call on a revoked share is allowed.
 * Throws SessionError NOT_FOUND / INVALID_TRANSITION when there is no completed share to revoke.
 * Returns whether the content was removed right away.
 */
export async function revokeShare(bucket: R2Bucket, sessionId: string, now: number, content: R2Bucket = bucket): Promise<boolean> {
	const found = await getSessionRecord(bucket, sessionId);
	if (!found) throw new SessionError('NOT_FOUND', 'Session not found');
	if (found.record.status !== 'COMPLETED' && found.record.status !== 'REVOKED') {
		throw new SessionError('INVALID_TRANSITION', `Session is ${found.record.status}, not a completed share`);
	}
	await bucket.put(revokedKey(sessionId), '');
	let record = found.record;
	if (record.status === 'COMPLETED') {
		try {
			record = await transitionSession(bucket, sessionId, 'REVOKED', {}, now);
		} catch (error) {
			// A concurrent revoke got there first: carry on with the same outcome
			const latest = await getSessionRecord(bucket, sessionId);
			if (!(error instanceof SessionError && error.code === 'INVALID_TRANSITION' && latest?.record.status === 'REVOKED')) throw error;
			record = latest.record;
		}
	}
	try {
		await purgeRevoked(bucket, record, content);
		return true;
	} catch (error) {
		console.error(`Revoked share of session ${sessionId} not fully removed yet; cleanup will retry: ${describeFailure(error)}`);
		return false;
	}
}

// Makes the manifest copy and the expiry index agree with the session's expiry. The manifest is rewritten only while
// it is still there and unchanged since it was read, so a share that was revoked and removed in the meantime is not
// recreated.
async function syncShareCopies(bucket: R2Bucket, sessionId: string, code: string, expiresAt: number | null): Promise<void> {
	for (let attempt = 0; attempt < 5; attempt++) {
		const object = await bucket.get(codeKey(code));
		if (!object) return;
		const manifest = (await object.json()) as ChestManifest;
		if (manifest.sessionId !== sessionId) return;
		if (manifest.expiresAt === expiresAt) break;
		const stored = await bucket.put(codeKey(code), JSON.stringify({ ...manifest, expiresAt }), {
			httpMetadata: { contentType: 'application/json' },
			onlyIf: { etagMatches: object.etag },
		});
		if (stored !== null) break;
	}
	if (expiresAt !== null) await bucket.put(expiryKey(expiresAt, code), '');
}

/**
 * Moves the expiry of a live share later (or to permanent). The session record decides: the new index entry is
 * written first (it is not due yet, so it harms nothing), then the session expiry is changed by compare-and-swap,
 * then the manifest copy, then the old index entry goes. A failure after the swap leaves manifest or indexes behind
 * the session; the chest is refused until they agree again, and calling this again (or the cleanup job, once the old
 * entry is due) brings them in line. A revoked or removed share is never touched. Rescheduling to an earlier
 * expiry that is still in the future is an ordinary owner edit; only an already-expired share is refused.
 * Returns the new expiry (null = permanent).
 */
export async function extendShare(bucket: R2Bucket, sessionId: string, validityDays: number, now: number): Promise<number | null> {
	const found = await getSessionRecord(bucket, sessionId);
	if (!found || found.record.status !== 'COMPLETED' || found.record.retrievalCode === null) {
		throw new SessionError('NOT_FOUND', 'No live share for this session');
	}
	const code = found.record.retrievalCode;
	const target = validityDays === -1 ? null : now + validityDays * 24 * 60 * 60;
	// Refuses only an expired share: rescheduling to an earlier or later expiry
	// (including permanent in either direction) is an ordinary owner edit.
	const checkLive = (current: number | null) => {
		if (current !== null && current <= now) throw new ApiError(409, 'SHARE_EXPIRED', 'This share has expired');
	};
	checkLive(found.record.expiresAt);
	// Asking again for exactly what the share already has is a repeat, not a change.
	if (found.record.expiresAt === target) {
		await syncShareCopies(bucket, sessionId, code, found.record.expiresAt);
		return target;
	}

	if (target !== null) await bucket.put(expiryKey(target, code), '');
	const before: { expiresAt: number | null } = { expiresAt: null };
	try {
		await updateSession(
			bucket,
			sessionId,
			(current) => {
				if (current.status !== 'COMPLETED') throw new SessionError('INVALID_TRANSITION', 'Share is no longer live');
				checkLive(current.expiresAt);
				before.expiresAt = current.expiresAt;
				return { ...current, expiresAt: target, validityDays };
			},
			now,
		);
	} catch (error) {
		// The entry written above is only stray when the session does not use this expiry
		if (target !== null) {
			const latest = await getSessionRecord(bucket, sessionId).catch(() => null);
			if (latest && latest.record.expiresAt !== target) await bucket.delete(expiryKey(target, code)).catch(() => undefined);
		}
		throw error;
	}

	await syncShareCopies(bucket, sessionId, code, target);
	if (before.expiresAt !== null && before.expiresAt !== target) await bucket.delete(expiryKey(before.expiresAt, code));
	return target;
}

// Removes a revoked share's code claim, expiry entries and content, then its record and marker. Repeatable.
export async function purgeRevoked(bucket: R2Bucket, record: SessionRecord, content: R2Bucket = bucket): Promise<number> {
	const code = record.retrievalCode;
	if (code) {
		// Only a claim that still names this session: the code could have been reissued to another share
		const manifest = await readManifest(bucket, code).catch((error) => {
			if (error instanceof SyntaxError) return null;
			throw error;
		});
		if (manifest?.sessionId === record.sessionId) {
			const expiries = new Set([manifest.expiresAt, record.expiresAt]);
			await deleteKeys(bucket, [codeKey(code), ...[...expiries].filter((t) => t !== null).map((t) => expiryKey(t, code))]);
		}
	}
	const removed = await removeSession(bucket, record.sessionId, record.multipartUploads, content);
	await deleteKeys(bucket, [revokedKey(record.sessionId)]);
	return removed;
}
