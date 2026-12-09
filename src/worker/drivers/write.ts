import { ApiError } from '../errors';
import { statPath } from '../files/browse';
import { checkParents } from '../files/write';
import type { FileEntry } from '../files/model';
import { fileObjectKey, directoryMarkerKey, validatePath } from '../files/paths';
import { LIMITS } from '../limits';
import type { StoredMultipartUpload } from '../objectstore';
import { sendSizedStream } from '../storage/stream';
import { requireWritable, type ResolvedStorage } from '../storages';

export type UploadPart = { partNumber: number; etag: string };
export interface NativeMultipart {
	create(path: string, contentType?: string, overwrite?: boolean): Promise<string>;
	copyPart?(
		source: string,
		target: string,
		uploadId: string,
		partNumber: number,
		offset: number,
		length: number,
		expectedVersion?: string,
	): Promise<UploadPart>;
	part(
		path: string,
		uploadId: string,
		partNumber: number,
		body: ReadableStream<Uint8Array> | Uint8Array,
		size: number,
	): Promise<UploadPart>;
	complete(path: string, uploadId: string, parts: UploadPart[], size: number, overwrite?: boolean): Promise<FileEntry>;
	abort(path: string, uploadId: string): Promise<void>;
}

// Object providers write and commit at the target. Remote providers use a streaming write
// or an explicitly supported replacement operation.
export function writeDriver(resolved: ResolvedStorage) {
	const { info, store, driver: remote } = resolved;
	const writable = () => requireWritable(info);
	const stat = (path: string) => (remote ? remote.stat(path) : store ? statPath(store, path) : Promise.resolve(null));
	const guard = async <T>(path: string, action: (existing: FileEntry | null) => Promise<T>, overwrite = false): Promise<T> => {
		writable();
		validatePath(path);
		const existing = await stat(path);
		if (existing && (!overwrite || existing.kind !== 'file'))
			throw new ApiError(409, 'PATH_CONFLICT', 'A file or directory already exists at the destination');
		if (store) await checkParents(store, path);
		return action(existing);
	};
	const checked = async (path: string, size: number): Promise<FileEntry> => {
		const entry = await stat(path);
		if (entry?.kind !== 'file' || entry.size !== size)
			throw new ApiError(503, 'STORAGE_UNAVAILABLE', 'The destination could not be verified; check it before retrying');
		return entry;
	};
	const checkSize = (size: number) => {
		if (!Number.isSafeInteger(size) || size < 0 || size > info.capabilities.maxFileBytes)
			throw new ApiError(413, 'FILE_TOO_LARGE', 'File is larger than the destination accepts');
	};
	const multipart: NativeMultipart | undefined =
		store && info.capabilities.multipartUpload
			? (() => {
					const resume = (path: string, id: string, overwrite = false): StoredMultipartUpload =>
						store.bucket.resumeMultipartUpload(fileObjectKey(store, validatePath(path)), id, { createOnly: !overwrite });
					return {
						...(store.bucket.copyPart
							? {
									copyPart: (
										source: string,
										target: string,
										id: string,
										number: number,
										offset: number,
										length: number,
										expectedVersion?: string,
									) => {
										writable();
										return store.bucket.copyPart!(
											fileObjectKey(store, validatePath(source)),
											fileObjectKey(store, validatePath(target)),
											id,
											number,
											offset,
											length,
											expectedVersion,
										);
									},
								}
							: {}),
						create: (path, contentType, overwrite = false) =>
							guard(
								path,
								async () =>
									(
										await store.bucket.createMultipartUpload(fileObjectKey(store, path), {
											httpMetadata: { contentType },
											createOnly: !overwrite,
											plainData: true,
										})
									).uploadId,
								overwrite,
							),
						async part(path, id, number, body, size) {
							writable();
							if (
								!Number.isInteger(number) ||
								number < 1 ||
								number > LIMITS.maxPartsPerUpload ||
								!Number.isSafeInteger(size) ||
								size < 1 ||
								size > 64 * 1024 * 1024
							)
								throw new ApiError(400, 'INVALID_REQUEST', 'Invalid part');
							const upload = resume(path, id);
							if (body instanceof Uint8Array) {
								if (body.byteLength !== size) throw new ApiError(400, 'SIZE_MISMATCH', 'Part size does not match');
								return upload.uploadPart(number, body);
							}
							return sendSizedStream(body, size, (stream) =>
								upload.uploadPartSized ? upload.uploadPartSized(number, stream, size) : upload.uploadPart(number, stream),
							);
						},
						async complete(path, id, parts, size, overwrite = false) {
							checkSize(size);
							return guard(
								path,
								async () => {
									const upload = resume(path, id, overwrite);
									try {
										await upload.complete(parts);
									} catch (error) {
										if ((error as { status?: number })?.status === 412 || (error as { code?: string })?.code === 'PreconditionFailed')
											throw new ApiError(409, 'PATH_CONFLICT', 'The destination already exists');
										throw error;
									}
									// The assembled total must equal the declaration, exactly like the staged path:
									// a partial or padded parts list is a bad request, not a storage fault.
									// A wrong-sized assembly is removed again, so a retry starts clean.
									const entry = await stat(path);
									if (entry?.kind !== 'file' || entry.size !== size) {
										if (store) await store.bucket.delete(fileObjectKey(store, path)).catch(() => undefined);
										throw new ApiError(400, 'SIZE_MISMATCH', 'Uploaded size does not match the declared file size');
									}
									return entry;
								},
								overwrite,
							);
						},
						async abort(path, id) {
							await resume(path, id).abort();
						},
					};
				})()
			: undefined;
	return {
		multipart,
		async nativeMoveDirectory(source: string, target: string): Promise<boolean> {
			if (!info.capabilities.nativeDirectoryMove) return false;
			return guard(target, async () => {
				if (store?.bucket.moveDirectory)
					return store.bucket.moveDirectory(directoryMarkerKey(store, source), directoryMarkerKey(store, target));
				if (remote?.moveDirectory) return remote.moveDirectory(source, target);
				return false;
			});
		},
		async nativeTransfer(kind: 'copy' | 'move', source: string, target: string, expectedVersion?: string): Promise<boolean> {
			const native = store?.bucket.transferObject;
			const remoteNative = remote && (kind === 'copy' ? info.capabilities.nativeCopy : info.capabilities.nativeMove);
			if (!native && !remoteNative) return false;
			return guard(target, async () => {
				const current = await stat(source);
				if (!current || current.kind !== 'file') throw new ApiError(404, 'FILE_NOT_FOUND', 'Source file not found');
				if (expectedVersion !== undefined && current.version !== expectedVersion)
					throw new ApiError(409, 'FILE_VERSION_CHANGED', 'The source file changed');
				if (native && store)
					return native.call(store.bucket, kind, fileObjectKey(store, source), fileObjectKey(store, target), expectedVersion);
				if (remoteNative && remote) {
					try {
						await remote.copyMove(kind, source, target, expectedVersion);
					} catch (error) {
						// The server does not offer COPY/MOVE: nothing was written, the caller streams the bytes instead
						if (error instanceof ApiError && error.code === 'CAPABILITY_NOT_SUPPORTED') return false;
						throw error;
					}
					return true;
				}
				return false;
			});
		},
		async writeNew(
			path: string,
			body: ReadableStream<Uint8Array> | null,
			size: number,
			contentType?: string,
			overwrite = false,
		): Promise<FileEntry> {
			checkSize(size);
			try {
				return await guard(
					path,
					async (existing) => {
						if (!body && size !== 0) throw new ApiError(503, 'STORAGE_UNAVAILABLE', 'The source body is missing');
						if (remote) {
							if (existing) {
								if (!info.capabilities.nativeMove || !remote.replaceFile)
									throw new ApiError(501, 'CAPABILITY_NOT_SUPPORTED', 'Safe replacement is not available; choose a new destination name');
								await remote.replaceFile(path, body, contentType, size);
							} else await remote.writeNew(path, body, contentType, size);
						} else if (store) {
							const put = (stream: ReadableStream<Uint8Array> | null) =>
								store.bucket.put(fileObjectKey(store, path), stream, {
									httpMetadata: { contentType },
									onlyIf: overwrite ? undefined : new Headers({ 'If-None-Match': '*' }),
									contentLength: size,
									plainData: true,
								});
							const written = size === 0 ? await put(null) : await sendSizedStream(body!, size, put);
							if (!written) throw new ApiError(409, 'PATH_CONFLICT', 'The destination already exists');
						} else throw new ApiError(503, 'STORAGE_UNAVAILABLE', 'The destination is unavailable');
						return checked(path, size);
					},
					overwrite,
				);
			} finally {
				if (body && !body.locked) await body.cancel().catch(() => undefined);
			}
		},
	};
}
