import { cleanupChallenges } from '../auth/challenges';
import type { ScanState } from '../auth/scan';
import { cleanupOwnerSessions } from '../auth/sessions';
import { cleanupThrottles, cleanupClientThrottles } from '../auth/throttle';
import { getSessionRecord, SessionRecord, abandonSession, SessionError } from '../session';
import { readManifest, purgeRevoked } from '../shares/store';
import type { Env } from '../types';
import { CLEANUP_BATCH_LIMIT, codeKey, expiryKey, ABANDONED_SESSION_SECONDS } from '../storage/keys';
import { deleteKeys, removeSession } from '../uploads/store';
import { describeFailure } from '../utils';

// --- Cleanup ---

// Stale revocation markers are harmless after this grace interval.
export const REVOKE_GRACE_SECONDS = 60 * 60;

// Orphaned file objects are only removed this long after they were written, in case a request is still running
export const ORPHAN_GRACE_SECONDS = 48 * 60 * 60;

const ORPHAN_SCAN_BATCH = 1000;

// List calls one orphan scan may make per run: each non-session top-level prefix (auth/, codes/, files/, sessions/,
// ... about ten of them) costs one call to step over, so this covers a whole pass of a typical bucket
const ORPHAN_SCAN_PAGES = 16;

const ORPHAN_CURSOR_KEY = 'maintenance/orphan-cursor.json';

const UUID_PATTERN = /^[0-9a-f-]{36}$/;

export interface CleanupResult {
	expiredChests: number;
	// Chests whose manifest or index disagreed with the session; kept and repaired instead of deleted
	repairedExpiry: number;
	abandonedSessions: number;
	orphanCodeClaims: number;
	orphanClaims: number;
	orphanObjects: number;
	revokedPurged: number;
	sessionsRemoved: number;
	throttlesReset: number;
	// Per-client sign-in records (auth/throttle.ts) that were unlocked and quiet long enough to forget
	clientThrottlesRemoved: number;
	challengesRemoved: number;
	deletedObjects: number;
	// true when more due work exists than this run processed; the next run continues it
	backlog: { expired: boolean; abandoned: boolean; revoked: boolean; sessions: boolean; challenges: boolean };
	errors: string[];
}

// Index keys under `prefix` whose timestamp is <= cutoff, oldest first, up to `limit`
async function listDueKeys(
	bucket: R2Bucket,
	prefix: 'expiry/' | 'pending/',
	cutoff: number,
	limit: number,
): Promise<{ keys: string[]; hasMore: boolean }> {
	const due: string[] = [];
	let cursor: string | undefined;
	do {
		const page = await bucket.list({ prefix, cursor, limit: 1000 });
		for (const object of page.objects) {
			const timestamp = Number(object.key.slice(prefix.length).split('/')[0]);
			if (timestamp > cutoff) {
				return { keys: due, hasMore: false };
			}
			if (due.length >= limit) {
				return { keys: due, hasMore: true };
			}
			due.push(object.key);
		}
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
	return { keys: due, hasMore: false };
}

/**
 * One pass of the cleanup job. Each category is bounded per run, so a large backlog is worked
 * through over several runs instead of exceeding the Worker's limits. Every deletion is repeatable.
 */
export async function cleanupExpired(bucket: R2Bucket, now: number, content: R2Bucket = bucket, env?: Env): Promise<CleanupResult> {
	const result: CleanupResult = {
		expiredChests: 0,
		repairedExpiry: 0,
		abandonedSessions: 0,
		orphanCodeClaims: 0,
		orphanClaims: 0,
		orphanObjects: 0,
		revokedPurged: 0,
		sessionsRemoved: 0,
		throttlesReset: 0,
		clientThrottlesRemoved: 0,
		challengesRemoved: 0,
		deletedObjects: 0,
		backlog: { expired: false, abandoned: false, revoked: false, sessions: false, challenges: false },
		errors: [],
	};

	// 1. Expired chests. An expiry entry only removes the session's content when the session still
	//    uses this code; otherwise the entry is a leftover claim and only its own objects go.
	const expired = await listDueKeys(bucket, 'expiry/', now, CLEANUP_BATCH_LIMIT);
	result.backlog.expired = expired.hasMore;
	for (const indexKey of expired.keys) {
		const code = indexKey.split('/')[2];
		let owner: string | null = null; // session id, for the report: it is not a secret, the code is
		try {
			const manifest = await readManifest(bucket, code);
			owner = manifest?.sessionId ?? null;
			// Only a real "not found" (null) means the session is gone. A failed or unreadable read throws to the
			// handler below, which keeps everything and tries again on the next run.
			const session = manifest ? await getSessionRecord(bucket, manifest.sessionId) : null;
			const owns = session?.record.status === 'COMPLETED' && session.record.retrievalCode === code;

			const indexTimestamp = Number(indexKey.split('/')[1]);
			if (manifest && owns && (session.record.expiresAt !== indexTimestamp || manifest.expiresAt !== indexTimestamp)) {
				// The session decides. Nothing is deleted on a disagreement: bring manifest and index in line,
				// and let a later run delete the chest if it really is due.
				const truth = session.record.expiresAt;
				if (manifest.expiresAt !== truth) {
					await bucket.put(codeKey(code), JSON.stringify({ ...manifest, expiresAt: truth }), {
						httpMetadata: { contentType: 'application/json' },
					});
				}
				if (truth !== null) await bucket.put(expiryKey(truth, code), '');
				if (truth !== indexTimestamp) await deleteKeys(bucket, [indexKey]);
				result.repairedExpiry++;
				result.errors.push(`Expiry of the chest of session ${manifest.sessionId} disagreed between index, manifest and session; repaired`);
			} else if (manifest && owns) {
				result.deletedObjects += await removeSession(bucket, manifest.sessionId, session.record.multipartUploads, content);
				await deleteKeys(bucket, [codeKey(code), indexKey]);
				result.expiredChests++;
			} else {
				if (session?.record.status === 'OPEN' && now - session.record.createdAt < ORPHAN_GRACE_SECONDS) continue;
				await deleteKeys(bucket, [codeKey(code), indexKey]);
				result.orphanClaims++;
			}
		} catch (error) {
			// Named by the index entry's time, never by the retrieval code (see redactSecrets)
			result.errors.push(
				`Failed to clean up the chest due at ${indexKey.split('/')[1]}${owner ? ` (session ${owner})` : ''}: ${describeFailure(error)}`,
			);
		}
	}

	// 2. Sessions abandoned before completion (48 hours without completing)
	const abandoned = await listDueKeys(bucket, 'pending/', now - ABANDONED_SESSION_SECONDS, CLEANUP_BATCH_LIMIT);
	result.backlog.abandoned = abandoned.hasMore;
	for (const markerKey of abandoned.keys) {
		const sessionId = markerKey.split('/')[2];
		try {
			const current = await getSessionRecord(bucket, sessionId);
			if (current?.record.status === 'OPEN' || current?.record.status === 'ABANDONED') {
				// Take the session over before touching its content: OPEN -> ABANDONED is a compare-and-swap, so if a
				// Complete (or Cancel) got there first this fails or returns the newer state, and nothing is deleted
				// on the strength of the record that was read a moment ago.
				let taken: SessionRecord;
				try {
					taken = await abandonSession(bucket, sessionId, now);
				} catch (error) {
					if (error instanceof SessionError && error.code === 'INVALID_TRANSITION') {
						// It is being completed (or already is): its content is not ours to delete. Try again next run.
						const latest = await getSessionRecord(bucket, sessionId);
						if (latest?.record.status === 'COMPLETED' || latest === null) {
							await deleteKeys(bucket, [markerKey]);
						}
						continue;
					}
					throw error;
				}
				// Abandoning marks running uploads closed; whatever R2 may still hold open for them is aborted here
				const uploads = taken.multipartUploads
					.filter((entry) => entry.state !== 'COMPLETED')
					.map((entry) => ({ ...entry, state: 'ACTIVE' as const }));
				result.deletedObjects += await removeSession(bucket, sessionId, uploads, content, env, taken.target);
				result.abandonedSessions++;
			}
			if (current?.record.status === 'PUBLISHED')
				result.deletedObjects += await removeSession(
					bucket,
					sessionId,
					current.record.multipartUploads,
					content,
					env,
					current.record.target,
				);
			// Completed sessions keep their files; a leftover marker is only an index entry
			await deleteKeys(bucket, [markerKey]);
		} catch (error) {
			result.errors.push(`Failed to clean up session ${sessionId}: ${describeFailure(error)}`);
		}
	}

	// 3b. Revoked shares: finish removing what an interrupted revocation left behind
	try {
		const page = await bucket.list({ prefix: 'revoked/', limit: CLEANUP_BATCH_LIMIT });
		result.backlog.revoked = page.truncated;
		for (const marker of page.objects) {
			const sessionId = marker.key.slice('revoked/'.length);
			try {
				const current = await getSessionRecord(bucket, sessionId);
				if (current?.record.status === 'REVOKED') {
					result.deletedObjects += await purgeRevoked(bucket, current.record, content);
					result.revokedPurged++;
				} else if (current === null || now - Math.floor(marker.uploaded.getTime() / 1000) > REVOKE_GRACE_SECONDS) {
					// Nothing to purge: the record is gone, or the revocation never took hold (a marker is written just before it)
					await deleteKeys(bucket, [marker.key]);
				}
			} catch (error) {
				result.errors.push(`Failed to purge revoked share of session ${sessionId}: ${describeFailure(error)}`);
			}
		}
	} catch (error) {
		result.errors.push(`Failed to scan revoked shares: ${describeFailure(error)}`);
	}

	// 4. Owner sign-in sessions that have ended (revoked, idle, expired, or from an older owner version)
	try {
		const sessionScan: ScanState = { more: false };
		result.sessionsRemoved = await cleanupOwnerSessions(bucket, now, undefined, sessionScan);
		result.backlog.sessions = sessionScan.more;
	} catch (error) {
		result.errors.push(`Failed to clean up owner sessions: ${describeFailure(error)}`);
	}

	// 4b. Sign-in failure counters that have been quiet for a long time; locked counters are never touched
	try {
		result.throttlesReset = await cleanupThrottles(bucket, now);
		result.clientThrottlesRemoved = await cleanupClientThrottles(bucket, now);
	} catch (error) {
		result.errors.push(`Failed to reset sign-in throttles: ${describeFailure(error)}`);
	}

	// 4c. WebAuthn challenges past their expiry; live ones are never removed
	try {
		const challengeScan: ScanState = { more: false };
		result.challengesRemoved = await cleanupChallenges(bucket, now, undefined, challengeScan);
		result.backlog.challenges = challengeScan.more;
	} catch (error) {
		result.errors.push(`Failed to clean up passkey challenges: ${describeFailure(error)}`);
	}

	// 4d. Code claims that no session owns any more
	try {
		result.orphanCodeClaims = await cleanupOrphanClaims(bucket, now);
	} catch (error) {
		result.errors.push(`Failed to scan for orphaned code claims: ${describeFailure(error)}`);
	}

	// 5. Orphaned file objects: content whose session record is gone. Scanned in batches; the cursor persists.
	try {
		result.orphanObjects = await cleanupOrphanObjects(bucket, content, now, result);
	} catch (error) {
		result.errors.push(`Failed to scan for orphaned objects: ${describeFailure(error)}`);
	}

	return result;
}

const CODE_CURSOR_KEY = 'maintenance/code-claim-cursor.json';

const CODE_SCAN_BATCH = 500;

/**
 * Scans codes/ in batches (the cursor persists) and removes claims that their session does not back:
 * the session is gone, or it neither completed with this code nor is completing with it.
 */
async function cleanupOrphanClaims(bucket: R2Bucket, now: number): Promise<number> {
	const saved = await bucket.get(CODE_CURSOR_KEY);
	const cursor = saved ? (((await saved.json()) as { cursor?: string | null }).cursor ?? undefined) : undefined;
	const page = await bucket.list({ prefix: 'codes/', cursor, limit: CODE_SCAN_BATCH });

	let removed = 0;
	for (const object of page.objects) {
		const code = object.key.slice('codes/'.length);
		try {
			const manifest = await readManifest(bucket, code);
			if (!manifest) continue;
			const session = await getSessionRecord(bucket, manifest.sessionId).catch(() => 'unreadable' as const);
			if (session === 'unreadable') continue; // a corrupt record is not proof that the claim is unowned
			const owned = session?.record.status === 'COMPLETED' && session.record.retrievalCode === code;
			// Do not delete a new claim while its creator is about to commit the session.
			if (object.uploaded.getTime() / 1000 > now - ORPHAN_GRACE_SECONDS) continue;
			if (owned) continue;
			await deleteKeys(bucket, [object.key, ...(manifest.expiresAt !== null ? [expiryKey(manifest.expiresAt, code)] : [])]);
			removed++;
		} catch (error) {
			// One unreadable claim must not pin the cursor and block every later code. A corrupt
			// claim can never be served (getChest refuses invalid JSON), so it is removed; any
			// other failure is logged and retried on the next full pass.
			if (error instanceof SyntaxError) {
				await deleteKeys(bucket, [object.key]).catch(() => undefined);
				removed++;
			} else {
				console.error('Orphan claim cleanup skipped a record:', describeFailure(error));
			}
		}
	}

	await bucket.put(CODE_CURSOR_KEY, JSON.stringify({ cursor: page.truncated ? page.cursor : null }), {
		httpMetadata: { contentType: 'application/json' },
	});
	return removed;
}

async function cleanupOrphanObjects(control: R2Bucket, content: R2Bucket, now: number, result: CleanupResult): Promise<number> {
	const bucket = control;
	const saved = await bucket.get(ORPHAN_CURSOR_KEY);
	let position: { cursor?: string; startAfter?: string } = {};
	if (saved) {
		try {
			const parsed = (await saved.json()) as { cursor?: string | null; startAfter?: string | null };
			position = { cursor: parsed.cursor ?? undefined, startAfter: parsed.startAfter ?? undefined };
		} catch {
			position = {}; // an unreadable position only means starting the pass again
		}
	}

	const sessions = new Map<string, SessionRecord | null | 'unreadable'>();
	let removed = 0;
	let visited = 0;
	let finished = false;
	for (let page = 0; page < ORPHAN_SCAN_PAGES && visited < ORPHAN_SCAN_BATCH && !finished; page++) {
		const listing = await content.list({
			limit: ORPHAN_SCAN_BATCH,
			...(position.cursor ? { cursor: position.cursor } : position.startAfter !== undefined ? { startAfter: position.startAfter } : {}),
		});
		let skipTo: string | null = null;
		for (const object of listing.objects) {
			visited++;
			const [sessionId, fileId] = object.key.split('/');
			if (!UUID_PATTERN.test(sessionId)) {
				// Not session content (files/, auth/, codes/, sessions/, ...): nothing under this top-level prefix can
				// be, so the whole prefix is passed over at once instead of listed through, page after page. Every
				// key under "x/" sorts before "x0" ('/' < '0'), so listing after "x0" starts past all of them.
				skipTo = `${sessionId}0`;
				break;
			}
			if (!object.key.includes('/') || !UUID_PATTERN.test(fileId ?? '')) continue;
			if (object.uploaded.getTime() / 1000 > now - ORPHAN_GRACE_SECONDS) continue;

			if (!sessions.has(sessionId)) {
				const found = await getSessionRecord(bucket, sessionId).catch(() => 'unreadable' as const);
				sessions.set(sessionId, found === 'unreadable' ? found : (found?.record ?? null));
			}
			const session = sessions.get(sessionId);
			if (session === 'unreadable') continue; // a corrupt record is not proof that the content is unowned
			// A session that is gone owns nothing. A completed one owns exactly the files it lists.
			// A published one owns nothing under its own prefix: the bytes were copied to the data
			// storage, so any `{sessionId}/{fileId}` object left there is a staged leftover.
			const unreferenced =
				session === null || session?.status === 'PUBLISHED' || (session?.status === 'COMPLETED' && !session.fileIds?.includes(fileId));
			if (unreferenced) {
				try {
					await content.delete(object.key);
					removed++;
					result.deletedObjects++;
				} catch (error) {
					// One key that cannot be removed must not stop the pass and rewind its cursor
					console.error('Orphan object cleanup skipped a key:', describeFailure(error));
				}
			}
		}
		if (skipTo !== null) {
			position = { startAfter: skipTo };
		} else if (listing.truncated) {
			position = { cursor: listing.cursor };
		} else {
			position = {};
			finished = true;
		}
	}

	// Continue from here next run; start over once the whole bucket has been scanned
	await bucket.put(ORPHAN_CURSOR_KEY, JSON.stringify({ cursor: position.cursor ?? null, startAfter: position.startAfter ?? null }), {
		httpMetadata: { contentType: 'application/json' },
	});
	return removed;
}
