/**
 * All state lives in R2; there is no database. Key layout:
 *
 *   {sessionId}/{fileId}              file content, with filename/isText in customMetadata
 *   pending/{createdAt}/{sessionId}   marker for an open upload session, removed on completion
 *   codes/{CODE}                      chest manifest (JSON), the source of truth for retrieval
 *   expiry/{expiresAt}/{CODE}         expiry index entry for chests that are not permanent
 *
 * Timestamps are zero-padded Unix seconds, so R2's lexicographic list order is chronological
 * and the cleanup job can stop listing at the first entry that is not yet due.
 */

// Upload sessions that are never completed are removed after this long (matches the multipart JWT)
export const ABANDONED_SESSION_SECONDS = 48 * 60 * 60;

// Upper bound on chests/sessions removed per cleanup run; the rest are picked up by the next run
export const CLEANUP_BATCH_LIMIT = 200;

export const R2_DELETE_BATCH = 1000;

function timestampSegment(timestamp: number): string {
	return String(timestamp).padStart(10, '0');
}

export function fileKey(sessionId: string, fileId: string): string {
	return `${sessionId}/${fileId}`;
}

export function pendingKey(createdAt: number, sessionId: string): string {
	return `pending/${timestampSegment(createdAt)}/${sessionId}`;
}

export function codeKey(code: string): string {
	return `codes/${code}`;
}

export function expiryKey(expiresAt: number, code: string): string {
	return `expiry/${timestampSegment(expiresAt)}/${code}`;
}

// Marker for a revoked share whose content has not been removed yet; the cleanup job finishes the removal
export function revokedKey(sessionId: string): string {
	return `revoked/${sessionId}`;
}
