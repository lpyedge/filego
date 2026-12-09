import { requireOwner } from '../auth/sessions';
import { ApiError } from '../errors';
import { joinPath, validatePath, validateSegment } from '../files/paths';
import { json, declaredLength, readBoundedFormData, readJson, readBoundedBytes } from '../http';
import { LIMITS, multipartPartLimit, utf8ByteLength } from '../limits';
import {
	type UploadTarget,
	checkQuota,
	requireOpen,
	registerFiles,
	getSessionRecord,
	abandonSession,
	registerMultipartUpload,
	MultipartUploadEntry,
	type SessionRecord,
} from '../session';
import {
	openSession,
	fileUploadOptions,
	verifyStoredFile,
	abortActiveMultipart,
	StorageVerificationError,
	directTarget,
	fileRecord,
} from './store';
import { fileKey } from '../storage/keys';
import { resolveStorage, requireWritable } from '../storages';
import { dataBucket } from '../storage/buckets';
import { sendSizedStream } from '../storage/stream';
import {
	Env,
	CreateChestResponse,
	UploadFileResponse,
	CreateMultipartUploadRequest,
	CreateMultipartUploadResponse,
	ChestFile,
	UploadPartResponse,
	CompleteMultipartUploadRequest,
	CompleteMultipartUploadResponse,
} from '../types';
import { generateUUID, getCurrentTimestamp, sha256Hex, createUploadJWT, createMultipartJWT } from '../utils';
import { authorizeUpload, authorizeUploadToken, authorizeMultipart } from './authorization';

// Error responses: { "error": human-readable message, "code": stable machine-readable code }
// POST /api/upload-sessions - Owner starts an upload session and receives its upload token
export async function handleCreateUploadSession(request: Request, env: Env): Promise<Response> {
	const owner = await requireOwner(request, env.R2_STORAGE, env.JWT_SECRET, { mutating: true });

	// Optional body: {target:{kind:'files', storageId, directory}} publishes the finished upload as
	// permanent managed files instead of a share. No body (or an empty one) keeps the share behaviour.
	let target: UploadTarget = { kind: 'share' };
	const raw = await request.text();
	if (raw.trim() !== '') {
		let body: { target?: unknown };
		try {
			body = JSON.parse(raw) as { target?: unknown };
		} catch {
			throw new ApiError(400, 'INVALID_REQUEST', 'Invalid JSON body');
		}
		if (typeof body !== 'object' || body === null || Array.isArray(body)) {
			throw new ApiError(400, 'INVALID_REQUEST', 'Invalid JSON body');
		}
		if (body.target !== undefined) {
			const candidate = body.target as { kind?: unknown; storageId?: unknown; directory?: unknown };
			if (typeof candidate !== 'object' || candidate === null || candidate.kind !== 'files') {
				throw new ApiError(400, 'INVALID_REQUEST', 'Invalid upload target');
			}
			const resolved = await resolveStorage(env, candidate.storageId);
			requireWritable(resolved.info);
			target = {
				kind: 'files',
				storageId: resolved.info.id,
				directory: validatePath(candidate.directory ?? '', { allowRoot: true }),
			};
		}
	}

	const sessionId = generateUUID();
	const createdAt = getCurrentTimestamp();
	const uploadToken = await createUploadJWT(sessionId, env.JWT_SECRET, createdAt, await sha256Hex(owner.sid));
	await openSession(env.R2_STORAGE, sessionId, createdAt, target);

	const response: CreateChestResponse = {
		sessionId,
		uploadToken,
		expiresIn: 86400, // 24 hours
	};
	return json(response, 200, { 'Cache-Control': 'no-store' });
}

// POST /api/upload-sessions/:sessionId/files - Upload files
export async function handleUploadFiles(request: Request, env: Env, sessionId: string): Promise<Response> {
	await authorizeUpload(request, env, sessionId);

	const record = (await getSessionRecord(env.R2_STORAGE, sessionId))?.record;
	requireOpen(record);

	const written: string[] = [];
	try {
		// A declared body size is checked before anything is read; the real size is checked after parsing
		declaredLength(request, LIMITS.maxUploadRequestBytes);
		const formData = await readBoundedFormData(request, LIMITS.maxUploadRequestBytes);

		// Phase 1: validate every item. Nothing is written here, so a refusal leaves no object behind.
		type Planned = {
			fileId: string;
			size: number;
			filename: string;
			mimeType: string;
			isText: boolean;
			body: File | string;
		};
		const planned: Planned[] = [];

		for (const value of formData.getAll('files')) {
			if (value instanceof File) {
				const filename = value.name || 'unnamed-file';
				checkFilename(filename);
				if (value.size > LIMITS.maxSmallFileBytes) {
					throw new ApiError(413, 'FILE_TOO_LARGE', 'File is larger than the single-upload limit; use multipart upload');
				}
				planned.push({
					fileId: generateUUID(),
					size: value.size,
					filename,
					// The part's own header is the browser's word; anything that could not be a Content-Type is stored as binary
					mimeType: isValidMimeType(value.type) ? value.type : 'application/octet-stream',
					isText: false,
					body: value,
				});
			}
		}

		for (const textItem of formData.getAll('textItems')) {
			if (typeof textItem === 'string') {
				let textData: { content?: unknown; filename?: unknown } | null;
				try {
					textData = JSON.parse(textItem);
				} catch {
					throw new ApiError(400, 'INVALID_REQUEST', 'Invalid text item');
				}
				if (typeof textData !== 'object' || textData === null || typeof textData.content !== 'string') {
					throw new ApiError(400, 'INVALID_REQUEST', 'Invalid text item');
				}
				const size = utf8ByteLength(textData.content);
				if (size > LIMITS.maxTextBytes) {
					throw new ApiError(413, 'TEXT_TOO_LARGE', 'Text is larger than the limit');
				}
				const filename = typeof textData.filename === 'string' && textData.filename ? textData.filename : `text-${Date.now()}.txt`;
				checkFilename(filename);
				planned.push({ fileId: generateUUID(), size, filename, mimeType: 'text/plain', isText: true, body: textData.content });
			}
		}

		checkQuota(record, { files: planned.length, bytes: planned.reduce((sum, file) => sum + file.size, 0) });
		const target = record.target;
		if (target?.kind === 'files') {
			const driver = await directTarget(env, target);
			const registered: ChestFile[] = [];
			// Sequential within this request: a failed batch never deletes files already saved.
			for (const file of planned) {
				// Managed trees keep the upload's relative structure; every segment was already
				// checked, so the joined path only needs the whole-path limits re-applied.
				const path = target.directory === '' ? validatePath(file.filename) : validatePath(`${target.directory}/${file.filename}`);
				const body = file.body instanceof File ? file.body.stream() : new Blob([file.body]).stream();
				await driver.writeNew(path, body, file.size, file.mimeType);
				registered.push({ ...fileRecord(file.fileId, file), publishedPath: path });
			}
			await registerFiles(env.R2_STORAGE, sessionId, registered);
			return json({ uploadedFiles: registered.map(({ fileId, filename, isText }) => ({ fileId, filename, isText })) });
		}

		// Phase 3: write. Every started write is waited for, so nothing is still running when we clean up or return.
		const outcomes = await Promise.allSettled(
			planned.map((file) => {
				const key = fileKey(sessionId, file.fileId);
				written.push(key);
				const body = file.body instanceof File ? file.body.stream() : file.body;
				return dataBucket(env).put(key, body, fileUploadOptions(file));
			}),
		);
		const failed = outcomes.find((outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected');
		if (failed) {
			throw failed.reason;
		}

		// Only size-checked files are registered; a file that is missing or truncated fails the whole upload
		const registered = await Promise.all(planned.map((file) => verifyStoredFile(dataBucket(env), sessionId, file.fileId, file)));
		await registerFiles(env.R2_STORAGE, sessionId, registered);

		const response: UploadFileResponse = {
			uploadedFiles: planned.map((file) => ({ fileId: file.fileId, filename: file.filename, isText: file.isText })),
		};
		return json(response);
	} catch (error) {
		// Remove what this request wrote (best effort; the orphan scan catches the rest), then free the lease
		if (written.length > 0) {
			await dataBucket(env)
				.delete(written)
				.catch(() => undefined);
		}
		throw error;
	}
}

/**
 * A MIME type as the browser reports it: `type/subtype` with optional parameters, printable ASCII, bounded. It becomes
 * the Content-Type of every later download, so anything that could not be a header value is refused at intake.
 */
function isValidMimeType(value: unknown): value is string {
	return (
		typeof value === 'string' &&
		value.length <= 255 &&
		!/[^\x20-\x7e]/.test(value) &&
		/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*( *; *[a-z0-9!#$&^_.+-]+=("[\x20-\x7e]*"|[a-z0-9!#$&^_.+-]+))*$/i.test(value)
	);
}

function checkFilename(filename: string): void {
	if (typeof filename !== 'string') {
		throw new ApiError(400, 'INVALID_REQUEST', 'Invalid filename');
	}
	if (utf8ByteLength(filename) > LIMITS.maxFilenameBytes) {
		throw new ApiError(400, 'FILENAME_TOO_LONG', 'File name is too long');
	}
	// Share filenames may be relative paths (plans/note.txt) so a dropped folder keeps its
	// structure; every segment follows the same single-name rule (no dot names, no control
	// characters, no reserved names), which also rejects absolute paths, parent escapes and
	// backslashes. A name that can never be published is refused before a single byte is staged.
	for (const segment of filename.split('/')) {
		validateSegment(segment);
	}
}

// POST /api/upload-sessions/:sessionId/complete - Complete upload and generate retrieval code
// POST /api/upload-sessions/:sessionId/cancel - Abandon an upload session; its unfinished multipart uploads are aborted
export async function handleCancelUpload(request: Request, env: Env, sessionId: string): Promise<Response> {
	const token = await authorizeUploadToken(request, env, sessionId, { issuerMustStand: false });
	// Read the uploads before abandoning: abandoning marks them closed, and they still have to be aborted in R2
	const before = await getSessionRecord(env.R2_STORAGE, sessionId);
	if (!before) {
		throw new ApiError(404, 'SESSION_NOT_FOUND', 'Session not found or already completed');
	}
	await abandonSession(env.R2_STORAGE, sessionId);
	await abortActiveMultipart(dataBucket(env), sessionId, before.record.multipartUploads, env, before.record.target);
	return json({ cancelled: true, createdAt: token.iat });
}

// POST /api/upload-sessions/:sessionId/multipart/create - Create multipart upload
export async function handleCreateMultipartUpload(request: Request, env: Env, sessionId: string): Promise<Response> {
	const session = await authorizeUpload(request, env, sessionId);
	const { filename, mimeType, fileSize } = await readJson<CreateMultipartUploadRequest>(request);

	if (!filename || !fileSize || fileSize <= 0 || !Number.isInteger(fileSize)) {
		throw new ApiError(400, 'INVALID_REQUEST', 'Invalid multipart upload parameters');
	}
	if (!isValidMimeType(mimeType)) {
		throw new ApiError(400, 'INVALID_REQUEST', 'Invalid MIME type');
	}
	checkFilename(filename);
	if (fileSize > LIMITS.maxMultipartFileBytes) {
		throw new ApiError(413, 'FILE_TOO_LARGE', 'File is larger than the limit');
	}
	// Capabilities bind the server, not just the UI: a files-target session may not stage a file
	// its target storage declares it cannot hold. WebDAV is staged in R2 before its final PUT.
	const sessionRecord = (await getSessionRecord(env.R2_STORAGE, sessionId))?.record;
	if (sessionRecord?.target.kind === 'files') {
		const targetInfo = (await resolveStorage(env, sessionRecord.target.storageId)).info;
		if (fileSize > targetInfo.capabilities.maxFileBytes) {
			throw new ApiError(413, 'FILE_TOO_LARGE', 'File is larger than the target storage accepts');
		}
	}

	const fileId = generateUUID();
	const target = sessionRecord?.target;
	const driver = target?.kind === 'files' ? await directTarget(env, target) : undefined;
	const native = driver?.multipart;
	const directPath = native && target?.kind === 'files' ? joinPath(target.directory, filename) : undefined;
	const staged =
		directPath === undefined
			? await dataBucket(env).createMultipartUpload(fileKey(sessionId, fileId), fileUploadOptions({ filename, mimeType, isText: false }))
			: undefined;
	const uploadId = staged ? staged.uploadId : await native!.create(directPath!, mimeType);

	// Record the upload before handing out its token; if the session cannot take it (state or quota), drop the R2 upload
	try {
		await registerMultipartUpload(env.R2_STORAGE, sessionId, {
			fileId,
			uploadId,
			...(directPath === undefined ? {} : { directPath }),
			state: 'ACTIVE',
			createdAt: getCurrentTimestamp(),
			size: fileSize,
		});
	} catch (error) {
		await (staged ? staged.abort() : native!.abort(directPath!, uploadId)).catch(() => undefined);
		throw error;
	}

	const response: CreateMultipartUploadResponse = {
		fileId,
		// The raw R2 uploadId stays server-side inside a signed token
		uploadId: await createMultipartJWT(sessionId, fileId, uploadId, filename, mimeType, fileSize, env.JWT_SECRET, session.exp, session.osh),
	};
	return json(response);
}

// Only completed files are registered. Parts never write session state.
async function withActiveMultipart<T>(
	env: Env,
	sessionId: string,
	fileId: string,
	uploadId: string,
	action: (entry: MultipartUploadEntry, record: SessionRecord) => Promise<T>,
	onSuccess?: (result: T) => { files: ChestFile[]; closeState: 'COMPLETED' | 'ABORTED' },
	alreadyInState?: { state: 'ABORTED'; result: T },
): Promise<T> {
	const record = (await getSessionRecord(env.R2_STORAGE, sessionId))?.record;
	requireOpen(record);
	const entry = record.multipartUploads.find((candidate) => candidate.fileId === fileId);
	if (!entry) throw new ApiError(404, 'UPLOAD_NOT_FOUND', 'Multipart upload not found');
	if (entry.uploadId !== uploadId) throw new ApiError(403, 'TOKEN_MISMATCH', 'Token does not match upload session');
	if (alreadyInState && entry.state === alreadyInState.state) return alreadyInState.result;
	if (entry.state !== 'ACTIVE') throw new ApiError(409, 'MULTIPART_CLOSED', 'This multipart upload was already completed or aborted');
	const result = await action(entry, record);
	const outcome = onSuccess?.(result);
	if (outcome) await registerFiles(env.R2_STORAGE, sessionId, outcome.files, { fileId, state: outcome.closeState });
	return result;
}

// PUT /api/upload-sessions/:sessionId/multipart/:fileId/parts/:partNumber - Upload part
export async function handleUploadPart(
	request: Request,
	env: Env,
	sessionId: string,
	fileId: string,
	partNumber: number,
): Promise<Response> {
	const payload = await authorizeMultipart(request, env, sessionId, fileId, { issuerMustStand: false });

	if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > LIMITS.maxPartsPerUpload) {
		throw new ApiError(400, 'INVALID_REQUEST', 'Invalid part number');
	}
	// One part is never larger than a single part or the file itself. Part sizes are the
	// client's choice (only the completed total is verified against the declaration), so no
	// fixed chunk size is assumed here: any non-empty body within the ceiling is accepted.
	const partLimit = multipartPartLimit(payload.fileSize);
	if (partLimit <= 0) throw new ApiError(400, 'INVALID_REQUEST', 'Part number exceeds the declared file size');
	const length = declaredLength(request, partLimit);
	const stream = request.body;
	if (!stream || (request.headers.has('Content-Length') && length <= 0)) throw new ApiError(400, 'SIZE_MISMATCH', 'Invalid part size');

	// A part does not register or publish a file. The signed token and one read of
	// the ACTIVE upload are enough; completion/cancellation retain their CAS guards.
	// In particular no two session JSON writes are needed for every part.
	const active = async () => {
		const record = (await getSessionRecord(env.R2_STORAGE, sessionId))?.record;
		if (record?.status !== 'OPEN') throw new ApiError(404, 'SESSION_NOT_FOUND', 'Upload session is closed');
		const entry = record.multipartUploads.find((candidate) => candidate.fileId === fileId);
		if (!entry) throw new ApiError(404, 'UPLOAD_NOT_FOUND', 'Multipart upload not found');
		if (entry.uploadId !== payload.uploadId) throw new ApiError(403, 'TOKEN_MISMATCH', 'Token does not match upload session');
		if (entry.state !== 'ACTIVE') throw new ApiError(409, 'MULTIPART_CLOSED', 'This multipart upload was already completed or aborted');
		return { entry, target: record.target };
	};
	const { entry, target } = await active();
	if (entry.directPath !== undefined) {
		const native = (await directTarget(env, target)).multipart;
		if (!native) throw new ApiError(409, 'STORAGE_CHANGED', 'Target no longer supports multipart');
		try {
			// The declared length (when present and valid) streams through untouched; an
			// undeclared body is read within the same ceiling and must not be empty.
			if (length > 0 && typeof FixedLengthStream === 'function') {
				return json(await native.part(entry.directPath, entry.uploadId, partNumber, stream, length));
			}
			const buffered = new Uint8Array(await readBoundedBytes(request, partLimit));
			if (buffered.byteLength === 0) throw new ApiError(400, 'SIZE_MISMATCH', 'Invalid part size');
			return json(await native.part(entry.directPath, entry.uploadId, partNumber, buffered, buffered.byteLength));
		} catch (error) {
			await active();
			throw error;
		}
	}
	const multipartUpload = dataBucket(env).resumeMultipartUpload(fileKey(sessionId, fileId), payload.uploadId);
	const uploadedPart = await (async () => {
		try {
			if (length > 0 && typeof FixedLengthStream === 'function') {
				return await sendSizedStream(stream, length, (body) => multipartUpload.uploadPart(partNumber, body));
			}
			// Clients without Content-Length and the Node runtime use the
			// existing bounded reader. It never reads more than one part; an empty
			// part is refused, and the completed total is verified at completion.
			const body = await readBoundedBytes(request, partLimit);
			if (body.byteLength === 0) throw new ApiError(400, 'SIZE_MISMATCH', 'Invalid part size');
			return await multipartUpload.uploadPart(partNumber, body);
		} catch (error) {
			// An abort/complete may have invalidated the upload after the initial read.
			// Report its closed state rather than a generic storage exception.
			await active();
			throw error;
		}
	})();

	const response: UploadPartResponse = {
		etag: uploadedPart.etag,
		partNumber,
	};
	return json(response);
}

// Validates the part list before it reaches R2
function validateParts(parts: unknown): { partNumber: number; etag: string }[] {
	if (!Array.isArray(parts) || parts.length === 0 || parts.length > LIMITS.maxPartsPerUpload) {
		throw new ApiError(400, 'INVALID_REQUEST', 'Invalid parts array');
	}
	const seen = new Set<number>();
	for (const part of parts) {
		if (typeof part !== 'object' || part === null || Array.isArray(part)) {
			throw new ApiError(400, 'INVALID_REQUEST', 'Invalid part');
		}
		const { partNumber, etag } = part as { partNumber?: unknown; etag?: unknown };
		if (!Number.isInteger(partNumber) || (partNumber as number) < 1 || (partNumber as number) > LIMITS.maxPartsPerUpload) {
			throw new ApiError(400, 'INVALID_REQUEST', 'Invalid part number');
		}
		if (typeof etag !== 'string' || etag.length === 0 || etag.length > 256) {
			throw new ApiError(400, 'INVALID_REQUEST', 'Invalid part etag');
		}
		if (seen.has(partNumber as number)) {
			throw new ApiError(400, 'INVALID_REQUEST', 'Duplicate part number');
		}
		seen.add(partNumber as number);
	}
	return (parts as { partNumber: number; etag: string }[])
		.map(({ partNumber, etag }) => ({ partNumber, etag }))
		.sort((a, b) => a.partNumber - b.partNumber);
}

// POST /api/upload-sessions/:sessionId/multipart/:fileId/complete - Complete multipart upload
export async function handleCompleteMultipartUpload(request: Request, env: Env, sessionId: string, fileId: string): Promise<Response> {
	const payload = await authorizeMultipart(request, env, sessionId, fileId, { issuerMustStand: true });
	const { parts } = await readJson<CompleteMultipartUploadRequest>(request, LIMITS.maxMultipartCompleteJsonBytes);
	const sortedParts = validateParts(parts);
	// Parts are numbered from 1 with no gaps; their sizes were the client's choice, so no
	// fixed count is assumed here. The assembled total is verified against the declaration below.
	if (sortedParts.some((part, i) => part.partNumber !== i + 1))
		throw new ApiError(400, 'INVALID_REQUEST', 'All multipart parts are required');

	const registered = await withActiveMultipart(
		env,
		sessionId,
		fileId,
		payload.uploadId,
		async (entry, record) => {
			if (entry.directPath !== undefined) {
				const native = (await directTarget(env, record.target)).multipart;
				if (!native) throw new ApiError(409, 'STORAGE_CHANGED', 'Target no longer supports multipart');
				await native.complete(entry.directPath, entry.uploadId, sortedParts, payload.fileSize);
				return {
					...fileRecord(fileId, { size: payload.fileSize, filename: payload.filename, mimeType: payload.mimeType, isText: false }),
					publishedPath: entry.directPath,
				};
			}
			const multipartUpload = dataBucket(env).resumeMultipartUpload(fileKey(sessionId, fileId), payload.uploadId);
			await multipartUpload.complete(sortedParts);
			try {
				const file = await verifyStoredFile(dataBucket(env), sessionId, fileId, {
					size: payload.fileSize,
					filename: payload.filename,
					mimeType: payload.mimeType,
					isText: false,
				});
				if (record.target.kind !== 'files') return file;
				const key = fileKey(sessionId, fileId);
				const path = joinPath(record.target.directory, file.filename);
				const driver = await directTarget(env, record.target);
				const object = await dataBucket(env).get(key);
				if (!object) throw new ApiError(503, 'STORAGE_UNAVAILABLE', 'Staged file is missing');
				await driver.writeNew(path, object.body, file.size, file.mimeType);
				await dataBucket(env)
					.delete(key)
					.catch(() => undefined);
				return { ...file, publishedPath: path };
			} catch (error) {
				if (error instanceof StorageVerificationError && error.reason === 'size-mismatch') {
					// The declared size does not match what was uploaded; remove the object instead of storing it
					await dataBucket(env)
						.delete(fileKey(sessionId, fileId))
						.catch(() => undefined);
					await registerFiles(env.R2_STORAGE, sessionId, [], { fileId, state: 'ABORTED' }).catch(() => undefined);
					throw new ApiError(400, 'SIZE_MISMATCH', 'Uploaded size does not match the declared file size');
				}
				throw error;
			}
		},
		(file) => ({ files: [file], closeState: 'COMPLETED' }),
	);

	const response: CompleteMultipartUploadResponse = {
		fileId,
		filename: registered.filename,
	};
	return json(response);
}

// POST /api/upload-sessions/:sessionId/multipart/:fileId/abort - Abort an unfinished multipart upload
export async function handleAbortMultipartUpload(request: Request, env: Env, sessionId: string, fileId: string): Promise<Response> {
	const payload = await authorizeMultipart(request, env, sessionId, fileId, { issuerMustStand: false });

	// Aborting twice is harmless: the first abort already closed the upload
	const outcome = await withActiveMultipart(
		env,
		sessionId,
		fileId,
		payload.uploadId,
		async (entry, record) => {
			if (entry.directPath !== undefined) {
				const native = (await directTarget(env, record.target, true)).multipart;
				if (native) await native.abort(entry.directPath, entry.uploadId);
			} else await dataBucket(env).resumeMultipartUpload(fileKey(sessionId, fileId), payload.uploadId).abort();
			return true;
		},
		() => ({ files: [], closeState: 'ABORTED' }),
		{ state: 'ABORTED', result: true },
	);
	return json({ fileId, aborted: outcome });
}
