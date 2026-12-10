import { type UploadTarget, createSessionRecord, getSessionRecord, SessionError, MultipartUploadEntry, sessionKey } from '../session';
import { pendingKey, fileKey, R2_DELETE_BATCH } from '../storage/keys';
import { resolveDriver } from '../drivers/resolve';
import { ApiError } from '../errors';
import type { Env } from '../types';
import { ChestFile } from '../types';

// --- Upload sessions ---

// The session record is authoritative; the pending/ marker only lets the cleanup job find the session
export async function openSession(bucket: R2Bucket, sessionId: string, createdAt: number, target?: UploadTarget): Promise<void> {
	await createSessionRecord(bucket, { sessionId, createdAt, target });
	await bucket.put(pendingKey(createdAt, sessionId), '');
}

export async function closeSession(bucket: R2Bucket, sessionId: string, createdAt: number): Promise<void> {
	await bucket.delete(pendingKey(createdAt, sessionId));
}

export async function isSessionOpen(bucket: R2Bucket, sessionId: string): Promise<boolean> {
	try {
		return (await getSessionRecord(bucket, sessionId))?.record.status === 'OPEN';
	} catch (error) {
		if (error instanceof SessionError && error.code === 'CORRUPT_RECORD') {
			return false;
		}
		throw error;
	}
}

// --- Files ---
export interface FileMetadata {
	filename: string;
	mimeType: string;
	isText: boolean;
}

export function fileUploadOptions(meta: FileMetadata): R2PutOptions & R2MultipartOptions {
	return {
		httpMetadata: { contentType: meta.mimeType },
		customMetadata: {
			filename: encodeURIComponent(meta.filename),
			isText: meta.isText ? '1' : '0',
		},
	};
}

function getFileExtension(filename: string): string | null {
	const lastDot = filename.lastIndexOf('.');
	return lastDot > 0 ? filename.substring(lastDot + 1) : null;
}

export class StorageVerificationError extends Error {
	constructor(readonly reason: 'missing' | 'size-mismatch') {
		super(`Stored file failed verification: ${reason}`);
	}
}

/**
 * Checks that a finished write really stored the bytes it was supposed to store, and returns the file
 * record to register. A missing object or a size mismatch is an error, never a silent success.
 */
export async function verifyStoredFile(
	bucket: R2Bucket,
	sessionId: string,
	fileId: string,
	expected: { size: number; filename: string; mimeType: string; isText: boolean },
): Promise<ChestFile> {
	const object = await bucket.head(fileKey(sessionId, fileId));
	if (!object) {
		throw new StorageVerificationError('missing');
	}
	if (object.size !== expected.size) {
		throw new StorageVerificationError('size-mismatch');
	}
	return fileRecord(fileId, expected);
}

export function fileRecord(fileId: string, expected: FileMetadata & { size: number }): ChestFile {
	return {
		fileId,
		filename: expected.filename,
		size: expected.size,
		mimeType: expected.mimeType,
		isText: expected.isText,
		fileExtension: getFileExtension(expected.filename),
	};
}

// Deletes the session's file objects that the completed share does not list. Only used once the session is COMPLETED.
export async function removeUnreferencedObjects(
	bucket: R2Bucket,
	sessionId: string,
	fileIds: readonly string[],
	// Session content; defaults to the control bucket
	content: R2Bucket = bucket,
): Promise<number> {
	const keep = new Set(fileIds.map((fileId) => fileKey(sessionId, fileId)));
	const stray = (await listSessionKeys(content, sessionId)).filter((key) => !keep.has(key));
	await deleteKeys(content, stray);
	return stray.length;
}

/**
 * Aborts the R2 multipart uploads that are still ACTIVE for a session. Used when the session is
 * completed or cleaned up, so unfinished uploads cannot linger in R2. An upload that R2 no longer
 * knows about is already gone, so that case is not an error.
 */
/** Resolve the same target for every native upload request. Resolution is live by id. */
export async function directTarget(env: Env, target: UploadTarget, forAbort = false) {
	if (target.kind !== 'files') throw new ApiError(400, 'INVALID_REQUEST', 'Not a managed-files upload');
	const { driver } = await resolveDriver(env, target.storageId);
	if (!forAbort && !driver.features.writable) throw new ApiError(403, 'STORAGE_READ_ONLY', 'The storage is read-only');
	return driver;
}

export async function abortActiveMultipart(
	bucket: R2Bucket,
	sessionId: string,
	entries: readonly MultipartUploadEntry[],
	env?: Env,
	target?: UploadTarget,
): Promise<void> {
	for (const entry of entries) {
		if (entry.state !== 'ACTIVE') continue;
		if (entry.directPath !== undefined) {
			if (env && target)
				await (async () => {
					const driver = await directTarget(env, target, true);
					await driver.multipart?.abort(entry.directPath!, entry.uploadId);
				})().catch((error) => {
					// Still best-effort: the upload is abandoned either way, but the failure stays visible in logs
					console.error(
						`Multipart abort for session ${sessionId} (file ${entry.fileId}) did not complete:`,
						error instanceof Error ? error.message : error,
					);
				});
			continue; // Never abort a target upload against the staging bucket.
		}
		await bucket
			.resumeMultipartUpload(fileKey(sessionId, entry.fileId), entry.uploadId)
			.abort()
			.catch((error) => {
				// Still best-effort: the upload is abandoned either way, but the failure stays visible in logs
				console.error(
					`Multipart abort for session ${sessionId} (file ${entry.fileId}) did not complete:`,
					error instanceof Error ? error.message : error,
				);
			});
	}
}

export async function deleteKeys(bucket: R2Bucket, keys: string[]): Promise<void> {
	for (let i = 0; i < keys.length; i += R2_DELETE_BATCH) {
		await bucket.delete(keys.slice(i, i + R2_DELETE_BATCH));
	}
}

async function listSessionKeys(bucket: R2Bucket, sessionId: string): Promise<string[]> {
	const keys: string[] = [];
	let cursor: string | undefined;
	do {
		const page = await bucket.list({ prefix: `${sessionId}/`, cursor });
		keys.push(...page.objects.map((object) => object.key));
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
	return keys;
}

// Removes a session's content and its record. Only called when nothing refers to the content any more.
export async function removeSession(
	bucket: R2Bucket,
	sessionId: string,
	multipartUploads: MultipartUploadEntry[],
	// Session content ({sessionId}/* blobs and their multipart uploads); defaults to the
	// control bucket
	content: R2Bucket = bucket,
	env?: Env,
	target?: UploadTarget,
): Promise<number> {
	await abortActiveMultipart(content, sessionId, multipartUploads, env, target);
	const sessionKeys = await listSessionKeys(content, sessionId);
	// The record goes last among the session's objects: without it the session cannot be mistaken for live
	await deleteKeys(content, sessionKeys);
	await deleteKeys(bucket, [sessionKey(sessionId)]);
	return sessionKeys.length;
}
