import { ApiError } from '../errors';
import { resolveDriver, type Driver } from '../drivers/resolve';
import type { UploadPart } from '../drivers/write';
import type { Env } from '../types';
import { getCurrentTimestamp, signJWT, verifyJWT } from '../utils';
import { requireWritable } from '../storages';
import { assertConsistentRead } from './browse';
import type { FileEntry, RangeResult } from './model';
import { LIMITS } from '../limits';

export const TRANSFER_LIMITS = { partBytes: 64 * 1024 * 1024, partsPerStep: 4, singleWriteMaxBytes: 20 * 1024 * 1024 };
interface TransferInput {
	kind: 'copy' | 'move';
	storageId: string;
	targetStorageId: string;
	source: string;
	target: string;
	expectedVersion?: string;
	cursor?: string;
	abort?: boolean;
	operationId: string;
	overwrite?: boolean;
}
interface CursorScope {
	iat: number;
	exp: number;
	kind: TransferInput['kind'];
	storageId: string;
	targetStorageId: string;
	source: string;
	target: string;
	operationId: string;
	size: number;
	version?: string;
	modifiedAt?: string;
	mimeType?: string;
}
interface Cursor extends CursorScope {
	type: 'file-transfer';
	uploadId: string;
	partBytes: number;
	parts: UploadPart[];
	serverCopy?: boolean;
	overwrite?: boolean;
}
interface DeleteCursor extends CursorScope {
	type: 'file-transfer-delete';
	destinationVersion?: string;
	destinationModifiedAt?: string;
}
export interface TransferView {
	operationId: string;
	kind: string;
	source: string;
	target: string;
	size: number;
	state: 'continue' | 'done' | 'cancelled';
	copiedBytes: number;
	error: null;
	cursor?: string;
	stage?: 'delete';
}
async function loadCursor(input: TransferInput, secret: string): Promise<Cursor | DeleteCursor | undefined> {
	if (!input.cursor) return undefined;
	try {
		const signed: unknown = await verifyJWT(input.cursor, secret);
		const cursor = signed as Cursor | DeleteCursor;
		if (
			(cursor.type !== 'file-transfer' && cursor.type !== 'file-transfer-delete') ||
			cursor.kind !== input.kind ||
			cursor.storageId !== input.storageId ||
			cursor.targetStorageId !== input.targetStorageId ||
			cursor.source !== input.source ||
			cursor.target !== input.target ||
			cursor.operationId !== input.operationId
		)
			throw new Error('Cursor scope mismatch');
		if (cursor.type === 'file-transfer-delete') {
			if (cursor.kind !== 'move' || !Number.isSafeInteger(cursor.size) || cursor.size < 0) throw new Error('Invalid delete cursor');
			return cursor;
		}
		// The remaining fields were generated and signed by this server. Check version-independent bounds too.
		if (
			!Number.isSafeInteger(cursor.size) ||
			cursor.size < 1 ||
			!Number.isInteger(cursor.partBytes) ||
			cursor.partBytes < 1 ||
			cursor.partBytes > (cursor.serverCopy ? 1024 : 64) * 1024 * 1024 ||
			!Array.isArray(cursor.parts) ||
			cursor.parts.length >= Math.ceil(cursor.size / cursor.partBytes) ||
			cursor.parts.some((part, i) => part.partNumber !== i + 1 || typeof part.etag !== 'string')
		)
			throw new Error('Invalid cursor');
		return cursor;
	} catch {
		throw new ApiError(400, 'INVALID_CURSOR', 'Invalid or expired transfer cursor; retry the file');
	}
}
function checkSource(
	source: FileEntry | null,
	expected?: { size?: number; version?: string; modifiedAt?: string },
): asserts source is FileEntry & { size: number } {
	if (!source) throw new ApiError(404, 'FILE_NOT_FOUND', 'Source file not found');
	if (source.kind !== 'file' || !Number.isSafeInteger(source.size) || source.size! < 0)
		throw new ApiError(400, 'INVALID_PATH', 'Only files with a known size can be transferred');
	if (
		expected &&
		((expected.size !== undefined && source.size !== expected.size) ||
			(expected.version !== undefined && source.version !== expected.version) ||
			(expected.modifiedAt !== undefined && source.modifiedAt !== expected.modifiedAt))
	)
		throw new ApiError(409, 'FILE_VERSION_CHANGED', 'The source file changed; retry the transfer');
}
async function readSource(driver: Driver, source: FileEntry, range: RangeResult) {
	const read = await driver.read(source.path, range);
	if (!read) throw new ApiError(404, 'FILE_NOT_FOUND', 'Source file not found');
	await assertConsistentRead(source, read, range);
	if (range.kind === 'range' && !read.range) {
		await read.body?.cancel().catch(() => undefined);
		throw new ApiError(501, 'CAPABILITY_NOT_SUPPORTED', 'The source server did not honor the requested byte range');
	}
	return read.body;
}

/** Owner-driven transfer; progress is authenticated in the returned cursor, without a persistent server task. */
export async function transferFile(env: Env, input: TransferInput): Promise<TransferView> {
	const loaded = await loadCursor(input, env.JWT_SECRET);
	let cursor = loaded?.type === 'file-transfer' ? loaded : undefined;
	const view = (state: TransferView['state'], size: number, copiedBytes: number, token?: string): TransferView => ({
		operationId: input.operationId,
		kind: input.kind,
		source: input.source,
		target: input.target,
		size,
		copiedBytes,
		state,
		error: null,
		...(token ? { cursor: token } : {}),
	});
	const dst = await resolveDriver(env, input.targetStorageId);
	// Resolution is live by id.
	const native = dst.driver.multipart;
	if (input.abort) {
		if (!cursor || !native) throw new ApiError(400, 'INVALID_CURSOR', 'A multipart transfer cursor is required');
		await native.abort(input.target, cursor.uploadId);
		return view('cancelled', cursor.size, 0);
	}
	requireWritable(dst.resolved.info);
	try {
		const src = await resolveDriver(env, input.storageId);
		if (input.storageId === input.targetStorageId && input.source === input.target)
			throw new ApiError(409, 'PATH_CONFLICT', 'Source and destination are the same path');
		if (input.kind === 'move') requireWritable(src.resolved.info);
		if (loaded && cursor && !native) throw new ApiError(409, 'STORAGE_CHANGED', 'Storage changed during the transfer');
		const source = await src.driver.stat(input.source);
		if (loaded?.type === 'file-transfer-delete') {
			const target = await dst.driver.stat(input.target);
			if (
				target?.kind !== 'file' ||
				target.size !== loaded.size ||
				(loaded.destinationVersion !== undefined && target.version !== loaded.destinationVersion) ||
				(loaded.destinationModifiedAt !== undefined && target.modifiedAt !== loaded.destinationModifiedAt)
			)
				throw new ApiError(409, 'PATH_CONFLICT', 'The copied destination changed; inspect both paths before deleting the source');
			if (source) {
				checkSource(source, loaded);
				await src.driver.delete(input.source, { expectedVersion: source.version, recursive: false });
			}
			return view('done', loaded.size, loaded.size);
		}
		if (source?.kind === 'directory') {
			if (loaded || input.kind !== 'move' || input.storageId !== input.targetStorageId)
				throw new ApiError(422, 'CAPABILITY_NOT_SUPPORTED', 'Use the directory transfer queue');
			if (input.source === input.target || input.target.startsWith(`${input.source}/`) || input.source.startsWith(`${input.target}/`))
				throw new ApiError(409, 'PATH_CONFLICT', 'Directory paths overlap');
			if (!(await src.driver.nativeMoveDirectory(input.source, input.target)))
				throw new ApiError(422, 'CAPABILITY_NOT_SUPPORTED', 'Use the directory transfer queue');
			if ((await dst.driver.stat(input.target))?.kind !== 'directory' || (await src.driver.stat(input.source)))
				throw new ApiError(503, 'STORAGE_UNAVAILABLE', 'Directory move could not be verified; inspect both paths');
			return view('done', 0, 0);
		}
		checkSource(source, cursor ?? { version: input.expectedVersion });
		if (source.size > dst.driver.features.maxFileBytes)
			throw new ApiError(413, 'FILE_TOO_LARGE', 'File is larger than the destination accepts');
		const overwrite = cursor ? cursor.overwrite === true : input.overwrite === true;
		const existing = await dst.driver.stat(input.target);
		if (existing && (!overwrite || existing.kind !== 'file')) throw new ApiError(409, 'PATH_CONFLICT', 'The destination already exists');
		if (
			!overwrite &&
			!cursor &&
			input.storageId === input.targetStorageId &&
			(await src.driver.nativeTransfer(input.kind, input.source, input.target, source.version))
		) {
			const written = await dst.driver.stat(input.target);
			if (written?.kind !== 'file' || written.size !== source.size || (input.kind === 'move' && (await src.driver.stat(input.source))))
				throw new ApiError(503, 'STORAGE_UNAVAILABLE', 'The destination could not be verified; check it before retrying');
			return view('done', source.size, source.size);
		}
		const copiedNatively =
			!overwrite &&
			!cursor &&
			input.kind === 'move' &&
			input.storageId === input.targetStorageId &&
			src.driver.features.nativeCopy &&
			(await src.driver.nativeTransfer('copy', input.source, input.target, source.version));
		if (!copiedNatively) {
			const serverCopy = !cursor && !!native?.copyPart && input.storageId === input.targetStorageId && source.size > 5 * 1024 ** 3;
			if (cursor || serverCopy || (native && src.driver.features.rangeRead && source.size > TRANSFER_LIMITS.singleWriteMaxBytes)) {
				if (!native) throw new ApiError(501, 'CAPABILITY_NOT_SUPPORTED', 'The destination does not support multipart');
				if (!cursor) {
					const partBytes = serverCopy ? 1024 ** 3 : TRANSFER_LIMITS.partBytes;
					if (Math.ceil(source.size / partBytes) > LIMITS.maxPartsPerUpload)
						throw new ApiError(413, 'FILE_TOO_LARGE', 'Too many transfer parts');
					const now = getCurrentTimestamp();
					cursor = {
						type: 'file-transfer',
						iat: now,
						exp: now + 86400,
						kind: input.kind,
						storageId: input.storageId,
						targetStorageId: input.targetStorageId,
						source: input.source,
						target: input.target,
						operationId: input.operationId,
						size: source.size,
						version: source.version,
						modifiedAt: source.modifiedAt,
						mimeType: source.mimeType,
						uploadId: await native.create(input.target, source.mimeType, overwrite),
						partBytes,
						parts: [],
						overwrite,
						...(serverCopy ? { serverCopy: true } : {}),
					};
				}
				let offset = cursor.parts.length * cursor.partBytes;
				let streamedWhole = false;
				for (let step = 0; step < TRANSFER_LIMITS.partsPerStep && offset < cursor.size; step++) {
					const length = Math.min(cursor.partBytes, cursor.size - offset);
					if (cursor.serverCopy) {
						if (!native.copyPart) throw new ApiError(501, 'CAPABILITY_NOT_SUPPORTED', 'Native copy is not available');
						try {
							cursor.parts.push(
								await native.copyPart(input.source, input.target, cursor.uploadId, cursor.parts.length + 1, offset, length, cursor.version),
							);
						} catch (error) {
							if (!(error instanceof ApiError) || error.code !== 'CAPABILITY_NOT_SUPPORTED') throw error;
							// A definite unsupported response has no committed destination. Restart once with streamed parts.
							await native.abort(input.target, cursor.uploadId);
							cursor = {
								...cursor,
								uploadId: await native.create(input.target, source.mimeType, overwrite),
								serverCopy: false,
								partBytes: TRANSFER_LIMITS.partBytes,
								parts: [],
							};
							return view('continue', cursor.size, 0, await signJWT(cursor, env.JWT_SECRET));
						}
					} else {
						let body: ReadableStream | null;
						try {
							body = await readSource(src.driver, source, { kind: 'range', offset, length });
						} catch (error) {
							if (!(error instanceof ApiError) || error.code !== 'CAPABILITY_NOT_SUPPORTED' || offset !== 0 || source.size > 5 * 1024 ** 3)
								throw error;
							await native.abort(input.target, cursor.uploadId);
							await dst.driver.writeNew(
								input.target,
								await readSource(src.driver, source, { kind: 'full' }),
								source.size,
								source.mimeType,
								overwrite,
							);
							streamedWhole = true;
							break;
						}
						if (!body) throw new ApiError(503, 'STORAGE_UNAVAILABLE', 'Missing source data');
						cursor.parts.push(await native.part(input.target, cursor.uploadId, cursor.parts.length + 1, body, length));
					}
					offset += length;
				}
				if (!streamedWhole) {
					if (offset < cursor.size) return view('continue', cursor.size, offset, await signJWT(cursor, env.JWT_SECRET));
					checkSource(await src.driver.stat(input.source), cursor);
					await native.complete(input.target, cursor.uploadId, cursor.parts, cursor.size, overwrite);
				}
				cursor = undefined; // Completed targets are never rolled back or deleted by cleanup.
			} else {
				// For a non-range source and a native object destination, a single PUT is limited to 5 GiB.
				if (native && source.size > 5 * 1024 ** 3)
					throw new ApiError(501, 'CAPABILITY_NOT_SUPPORTED', 'Large transfers require source range reads');
				await dst.driver.writeNew(
					input.target,
					await readSource(src.driver, source, { kind: 'full' }),
					source.size,
					source.mimeType,
					overwrite,
				);
			}
		}
		if (input.kind === 'move') {
			const target = await dst.driver.stat(input.target);
			if (target?.kind !== 'file' || target.size !== source.size)
				throw new ApiError(503, 'STORAGE_UNAVAILABLE', 'The copied destination could not be verified; source retained');
			const now = getCurrentTimestamp();
			const deletion: DeleteCursor = {
				type: 'file-transfer-delete',
				iat: now,
				exp: now + 86400,
				kind: 'move',
				storageId: input.storageId,
				targetStorageId: input.targetStorageId,
				source: input.source,
				target: input.target,
				operationId: input.operationId,
				size: source.size,
				version: source.version,
				modifiedAt: source.modifiedAt,
				destinationVersion: target.version,
				destinationModifiedAt: target.modifiedAt,
			};
			// Separate deletion from the copy so the browser can retain a signed retry token.
			return { ...view('continue', source.size, source.size, await signJWT(deletion, env.JWT_SECRET)), stage: 'delete' };
		}
		return view('done', source.size, source.size);
	} catch (error) {
		if (cursor && native) await native.abort(input.target, cursor.uploadId).catch(() => undefined);
		throw error;
	}
}
