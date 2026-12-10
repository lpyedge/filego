import { collectReferences } from '../shares/source';
import { ApiError } from '../errors';
import { readJson, json } from '../http';
import { getSessionRecord, type SessionRecord, updateSession, requireOpen } from '../session';
import { abortActiveMultipart } from './store';
import { finalizeChest, normalizeTitle } from '../shares/store';
import { LIMITS } from '../limits';
import { Env, CompleteUploadRequest, ChestFile, CompleteUploadResponse, LiveReferenceEntry } from '../types';
import { isValidUUID, isValidValidityDays, getCurrentTimestamp, calculateExpiry } from '../utils';
import { dataBucket } from '../storage/buckets';
import { authorizeUploadToken } from './authorization';

export async function handleCompleteUpload(request: Request, env: Env, sessionId: string): Promise<Response> {
	const payload = await authorizeUploadToken(request, env, sessionId, { issuerMustStand: true });
	const { fileIds, validityDays, referencePaths, title: rawTitle } = await readJson<CompleteUploadRequest>(request);

	if (
		!Array.isArray(fileIds) ||
		!fileIds.every((fileId) => typeof fileId === 'string' && isValidUUID(fileId)) ||
		new Set(fileIds).size !== fileIds.length
	) {
		throw new ApiError(400, 'INVALID_REQUEST', 'Invalid file ID format');
	}

	const current = (await getSessionRecord(env.R2_STORAGE, sessionId))?.record;
	if (current?.status === 'COMPLETED') return completionResponse(current.retrievalCode as string, current.expiresAt);
	if (current?.target.kind === 'files') return handleCompleteFilesUpload(env, sessionId, fileIds);
	requireOpen(current);

	// Dropped manager paths become references owned by no session bytes: live path
	// references. They may span several providers; every entry names its own storage.
	let references: { entries: LiveReferenceEntry[]; files: ChestFile[]; storageId: string } | null = null;
	if (referencePaths !== undefined && !Array.isArray(referencePaths)) throw new ApiError(400, 'INVALID_REQUEST', 'Invalid reference list');
	if (referencePaths !== undefined && referencePaths.length > 0) {
		if (!Array.isArray(referencePaths) || referencePaths.length > LIMITS.maxBatchOperations) {
			throw new ApiError(400, 'INVALID_REQUEST', 'Invalid reference list');
		}
		const byStorage = new Map<string, Array<{ path: string; name?: unknown }>>();
		for (const item of referencePaths) {
			if (typeof item !== 'object' || item === null || typeof item.storageId !== 'string' || typeof item.path !== 'string') {
				throw new ApiError(400, 'INVALID_REQUEST', 'Invalid reference list');
			}
			const list = byStorage.get(item.storageId) ?? [];
			list.push({ path: item.path, name: (item as { name?: unknown }).name });
			byStorage.set(item.storageId, list);
		}
		const entries: LiveReferenceEntry[] = [];
		const files: ChestFile[] = [];
		let firstStorageId: string | null = null;
		let total = 0;
		for (const [storageId, paths] of byStorage) {
			if (firstStorageId === null) firstStorageId = storageId;
			const collected = await collectReferences(env, storageId, paths);
			total += collected.entries.length;
			if (total > LIMITS.maxFilesPerSession) throw new ApiError(413, 'TOO_MANY_FILES', 'Too many referenced items');
			entries.push(...collected.entries);
			files.push(...collected.files);
		}
		references = { entries, files, storageId: firstStorageId as string };
	}

	if (fileIds.length === 0 && (!references || references.files.length === 0)) {
		throw new ApiError(400, 'INVALID_REQUEST', 'Nothing to share');
	}

	if (!isValidValidityDays(validityDays)) throw new ApiError(400, 'INVALID_REQUEST', 'Invalid validity period');
	assertCompletable(current, fileIds, references !== null);
	const registered = new Map(current.files.map((file) => [file.fileId, file]));
	const files = fileIds.map((id) => registered.get(id)!);
	const shareFiles = references ? [...files, ...references.files] : files;
	const title = normalizeTitle(rawTitle);
	const code = await finalizeChest(
		env.R2_STORAGE,
		sessionId,
		{
			createdAt: payload.iat,
			files: shareFiles,
			expiresAt: calculateExpiry(validityDays),
			validityDays,
			...(title ? { title } : {}),
			...(references
				? {
						source: {
							kind: 'reference' as const,
							storageId: references.storageId,
							entries: references.entries,
						},
					}
				: {}),
		},
		dataBucket(env),
	);
	if (!code) throw new ApiError(500, 'CODE_GENERATION_FAILED', 'Failed to generate unique retrieval code');
	await abortActiveMultipart(dataBucket(env), sessionId, current.multipartUploads, env, current.target);
	const done = (await getSessionRecord(env.R2_STORAGE, sessionId))?.record;
	if (!done || done.status !== 'COMPLETED') throw new ApiError(409, 'CONFLICT', 'Share is no longer available');
	return completionResponse(code, done.expiresAt);
}

/** All managed files are already written by their upload request. Completion only closes the session. */
async function handleCompleteFilesUpload(env: Env, sessionId: string, fileIds: string[]): Promise<Response> {
	const bucket = env.R2_STORAGE;
	const now = getCurrentTimestamp();
	const record = await updateSession(
		bucket,
		sessionId,
		(current) => {
			if (current.target.kind !== 'files') throw new ApiError(400, 'INVALID_REQUEST', 'Not a managed-file upload');
			if (current.status === 'PUBLISHED') return current;
			if (current.status !== 'OPEN') throw new ApiError(409, 'CONFLICT', 'Session is closed');
			if (!fileIds.every((id) => current.files.some((file) => file.fileId === id && file.publishedPath !== undefined)))
				throw new ApiError(400, 'FILE_NOT_IN_SESSION', 'Some files were not uploaded');
			// Managed publishes take single files, not folder structures: a relative upload name
			// is written to the tree by its upload request, but closing the publish refuses it.
			if (current.files.some((file) => fileIds.includes(file.fileId) && file.publishedPath !== undefined && file.filename.includes('/')))
				throw new ApiError(400, 'INVALID_REQUEST', 'Folder paths cannot be published to managed storage');
			return { ...current, status: 'PUBLISHED', fileIds };
		},
		now,
	);
	if (record.target.kind !== 'files') throw new ApiError(400, 'INVALID_REQUEST', 'Not a managed-file upload');
	await abortActiveMultipart(dataBucket(env), sessionId, record.multipartUploads, env, record.target);
	// Pending marker remains so the completed upload record can be purged.
	return json({
		published: true,
		storageId: record.target.storageId,
		directory: record.target.directory,
		files: record.files
			.filter((file) => record.fileIds?.includes(file.fileId))
			.map((file) => ({ path: file.publishedPath, size: file.size })),
	});
}

// Every requested file must be a registered (finished) file of the session; without references,
// at least one must have content
function assertCompletable(record: SessionRecord, fileIds: string[], hasReferences: boolean): void {
	const registered = new Map(record.files.map((file) => [file.fileId, file]));
	const files = fileIds.map((fileId) => registered.get(fileId));
	if (files.some((file) => file === undefined)) {
		throw new ApiError(400, 'FILE_NOT_IN_SESSION', 'Some files do not belong to this session');
	}
	if (!hasReferences && files.every((file) => (file as ChestFile).size === 0)) {
		throw new ApiError(400, 'EMPTY_CHEST', 'Nothing to share: all files are empty');
	}
}

function completionResponse(retrievalCode: string, expiresAt: number | null): Response {
	const response: CompleteUploadResponse = {
		retrievalCode,
		expiryDate: expiresAt ? new Date(expiresAt * 1000).toISOString() : null,
	};
	return json(response);
}
