import { ApiError } from '../errors';
import { validatePath, joinPath } from '../files/paths';
import type { FileEntry, FileRead, RangeResult } from '../files/model';
import type { FileDriver } from '../files/model';
import type { RcTransport } from './transport';

export function rcObject(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ApiError(503, 'STORAGE_UNAVAILABLE', 'Unexpected RC response');
	return value as Record<string, unknown>;
}
export function rcName(name: string): string {
	if (!/^fg_[0-9a-f]{32}$/.test(name)) throw new ApiError(400, 'INVALID_REQUEST', 'Invalid internal remote name');
	return name;
}
export function rcPath(value: string): string {
	validatePath(value, { allowRoot: true });
	if (value.includes(':') || /%(?:2e|2f|5c|25)/i.test(value)) throw new ApiError(400, 'INVALID_PATH', 'Ambiguous remote path');
	return value;
}
const unsupported = (): never => {
	throw new ApiError(422, 'CAPABILITY_NOT_SUPPORTED', 'RC operation is not supported');
};
function unavailable(message = 'Remote data could not be verified'): never {
	throw new ApiError(503, 'STORAGE_UNAVAILABLE', message);
}
function metadata(raw: unknown, path: string, name: string): FileEntry {
	const item = rcObject(raw);
	if (typeof item.IsDir !== 'boolean') unavailable();
	if (!item.IsDir && (typeof item.Size !== 'number' || !Number.isSafeInteger(item.Size) || item.Size < 0))
		unavailable('Remote object is not a regular byte file');
	return {
		path,
		name,
		kind: item.IsDir ? 'directory' : 'file',
		...(item.IsDir ? {} : { size: item.Size as number }),
		...(typeof item.ModTime === 'string' ? { modifiedAt: item.ModTime } : {}),
		...(typeof item.MimeType === 'string' ? { mimeType: item.MimeType } : {}),
		...(!item.IsDir && typeof item.ModTime === 'string' ? { version: `${item.Size}:${item.ModTime}` } : {}),
	};
}
export function createRcDriver(rc: RcTransport, remoteName: string, root: string): FileDriver {
	const name = rcName(remoteName);
	const base = rcPath(root.replace(/\/$/, ''));
	const fs = `${name}:`;
	const full = (path: string) => rcPath([base, rcPath(path)].filter(Boolean).join('/'));
	async function all(path: string, recurse = false): Promise<FileEntry[]> {
		const queried = full(path);
		const response = rcObject(await rc.call('operations/list', { fs, remote: queried, opt: { recurse } }));
		if (!Array.isArray(response.list)) unavailable();
		// The RC API reports each item's Path relative to the fs root (the
		// `rclone lsjson` CLI strips the queried prefix itself), so a nested
		// listing yields Path "<dir>/<name>" with Name "<name>". Accept that
		// shape as well as the bare "<name>" shape; anything else is ambiguous.
		const prefix = queried === '' ? '' : `${queried}/`;
		const names = new Set<string>();
		const entries = response.list.map((raw) => {
			const item = rcObject(raw);
			if (typeof item.Name !== 'string' || typeof item.Path !== 'string' || item.Name === '') unavailable('Ambiguous remote listing');
			let rel: string;
			if (item.Path === item.Name) rel = item.Name;
			else if (prefix !== '' && item.Path === `${prefix}${item.Name}`) rel = item.Name;
			else if (recurse && prefix !== '' && item.Path.startsWith(prefix)) rel = item.Path.slice(prefix.length);
			else if (recurse && prefix === '') rel = item.Path;
			else unavailable('Ambiguous remote listing');
			const child = recurse ? rcPath(path === '' ? rel : `${path}/${rel}`) : rcPath(joinPath(path, rel));
			if (names.has(child)) unavailable('Duplicate remote file name');
			names.add(child);
			return metadata(item, child, item.Name);
		});
		return entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	}
	async function stat(path: string): Promise<FileEntry | null> {
		const result = rcObject(await rc.call('operations/stat', { fs, remote: full(path) }));
		if (result.item === null) return null;
		return metadata(result.item, path, path.split('/').pop() ?? '');
	}
	async function assertFile(path: string, expectedVersion?: string) {
		const entry = await stat(path);
		if (!entry || entry.kind !== 'file') throw new ApiError(404, 'FILE_NOT_FOUND', 'File not found');
		if (expectedVersion !== undefined && entry.version !== expectedVersion)
			throw new ApiError(409, 'FILE_VERSION_CHANGED', 'The file changed');
		return entry;
	}
	async function assertMissing(path: string) {
		validatePath(path);
		if (await stat(path)) throw new ApiError(409, 'PATH_CONFLICT', 'Destination exists');
	}
	const api: FileDriver = {
		async list(path, cursor, limit = 100) {
			const entries = await all(path);
			const count = Math.min(1000, Math.max(1, limit));
			const page = entries.filter((item) => !cursor || item.name > cursor).slice(0, count + 1);
			return { entries: page.slice(0, count), cursor: page.length > count ? page[count - 1].name : null };
		},
		stat,
		head: stat,
		async read(path: string, range: RangeResult): Promise<FileRead | null> {
			if (range.kind === 'unsatisfiable') return unsupported();
			const item = await stat(path);
			if (!item || item.kind !== 'file') return null;
			const requested = range.kind === 'range' ? { offset: range.offset, length: range.length } : undefined;
			const response = await rc.read(name, full(path), requested);
			const partial = requested && response.status === 206;
			const size = partial ? requested.length : item.size!;
			const length = response.headers.get('content-length');
			if (
				(!partial && response.status !== 200) ||
				!response.body ||
				(length !== null && Number(length) !== size) ||
				(partial &&
					response.headers.get('content-range') !== `bytes ${requested.offset}-${requested.offset + requested.length - 1}/${item.size}`)
			) {
				await response.body?.cancel().catch(() => undefined);
				return unavailable();
			}
			const reader = response.body.getReader();
			let received = 0;
			const body = new ReadableStream<Uint8Array>({
				async pull(controller) {
					try {
						const chunk = await reader.read();
						if (chunk.done) {
							if (received !== size) throw new Error('Incomplete RC stream');
							controller.close();
							return;
						}
						received += chunk.value.byteLength;
						if (received > size) throw new Error('RC stream exceeded expected size');
						controller.enqueue(chunk.value);
					} catch (error) {
						await reader.cancel().catch(() => undefined);
						controller.error(error);
					}
				},
				cancel(reason) {
					return reader.cancel(reason);
				},
			});
			return { body, size: item.size!, mimeType: item.mimeType, version: item.version, ...(partial ? { range: requested } : {}) };
		},
		async mkdir(path) {
			validatePath(path);
			// Idempotent like the object-store driver: an existing directory is
			// accepted, only a file at the path conflicts.
			const existing = await stat(path);
			if (existing) {
				if (existing.kind !== 'directory') throw new ApiError(409, 'PATH_CONFLICT', 'Destination exists');
				return;
			}
			await rc.call('operations/mkdir', { fs, remote: full(path) });
		},
		async removeFile(path, expectedVersion) {
			validatePath(path);
			await assertFile(path, expectedVersion);
			await rc.call('operations/deletefile', { fs, remote: full(path) });
		},
		async listTreeKeys(path) {
			validatePath(path);
			return (await all(path, true)).map((entry) => entry.path);
		},
		async removeTree(path, keys) {
			validatePath(path);
			await rc.call(keys.length ? 'operations/purge' : 'operations/rmdir', { fs, remote: full(path) });
		},
		async writeNew(path, body, _contentType, size) {
			if (!rc.upload || size === undefined) return unsupported();
			await assertMissing(path);
			await rc.upload(name, full(path), body, size);
			const result = await assertFile(path);
			if (result.size !== size) return unavailable('Upload size mismatch');
			return { size };
		},
		async replaceFile(path, body, _contentType, size) {
			validatePath(path);
			// Staged replacement like the WebDAV driver: write a unique sibling,
			// verify it, then move it over the destination. A failed write never
			// pre-deletes the original; movefile overwrites files atomically.
			const temporary = rcPath(`${path}.filego-replace-${crypto.randomUUID().replace(/-/g, '')}`);
			try {
				await api.writeNew(temporary, body, _contentType, size);
				const staged = await stat(temporary);
				if (staged?.kind !== 'file' || staged.size !== size) return unavailable('Upload size mismatch');
				if ((await stat(path))?.kind === 'directory') throw new ApiError(409, 'PATH_CONFLICT', 'The destination is a directory');
				await rc.call('operations/movefile', { srcFs: fs, srcRemote: full(temporary), dstFs: fs, dstRemote: full(path) });
			} finally {
				await rc.call('operations/deletefile', { fs, remote: full(temporary) }).catch(() => undefined);
			}
		},
		async copyMove(kind, source, target, expectedVersion) {
			validatePath(source);
			await assertFile(source, expectedVersion);
			await assertMissing(target);
			await rc.call(kind === 'copy' ? 'operations/copyfile' : 'operations/movefile', {
				srcFs: fs,
				srcRemote: full(source),
				dstFs: fs,
				dstRemote: full(target),
			});
		},
	};
	return api;
}
