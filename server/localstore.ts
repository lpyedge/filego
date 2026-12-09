/**
 * Local FS ObjectBucket: the object contract implemented on a Node filesystem directory.
 * It backs both the Node runtime's control plane (application state, in a dedicated directory) and
 * `local` data storages (their own roots). One process owns a store directory exclusively; all
 * publications are serialised in-process, conditional writes are checked under that serialisation,
 * and publication is atomic within the filesystem (temporary file + link/rename), so a crash can
 * leave a temporary file but never a half-written object.
 *
 * Layout: an object key maps to the same relative path under the root; metadata (content type,
 * custom metadata, content version) lives in a `<file>.pcmeta` sidecar. Keys ending in `/` are
 * directory markers and become real directories carrying a `.pcmeta-dir` marker. Multipart uploads
 * stage under `.pcmultipart/`, temporary files are `.pctmp-*`; neither is ever listed. Symbolic
 * links are not followed: any symlink component inside the root refuses the operation, so a store
 * can never be escaped through a planted link. Files placed by other tools (no sidecar) are read
 * with a weak version (size + mtime) - the local capabilities say versionBoundRead is false.
 */
import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream, constants } from 'node:fs';
import { ApiError } from '../src/worker/errors';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type {
	ObjectBucket,
	ObjectPutOptions,
	StoredMultipartUpload,
	StoredObjectBody,
	StoredObjectHead,
	StoredObjectsPage,
} from '../src/worker/objectstore';

const META_SUFFIX = '.pcmeta';
const DIR_MARKER = '.pcmeta-dir';
const MULTIPART_DIR = '.pcmultipart';
const TEMP_PREFIX = '.pctmp-';

/**
 * Names the store reserves for its own bookkeeping. A data key touching one is refused at the
 * bucket boundary, so a managed file can never read, overwrite or delete a sidecar, a directory
 * marker file or a multipart staging part through the object API. The file manager rejects the
 * same names in path segments, keeping the rule identical on every provider; this guard is the
 * second line for direct bucket users (the control plane never uses such keys).
 */
export function isReservedLocalName(key: string): boolean {
	return key
		.split('/')
		.some(
			(segment) => segment === MULTIPART_DIR || segment.endsWith(META_SUFFIX) || segment === DIR_MARKER || segment.startsWith(TEMP_PREFIX),
		);
}

function assertUsableKey(key: string): void {
	if (isReservedLocalName(key)) throw new Error(`Reserved local store name: ${key}`);
}

interface Sidecar {
	etag: string;
	fileIdentity?: string;
	uploaded: string;
	contentType?: string;
	customMetadata?: Record<string, string>;
}

// Detect a stale sidecar after rename succeeded but metadata publication failed.
// This is a weak filesystem identity, not a promise about external in-place writers.
function fileIdentity(stat: { dev: number; ino: number; size: number; mtimeMs: number; ctimeMs: number }): string {
	return `${stat.dev}-${stat.ino}-${stat.size}-${stat.mtimeMs}-${stat.ctimeMs}`;
}

// Plain user files have no content-type sidecar. Only common safe preview types are inferred.
function localMimeType(key: string): string | undefined {
	const types: Record<string, string> = {
		txt: 'text/plain',
		md: 'text/plain',
		csv: 'text/csv',
		json: 'application/json',
		pdf: 'application/pdf',
		png: 'image/png',
		jpg: 'image/jpeg',
		jpeg: 'image/jpeg',
		gif: 'image/gif',
		webp: 'image/webp',
		mp4: 'video/mp4',
		webm: 'video/webm',
		mp3: 'audio/mpeg',
		wav: 'audio/wav',
		ogg: 'audio/ogg',
		zip: 'application/zip',
	};
	return types[key.split('.').pop()?.toLowerCase() ?? ''];
}

function isNotFound(error: unknown): boolean {
	return (error as NodeJS.ErrnoException)?.code === 'ENOENT' || (error as NodeJS.ErrnoException)?.code === 'ENOTDIR';
}

/**
 * Atomic publication of a staged temp file. POSIX rename replaces the target;
 * Windows rename does not, so unlink first there. Callers serialise, so the
 * brief window is harmless; without this, every overwrite fails on Windows
 * while succeeding on Linux/macOS.
 */
export async function publishFile(temp: string, target: string, platform: string = process.platform): Promise<void> {
	if (platform !== 'win32') {
		await fsp.rename(temp, target);
		return;
	}
	try {
		await fsp.rename(temp, target);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException)?.code;
		if (code !== 'EEXIST' && code !== 'EPERM' && code !== 'EISDIR' && code !== 'ENOTEMPTY') throw error;
		await fsp.rm(target, { force: true });
		await fsp.rename(temp, target);
	}
}

export class LocalObjectBucket implements ObjectBucket {
	private tail: Promise<unknown> = Promise.resolve();
	private ready: Promise<void> | null = null;
	private readonly multipartTails = new Map<string, Promise<unknown>>();

	constructor(
		private readonly root: string,
		private readonly plainDirectory: (key: string) => boolean = () => false,
	) {}

	private serial<T>(fn: () => Promise<T>): Promise<T> {
		const run = this.tail.then(fn, fn);
		this.tail = run.catch(() => undefined);
		return run;
	}

	/** Serialize only the parts, completion and abort of the same upload. */
	private async serialMultipart<T>(uploadId: string, fn: () => Promise<T>): Promise<T> {
		const previous = this.multipartTails.get(uploadId) ?? Promise.resolve();
		const run = previous.then(fn, fn);
		const tail = run.catch(() => undefined);
		this.multipartTails.set(uploadId, tail);
		try {
			return await run;
		} finally {
			if (this.multipartTails.get(uploadId) === tail) this.multipartTails.delete(uploadId);
		}
	}

	private ensureRoot(): Promise<void> {
		if (!this.ready) {
			this.ready = fsp.mkdir(this.root, { recursive: true }).then(() => undefined);
		}
		return this.ready;
	}

	/** Resolves a key to an absolute path inside the root, refusing anything that could escape it. */
	private resolveKey(key: string): string {
		if (key === '' || key.includes('\0')) throw new Error('Invalid object key');
		const segments = key.split('/');
		for (const segment of segments) {
			if (segment === '..' || segment === '.') throw new Error('Invalid object key');
		}
		const resolved = path.resolve(this.root, ...segments.filter((segment) => segment !== ''));
		const rootResolved = path.resolve(this.root);
		if (resolved !== rootResolved && !resolved.startsWith(rootResolved + path.sep)) {
			throw new Error('Object key escapes the store root');
		}
		return resolved;
	}

	/** Refuses when any existing component from the root down to `target` is a symbolic link. */
	private async assertNoSymlink(target: string): Promise<void> {
		const rootResolved = path.resolve(this.root);
		const relative = path.relative(rootResolved, target);
		if (relative === '') return;
		let current = rootResolved;
		for (const segment of relative.split(path.sep)) {
			current = path.join(current, segment);
			try {
				const stat = await fsp.lstat(current);
				if (stat.isSymbolicLink()) throw new Error('Symbolic links are not followed inside a store');
			} catch (error) {
				if (isNotFound(error)) return;
				throw error;
			}
		}
	}

	private sidecarPath(dataPath: string, isDirectoryMarker: boolean): string {
		return isDirectoryMarker ? path.join(dataPath, DIR_MARKER) : `${dataPath}${META_SUFFIX}`;
	}

	private async readSidecar(dataPath: string, isDirectoryMarker: boolean): Promise<Sidecar | null> {
		try {
			const raw = await fsp.readFile(this.sidecarPath(dataPath, isDirectoryMarker), 'utf8');
			return JSON.parse(raw) as Sidecar;
		} catch {
			return null;
		}
	}

	private async writeSidecar(dataPath: string, isDirectoryMarker: boolean, sidecar: Sidecar): Promise<void> {
		const target = this.sidecarPath(dataPath, isDirectoryMarker);
		const temp = path.join(path.dirname(target), `${TEMP_PREFIX}${randomUUID()}`);
		const bound = isDirectoryMarker ? sidecar : { ...sidecar, fileIdentity: fileIdentity(await fsp.stat(dataPath)) };
		await fsp.writeFile(temp, JSON.stringify(bound));
		await publishFile(temp, target);
	}

	private async headOf(key: string): Promise<StoredObjectHead | null> {
		const isMarker = key.endsWith('/');
		const dataPath = this.resolveKey(key);
		await this.assertNoSymlink(dataPath);
		let stat;
		try {
			stat = await fsp.stat(dataPath);
		} catch (error) {
			if (isNotFound(error)) return null;
			throw error;
		}
		if (isMarker) {
			if (!stat.isDirectory()) return null;
			const sidecar = await this.readSidecar(dataPath, true);
			if (!sidecar) return this.plainDirectory(key) ? { key, size: 0, etag: `ext-${fileIdentity(stat)}`, uploaded: stat.mtime } : null;
			return { key, size: 0, etag: sidecar.etag, uploaded: new Date(sidecar.uploaded), httpMetadata: { contentType: sidecar.contentType } };
		}
		if (!stat.isFile()) return null;
		const sidecar = await this.readSidecar(dataPath, false);
		if (sidecar?.fileIdentity === fileIdentity(stat)) {
			return {
				key,
				size: stat.size,
				etag: sidecar.etag,
				uploaded: new Date(sidecar.uploaded),
				httpMetadata: { contentType: sidecar.contentType },
				customMetadata: sidecar.customMetadata,
			};
		}
		// Written by another tool: a weak version only, never presented as an immutable one
		return {
			key,
			size: stat.size,
			etag: `ext-${fileIdentity(stat)}`,
			uploaded: stat.mtime,
			httpMetadata: { contentType: localMimeType(key) },
		};
	}

	async head(key: string): Promise<StoredObjectHead | null> {
		assertUsableKey(key);
		await this.ensureRoot();
		return this.serial(() => this.headOf(key));
	}

	async get(key: string, options?: { range?: { offset: number; length?: number } | { suffix: number } }): Promise<StoredObjectBody | null> {
		assertUsableKey(key);
		await this.ensureRoot();
		// Open the file and read its metadata under the same in-process serialization.
		// The open handle keeps the returned ETag and bytes on the same inode even if
		// another writer renames the key before the consumer starts reading.
		return this.serial(async () => {
			const head = await this.headOf(key);
			if (!head) return null;
			const isMarker = key.endsWith('/');
			let start = 0;
			let length = head.size;
			if (!isMarker && options?.range) {
				if ('offset' in options.range) {
					start = Math.min(options.range.offset, head.size);
					length = Math.max(0, Math.min(options.range.length ?? head.size, head.size - start));
				} else {
					length = Math.min(options.range.suffix, head.size);
					start = head.size - length;
				}
			}
			let body: ReadableStream | null = null;
			if (!isMarker) {
				if (length === 0) {
					body = Readable.toWeb(Readable.from([])) as unknown as ReadableStream;
				} else {
					const handle = await fsp.open(this.resolveKey(key), 'r');
					const stream = handle.createReadStream({ start, end: start + length - 1, autoClose: true });
					body = Readable.toWeb(stream) as unknown as ReadableStream;
				}
			}
			let bytes: Promise<ArrayBuffer> | undefined;
			const readAll = (): Promise<ArrayBuffer> => {
				return (bytes ??= body ? new Response(body).arrayBuffer() : Promise.resolve(new ArrayBuffer(0)));
			};
			return {
				...head,
				body,
				async text() {
					return new TextDecoder().decode(await readAll());
				},
				async json() {
					return JSON.parse(new TextDecoder().decode(await readAll())) as unknown;
				},
				arrayBuffer: readAll,
			};
		});
	}

	private conditionFails(existing: StoredObjectHead | null, onlyIf: ObjectPutOptions['onlyIf']): boolean {
		if (!onlyIf) return false;
		if (onlyIf instanceof Headers) {
			if (onlyIf.get('If-None-Match') === '*') return existing !== null;
			const match = onlyIf.get('If-Match');
			// HTTP entity-tags are quoted (If-Match: "abc"); accept the quoted, weak and
			// bare forms so callers do not have to guess which comparison the store wants.
			if (match) {
				const normalized = match.replace(/^W\//, '').replace(/^"(.*)"$/, '$1');
				return !existing || (existing.etag !== match && existing.etag !== normalized);
			}
			return false;
		}
		return !existing || existing.etag !== onlyIf.etagMatches;
	}

	async put(
		key: string,
		value: ReadableStream | ArrayBuffer | Uint8Array | string | null,
		options: ObjectPutOptions = {},
	): Promise<StoredObjectHead | null> {
		assertUsableKey(key);
		await this.ensureRoot();
		const dataPath = this.resolveKey(key);
		if (key.endsWith('/')) {
			return this.serial(async () => {
				const existing = await this.headOf(key);
				if (this.conditionFails(existing, options.onlyIf)) return null;
				await fsp.mkdir(dataPath, { recursive: true });
				if (!this.plainDirectory(key))
					await this.writeSidecar(dataPath, true, {
						etag: `dir-${randomUUID()}`,
						uploaded: new Date().toISOString(),
						contentType: options.httpMetadata?.contentType,
					});
				return this.headOf(key);
			});
		}

		// Stage under the same store root, not inside a directory that a concurrent delete may remove.
		// The slow network/disk work holds no bucket lock. Only conditional publication is serialized.
		const temp = path.join(this.root, `${TEMP_PREFIX}${randomUUID()}`);
		const hash = createHash('sha256');
		try {
			if (value === null || typeof value === 'string' || value instanceof ArrayBuffer || value instanceof Uint8Array) {
				const bytes =
					value === null
						? new Uint8Array(0)
						: typeof value === 'string'
							? new TextEncoder().encode(value)
							: value instanceof ArrayBuffer
								? new Uint8Array(value)
								: value;
				hash.update(bytes);
				await fsp.writeFile(temp, bytes);
			} else {
				const tap = new Transform({
					transform(chunk: Buffer, _encoding, callback) {
						hash.update(chunk);
						callback(null, chunk);
					},
				});
				await pipeline(Readable.fromWeb(value as never), tap, createWriteStream(temp));
			}
			const sidecar: Sidecar = {
				etag: hash.digest('hex'),
				uploaded: new Date().toISOString(),
				contentType: options.httpMetadata?.contentType,
				customMetadata: options.customMetadata,
			};
			return await this.serial(async () => {
				const existing = await this.headOf(key);
				if (this.conditionFails(existing, options.onlyIf)) return null;
				await this.assertNoSymlink(path.dirname(dataPath));
				await fsp.mkdir(path.dirname(dataPath), { recursive: true });
				const createOnly = options.onlyIf instanceof Headers && options.onlyIf.get('If-None-Match') === '*';
				try {
					if (createOnly) {
						await fsp.link(temp, dataPath);
						await fsp.unlink(temp);
					} else await publishFile(temp, dataPath);
				} catch (error) {
					if (createOnly && (error as NodeJS.ErrnoException)?.code === 'EEXIST') return null;
					throw error;
				}
				if (options.plainData) await fsp.rm(this.sidecarPath(dataPath, false), { force: true });
				else await this.writeSidecar(dataPath, false, sidecar);
				return this.headOf(key);
			});
		} finally {
			await fsp.rm(temp, { force: true }).catch(() => undefined);
		}
	}

	/** Directory rename is native on the same filesystem; cross-device moves use the normal queue. */
	async moveDirectory(source: string, target: string): Promise<boolean> {
		assertUsableKey(source);
		assertUsableKey(target);
		await this.ensureRoot();
		return this.serial(async () => {
			const from = this.resolveKey(source);
			const to = this.resolveKey(target);
			if (from === to || to.startsWith(from + path.sep) || from.startsWith(to + path.sep))
				throw new ApiError(409, 'PATH_CONFLICT', 'Directory paths overlap');
			await this.assertNoSymlink(from);
			await this.assertNoSymlink(to);
			const current = await fsp.lstat(from).catch((error) => {
				if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
				throw error;
			});
			if (!current?.isDirectory()) throw new ApiError(404, 'FILE_NOT_FOUND', 'Source directory not found');
			const existing = await fsp.lstat(to).catch((error) => {
				if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
				throw error;
			});
			if (existing) throw new ApiError(409, 'PATH_CONFLICT', 'The destination already exists');
			await fsp.mkdir(path.dirname(to), { recursive: true });
			try {
				await fsp.rename(from, to);
				return true;
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				if (code === 'EXDEV') return false;
				if (code === 'EEXIST' || code === 'ENOTEMPTY') throw new ApiError(409, 'PATH_CONFLICT', 'The destination already exists');
				throw error;
			}
		});
	}

	/** Native file transfer: exclusive target publication; a move keeps the original inode. */
	async transferObject(kind: 'copy' | 'move', source: string, target: string, expectedVersion?: string): Promise<boolean> {
		assertUsableKey(source);
		assertUsableKey(target);
		if (source.endsWith('/') || target.endsWith('/')) return false;
		await this.ensureRoot();
		return this.serial(async () => {
			const from = this.resolveKey(source);
			const to = this.resolveKey(target);
			await this.assertNoSymlink(from);
			await this.assertNoSymlink(to);
			const head = await this.headOf(source);
			if (!head) throw new ApiError(404, 'FILE_NOT_FOUND', 'Source file not found');
			if (expectedVersion !== undefined && head.etag !== expectedVersion)
				throw new ApiError(409, 'FILE_VERSION_CHANGED', 'The source file changed');
			await fsp.mkdir(path.dirname(to), { recursive: true });
			const temp = path.join(path.dirname(to), `${TEMP_PREFIX}${randomUUID()}`);
			try {
				// No rename-overwrite race: publish a link only if the destination is absent.
				if (kind === 'copy') {
					await fsp.copyFile(from, temp, constants.COPYFILE_EXCL);
					await fsp.link(temp, to);
				} else {
					try {
						await fsp.link(from, to);
					} catch (error) {
						if ((error as NodeJS.ErrnoException).code === 'EXDEV') return false;
						throw error;
					}
				}
				if (kind === 'move') {
					await fsp.unlink(from);
					await fsp.rm(this.sidecarPath(from, false), { force: true });
				}
				if (!this.plainDirectory(target) && /^[0-9a-f]{64}$/.test(head.etag))
					await this.writeSidecar(to, false, {
						etag: head.etag,
						uploaded: new Date().toISOString(),
						contentType: head.httpMetadata?.contentType,
						customMetadata: head.customMetadata,
					});
				else await fsp.rm(this.sidecarPath(to, false), { force: true });
				return true;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new ApiError(409, 'PATH_CONFLICT', 'The destination already exists');
				throw error;
			} finally {
				await fsp.rm(temp, { force: true });
			}
		});
	}

	/** Atomic under the in-process serialisation: head, compare and remove happen as one step. */
	async deleteIfVersion(key: string, etag: string): Promise<boolean> {
		assertUsableKey(key);
		await this.ensureRoot();
		return this.serial(async () => {
			const head = await this.headOf(key);
			if (!head || head.etag !== etag) return false;
			// The recorded version is only a claim: for files this store wrote it is the
			// content's SHA-256, so recompute it - an external edit that left the sidecar
			// untouched must still refuse the delete. Foreign files carry a weak stat-based
			// version, recomputed from the current stat for the same reason.
			const dataPath = this.resolveKey(key);
			if (/^[0-9a-f]{64}$/.test(etag)) {
				if ((await this.hashFileContents(dataPath)) !== etag) return false;
			} else {
				const stat = await fsp.stat(dataPath).catch(() => null);
				if (!stat || `ext-${fileIdentity(stat)}` !== etag) return false;
			}
			await this.deleteUnlocked([key]);
			return true;
		});
	}

	/** Streams a file through SHA-256 (bounded memory); null when it cannot be read. */
	private async hashFileContents(dataPath: string): Promise<string | null> {
		const hash = createHash('sha256');
		const handle = await fsp.open(dataPath, 'r').catch(() => null);
		if (!handle) return null;
		try {
			const buffer = Buffer.alloc(1024 * 1024);
			for (;;) {
				const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
				if (bytesRead === 0) break;
				hash.update(buffer.subarray(0, bytesRead));
			}
			return hash.digest('hex');
		} catch {
			return null;
		} finally {
			await handle.close().catch(() => undefined);
		}
	}

	async delete(keys: string | string[]): Promise<void> {
		const list = Array.isArray(keys) ? keys : [keys];
		for (const key of list) assertUsableKey(key);
		await this.ensureRoot();
		return this.serial(() => this.deleteUnlocked(list));
	}

	private async deleteUnlocked(list: string[]): Promise<void> {
		// Files go first and directory markers last (deepest first): removing a marker's sidecar
		// before its children would leave the now-unmarked empty directory behind on disk
		const ordered = [...list].sort((a, b) => {
			const aMarker = a.endsWith('/') ? 1 : 0;
			const bMarker = b.endsWith('/') ? 1 : 0;
			if (aMarker !== bMarker) return aMarker - bMarker;
			return b.length - a.length;
		});
		for (const key of ordered) {
			const isMarker = key.endsWith('/');
			const dataPath = this.resolveKey(key);
			// A symlink anywhere on the path refuses the delete outright: following one could
			// remove files outside the store root. Errors are never swallowed here - a delete
			// that did not happen must not be reported as done. (Removing a directory marker is
			// the one expected-failure case: a non-empty directory keeps its marker, because
			// callers remove content entry by entry first.)
			await this.assertNoSymlink(dataPath);
			if (isMarker) {
				await fsp.rm(this.sidecarPath(dataPath, true), { force: true });
				await fsp.rmdir(dataPath).catch((error: NodeJS.ErrnoException) => {
					if (error.code !== 'ENOTEMPTY' && error.code !== 'ENOENT' && error.code !== 'EEXIST') throw error;
				});
			} else {
				await fsp.rm(dataPath, { force: true });
				await fsp.rm(this.sidecarPath(dataPath, false), { force: true });
			}
		}
	}

	async list(options: {
		prefix?: string;
		delimiter?: string;
		cursor?: string;
		startAfter?: string;
		limit?: number;
	}): Promise<StoredObjectsPage> {
		await this.ensureRoot();
		const prefix = options.prefix ?? '';
		const limit = options.limit ?? 1000;
		const after = options.cursor ? Buffer.from(options.cursor, 'base64url').toString('utf8') : options.startAfter;
		const keys: string[] = [];
		const walk = async (dir: string, keyPrefix: string): Promise<void> => {
			let entries;
			try {
				entries = await fsp.readdir(dir, { withFileTypes: true });
			} catch (error) {
				if (isNotFound(error)) return;
				throw error;
			}
			for (const entry of entries) {
				if (
					entry.name.endsWith(META_SUFFIX) ||
					entry.name === DIR_MARKER ||
					entry.name.startsWith(TEMP_PREFIX) ||
					entry.name === MULTIPART_DIR
				)
					continue;
				const entryKey = `${keyPrefix}${entry.name}`;
				if (entry.isDirectory()) {
					const childPrefix = `${entryKey}/`;
					// Every key in a subtree sorts before the cursor if the subtree is before it and does not contain it.
					if (after !== undefined && childPrefix < after && !after.startsWith(childPrefix)) continue;
					const marker = await this.readSidecar(path.join(dir, entry.name), true);
					if (marker || this.plainDirectory(childPrefix)) keys.push(childPrefix);
					await walk(path.join(dir, entry.name), childPrefix);
				} else if (entry.isFile()) {
					keys.push(entryKey);
				}
				// Symlinks and special files are never listed
			}
		};
		// Walk only the subtree the prefix can match: a listing never scans the whole store.
		const lastSlash = prefix.lastIndexOf('/');
		const startKey = lastSlash === -1 ? '' : prefix.slice(0, lastSlash + 1);
		// A directory marker named by the prefix itself is an object in the page (the object
		// stores return it too); the walk below only discovers markers through their parents.
		if (prefix.endsWith('/') && prefix !== '' && (await this.headOf(prefix))) keys.push(prefix);
		const startDir = startKey === '' ? this.root : this.resolveKey(startKey);
		// The walk descends from here: refuse to enter through a symlinked directory, which
		// would list files outside the store under this prefix
		await this.assertNoSymlink(startDir);
		await walk(startDir, startKey);
		const delimited = new Set<string>();
		const objects: string[] = [];
		for (const key of keys) {
			if (!key.startsWith(prefix)) continue;
			if (options.delimiter) {
				const rest = key.slice(prefix.length);
				const slash = rest.indexOf(options.delimiter);
				if (slash !== -1) {
					// A directory marker also collapses into its delimited prefix.
					delimited.add(prefix + rest.slice(0, slash + 1));
					continue;
				}
			}
			objects.push(key);
		}
		const combined = [...objects, ...delimited].filter((key) => after === undefined || key > after).sort();
		const pageObjects: StoredObjectHead[] = [];
		const pagePrefixes: string[] = [];
		let last: string | undefined;
		let truncated = false;
		// Read metadata only for the requested page, not for all later objects. Look one item ahead for the cursor.
		for (const key of combined) {
			const isPrefix = delimited.has(key);
			const head = isPrefix ? null : await this.headOf(key);
			if (!isPrefix && !head) continue;
			if (pageObjects.length + pagePrefixes.length >= limit) {
				truncated = true;
				break;
			}
			if (isPrefix) pagePrefixes.push(key);
			else if (head) pageObjects.push(head);
			last = key;
		}
		return {
			objects: pageObjects,
			delimitedPrefixes: pagePrefixes,
			truncated,
			cursor: truncated && last ? Buffer.from(last).toString('base64url') : '',
		};
	}

	private multipartRoot(uploadId: string): string {
		if (!/^[A-Za-z0-9-]+$/.test(uploadId)) throw new Error('Invalid upload id');
		return path.join(this.root, MULTIPART_DIR, uploadId);
	}

	async createMultipartUpload(
		key: string,
		options?: { httpMetadata?: { contentType?: string }; createOnly?: boolean; plainData?: boolean },
	): Promise<StoredMultipartUpload> {
		assertUsableKey(key);
		await this.ensureRoot();
		const uploadId = randomUUID();
		return this.serial(async () => {
			const dir = this.multipartRoot(uploadId);
			await fsp.mkdir(dir, { recursive: true });
			await fsp.writeFile(
				path.join(dir, 'meta.json'),
				JSON.stringify({
					key,
					contentType: options?.httpMetadata?.contentType,
					createOnly: options?.createOnly === true,
					plainData: options?.plainData === true,
				}),
			);
			return this.multipartHandle(key, uploadId);
		});
	}

	resumeMultipartUpload(key: string, uploadId: string): StoredMultipartUpload {
		assertUsableKey(key);
		return this.multipartHandle(key, uploadId);
	}

	private multipartHandle(key: string, uploadId: string): StoredMultipartUpload {
		const dir = this.multipartRoot(uploadId);
		const readMeta = async () => {
			const meta = JSON.parse(await fsp.readFile(path.join(dir, 'meta.json'), 'utf8')) as {
				key: string;
				contentType?: string;
				createOnly?: boolean;
				plainData?: boolean;
			};
			if (meta.key !== key) throw new Error('Multipart upload belongs to another key');
			return meta;
		};
		return {
			uploadId,
			uploadPart: async (partNumber, value) => {
				await this.ensureRoot();
				return this.serialMultipart(uploadId, async () => {
					// The upload must already exist: recreating the directory here would
					// resurrect an aborted (or completed) upload under its old id - with a
					// fresh meta.json that has lost createOnly, silently dropping the
					// atomic no-replace guarantee its complete was created with.
					if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10000) throw new Error('Invalid multipart part number');
					await readMeta().catch((error) => {
						if (isNotFound(error)) throw new ApiError(404, 'UPLOAD_NOT_FOUND', 'Multipart upload not found');
						throw error;
					});
					const partPath = path.join(dir, `part-${partNumber}`);
					if (value instanceof ReadableStream) {
						const temp = `${partPath}-${randomUUID()}.tmp`;
						const hash = createHash('sha256');
						const tap = new Transform({
							transform(chunk: Buffer, _encoding, callback) {
								hash.update(chunk);
								callback(null, chunk);
							},
						});
						try {
							await pipeline(Readable.fromWeb(value as never), tap, createWriteStream(temp));
							await fsp.rename(temp, partPath);
							return { partNumber, etag: hash.digest('hex') };
						} finally {
							await fsp.rm(temp, { force: true });
						}
					}
					const bytes =
						typeof value === 'string' ? new TextEncoder().encode(value) : value instanceof ArrayBuffer ? new Uint8Array(value) : value;
					await fsp.writeFile(partPath, bytes);
					return { partNumber, etag: createHash('sha256').update(bytes).digest('hex') };
				});
			},
			complete: async (parts) => {
				await this.ensureRoot();
				return this.serialMultipart(uploadId, async () => {
					const meta = await readMeta().catch((error) => {
						if (isNotFound(error)) throw new ApiError(404, 'UPLOAD_NOT_FOUND', 'Multipart upload not found');
						throw error;
					});
					if (
						parts.length === 0 ||
						parts.some((part) => !Number.isInteger(part.partNumber) || part.partNumber < 1 || part.partNumber > 10000) ||
						new Set(parts.map((part) => part.partNumber)).size !== parts.length
					)
						throw new Error('Invalid multipart parts');
					const dataPath = this.resolveKey(meta.key);
					const temp = path.join(this.root, `${TEMP_PREFIX}${randomUUID()}`);
					const hash = createHash('sha256');
					async function* verifiedParts() {
						for (const part of [...parts].sort((a, b) => a.partNumber - b.partNumber)) {
							const data = await fsp.readFile(path.join(dir, `part-${part.partNumber}`));
							if (createHash('sha256').update(data).digest('hex') !== part.etag.toLowerCase()) {
								throw new Error(`Multipart part ${part.partNumber} etag mismatch`);
							}
							hash.update(data);
							yield data;
						}
					}
					try {
						// pipeline owns stream errors, closes the output, and propagates I/O failures.
						await pipeline(Readable.from(verifiedParts()), createWriteStream(temp));
						const result = await this.serial(async () => {
							await this.assertNoSymlink(dataPath);
							await fsp.mkdir(path.dirname(dataPath), { recursive: true });
							if (meta.createOnly) {
								try {
									await fsp.link(temp, dataPath);
									await fsp.unlink(temp);
								} catch (error) {
									if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
										const wrapped = new Error('Target already exists (create-only multipart publish)');
										(wrapped as Error & { cause?: unknown }).cause = error;
										throw wrapped;
									}
									throw error;
								}
							} else await publishFile(temp, dataPath);
							if (meta.plainData) await fsp.rm(this.sidecarPath(dataPath, false), { force: true });
							else
								await this.writeSidecar(dataPath, false, {
									etag: hash.digest('hex'),
									uploaded: new Date().toISOString(),
									contentType: meta.contentType,
								});
							return this.headOf(meta.key);
						});
						await fsp.rm(dir, { recursive: true, force: true });
						await fsp.rmdir(path.dirname(dir)).catch(() => undefined);
						return result;
					} finally {
						await fsp.rm(temp, { force: true }).catch(() => undefined);
					}
				});
			},
			abort: async () => {
				// Serialised with uploadPart/complete for this upload, and no
				// swallowed errors: force:true already treats a missing directory as
				// success, so anything that still throws is a real cleanup failure and
				// must propagate - a caller that hears "aborted" while the parts remain
				// on disk would drop the upload id and leak them permanently
				await this.serialMultipart(uploadId, async () => {
					try {
						await readMeta();
					} catch (error) {
						if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
						// An absent metadata file is harmless only when the upload directory is gone.
						// If a crash left an incomplete directory, fail closed rather than abort a
						// resource whose key binding can no longer be proved.
						try {
							await fsp.stat(dir);
						} catch (statError) {
							if ((statError as NodeJS.ErrnoException)?.code === 'ENOENT') return;
							throw statError;
						}
						throw error;
					}
					await fsp.rm(dir, { recursive: true, force: true });
					await fsp.rmdir(path.dirname(dir)).catch(() => undefined);
				});
			},
		};
	}
}
