import { requireOwner } from '../auth/sessions';
import { ApiError } from '../errors';
import { validatePath, validateSegment } from './paths';
import { zipStream, type BundleFile } from '../shares/bundle';
import { parseRange, assertConsistentRead } from './browse';
import { json, readJson } from '../http';
import { LIMITS, utf8ByteLength } from '../limits';
import { listStorages, type ResolvedStorage, resolveStorage, requireStorageId, requireWritable } from '../storages';
import { loadRegistry } from '../storage/registry';
import { Env } from '../types';
import { contentDisposition, describeFailure, signJWT, verifyJWT, getCurrentTimestamp } from '../utils';
import { driverOf } from '../drivers/resolve';

// --- Managed files (My Files): Owner-only file operations on any managed storage ---

// GET /api/admin/storages - The configured storages and their real capabilities; never credentials
export async function handleListStorages(request: Request, env: Env): Promise<Response> {
	await requireOwner(request, env.R2_STORAGE, env.JWT_SECRET, { mutating: false });
	const snapshot = await loadRegistry(env);
	const storages = await listStorages(env, snapshot);
	// The form needs to know the runtime: local paths only exist on Node, so Workers hides that type.
	return json({ storages, revision: snapshot.revision, runtime: env.RUNTIME_SERVICES?.kind ?? 'worker' }, 200, {
		'Cache-Control': 'no-store',
	});
}

// POST /api/admin/storages/{id}/test - Probe one configured storage without moving any bytes:
// object stores list a single key under their root, WebDAV/rclone gateways stat the root and
// read one listing page. Answers {id, available, entries, latencyMs}; a misconfigured entry
// answers 503 STORAGE_UNAVAILABLE like every other operation on it. Endpoints and credentials
// are never returned.
export async function handleTestStorage(request: Request, env: Env, storageId: string): Promise<Response> {
	await requireOwner(request, env.R2_STORAGE, env.JWT_SECRET, { mutating: true });
	const started = Date.now();
	const resolved = await resolveStorage(env, storageId);
	let entries: number;
	try {
		const driver = driverOf(resolved);
		if (!(await driver.stat(''))) throw new ApiError(503, 'STORAGE_UNAVAILABLE', 'This storage is not available');
		entries = (await driver.list('', undefined, 1)).entries.length;
	} catch (error) {
		console.error('Storage probe failed:', describeFailure(error));
		throw new ApiError(503, 'STORAGE_UNAVAILABLE', 'This storage is not available');
	}
	return json({ id: resolved.info.id, available: true, entries, latencyMs: Date.now() - started }, 200, {
		'Cache-Control': 'no-store',
	});
}

async function filesQuery(
	request: Request,
	env: Env,
): Promise<{ resolved: ResolvedStorage; storageId: string; path: string; driver: ReturnType<typeof driverOf> }> {
	const { searchParams } = new URL(request.url);
	const resolved = await resolveStorage(env, requireStorageId(searchParams.get('storageId')));
	const driver = driverOf(resolved);
	return {
		resolved,
		storageId: resolved.info.id,
		path: validatePath(searchParams.get('path') ?? '', { allowRoot: true }),
		driver,
	};
}

// GET /api/admin/files?storageId=&path=&cursor=&limit= - One directory, one bounded page
export async function handleListFiles(request: Request, env: Env): Promise<Response> {
	await requireOwner(request, env.R2_STORAGE, env.JWT_SECRET, { mutating: false });
	const { storageId, path, driver: reader } = await filesQuery(request, env);
	const { searchParams } = new URL(request.url);
	const rawLimit = searchParams.get('limit');
	const limit = rawLimit === null ? undefined : Number(rawLimit);
	if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
		throw new ApiError(400, 'INVALID_REQUEST', 'Invalid limit');
	}
	const cursor = searchParams.get('cursor') || undefined;
	if (cursor !== undefined && cursor.length > 2048) {
		throw new ApiError(400, 'INVALID_CURSOR', 'Invalid listing cursor');
	}
	const entry = await reader.stat(path);
	if (path !== '' && entry === null) throw new ApiError(404, 'FILE_NOT_FOUND', 'Directory not found');
	if (entry && entry.kind !== 'directory') throw new ApiError(400, 'INVALID_PATH', 'Path is a file, not a directory');
	const page = await reader.list(path, cursor, limit);
	return json({ storageId, path, entries: page.entries, cursor: page.cursor }, 200, { 'Cache-Control': 'no-store' });
}

// Exact path lookup for transfer preflight; no recursive destination scan.
export async function handleStatFile(request: Request, env: Env): Promise<Response> {
	await requireOwner(request, env.R2_STORAGE, env.JWT_SECRET, { mutating: false });
	const { path, driver } = await filesQuery(request, env);
	return json({ entry: await driver.stat(path) }, 200, { 'Cache-Control': 'no-store' });
}

// MIME types that may be shown inline in the Owner's browser. Anything else downloads; HTML and SVG
// are never served inline from this origin, and inline responses carry a sandbox policy regardless.
const INLINE_MIME = /^(image\/(png|jpeg|gif|webp|avif)|audio\/[a-z0-9.+-]+|video\/[a-z0-9.+-]+|application\/pdf|text\/plain)$/i;

// GET|HEAD /api/admin/files/content?storageId=&path=&disposition= - Streamed download / preview, with Range
export async function handleFileContent(request: Request, env: Env): Promise<Response> {
	await requireOwner(request, env.R2_STORAGE, env.JWT_SECRET, { mutating: false });
	const { path, resolved, driver: reader } = await filesQuery(request, env);
	if (path === '') {
		throw new ApiError(400, 'INVALID_PATH', 'A file path is required');
	}
	const head = await reader.head(path);
	if (!head || head.kind !== 'file') {
		throw new ApiError(404, 'FILE_NOT_FOUND', 'File not found');
	}
	// Some providers (a WebDAV PROPFIND without getcontentlength) cannot report a size up front:
	// then a range is not attempted and HEAD omits Content-Length instead of sending "undefined".
	const size = head.size;
	const name = path.split('/').pop() as string;

	// If-Range: only serve a range of the exact version the caller named; anything else is a full read
	const ifRange = request.headers.get('If-Range');
	// A storage that does not declare range reads is never ranged, whatever the client asks for
	const rangeAllowed = resolved.info.capabilities.rangeRead;
	const rangeHeader =
		!rangeAllowed || size === undefined || (ifRange !== null && ifRange !== head.version) ? null : request.headers.get('Range');
	const range = parseRange(rangeHeader, size ?? 0);
	const total = size ?? 0;
	if (range.kind === 'unsatisfiable') {
		return new Response(null, {
			status: 416,
			headers: { 'Content-Range': `bytes */${total}`, 'Cache-Control': 'no-store' },
		});
	}

	const { searchParams } = new URL(request.url);
	const mime = head.mimeType ?? 'application/octet-stream';
	const inline = searchParams.get('disposition') === 'inline' && INLINE_MIME.test(mime);
	const headers: Record<string, string> = {
		'Content-Type': mime,
		'Content-Disposition': inline ? `inline; filename*=UTF-8''${encodeURIComponent(name)}` : contentDisposition(name),
		'Accept-Ranges': rangeAllowed && size !== undefined ? 'bytes' : 'none',
		ETag: head.version as string,
		'Cache-Control': 'no-store',
		'X-Content-Type-Options': 'nosniff',
	};
	if (inline) {
		headers['Content-Security-Policy'] = 'sandbox';
	}
	if (head.version === undefined) {
		delete headers.ETag;
	}

	if (request.method === 'HEAD') {
		if (range.kind === 'range') {
			headers['Content-Range'] = `bytes ${range.offset}-${range.offset + range.length - 1}/${total}`;
			headers['Content-Length'] = String(range.length);
			return new Response(null, { status: 206, headers });
		}
		// With no size from the provider, HEAD is still valid without Content-Length
		if (size !== undefined) headers['Content-Length'] = String(size);
		return new Response(null, { status: 200, headers });
	}

	const read = await reader.read(path, range);
	if (!read) {
		throw new ApiError(404, 'FILE_NOT_FOUND', 'File not found');
	}
	// A response must describe a single version; do not serve a range calculated from stale metadata.
	await assertConsistentRead(head, read, range);
	if (read.version !== undefined) headers.ETag = read.version;
	else delete headers.ETag;
	if (read.range) {
		headers['Content-Range'] = `bytes ${read.range.offset}-${read.range.offset + read.range.length - 1}/${read.size}`;
		headers['Content-Length'] = String(read.range.length);
		return new Response(read.body, { status: 206, headers });
	}
	headers['Content-Length'] = String(read.size);
	return new Response(read.body, { status: 200, headers });
}

function decodeBase64(value: string): Uint8Array {
	try {
		return Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
	} catch {
		throw new ApiError(400, 'INVALID_REQUEST', 'Content is not valid base64');
	}
}

// PUT /api/admin/files/content {storageId, path, expectedVersion, content} - Overwrites one
// text file while it is still exactly expectedVersion (CAS via onlyIf etagMatches).
// `contentBase64` (instead of `content`) writes raw bytes, for text the client encoded itself (GBK, Shift_JIS, UTF-16...).
// Either form is bounded to 1 MiB of file bytes; storages without conditional writes refuse with 501.
export async function handleSaveFileContent(request: Request, env: Env): Promise<Response> {
	await requireOwner(request, env.R2_STORAGE, env.JWT_SECRET, { mutating: true });
	const body = await readJson<{
		storageId?: unknown;
		path?: unknown;
		expectedVersion?: unknown;
		content?: unknown;
		contentBase64?: unknown;
	}>(request, Math.ceil((LIMITS.maxTextBytes * 4) / 3) + 8192);
	const resolved = await resolveStorage(env, requireStorageId(body.storageId));
	requireWritable(resolved.info);
	if (!resolved.info.capabilities.conditionalWrite) {
		throw new ApiError(501, 'CAPABILITY_NOT_SUPPORTED', 'This storage does not support version-checked writes');
	}
	const path = validatePath(body.path);
	if (typeof body.expectedVersion !== 'string' || body.expectedVersion === '') {
		throw new ApiError(400, 'INVALID_REQUEST', 'An expected version is required');
	}
	let content: string | Uint8Array;
	if (typeof body.contentBase64 === 'string' && body.content === undefined) {
		content = decodeBase64(body.contentBase64);
	} else if (typeof body.content === 'string' && body.contentBase64 === undefined) {
		content = body.content;
	} else {
		throw new ApiError(400, 'INVALID_REQUEST', 'Send either text content or base64 content');
	}
	if ((typeof content === 'string' ? utf8ByteLength(content) : content.length) > LIMITS.maxTextBytes) {
		throw new ApiError(413, 'PAYLOAD_TOO_LARGE', `Text is larger than the ${LIMITS.maxTextBytes / 1024 / 1024} MiB limit`);
	}
	const saved = await driverOf(resolved).saveText(path, body.expectedVersion, content);
	return json({ version: saved.etag, size: saved.size }, 200, { 'Cache-Control': 'no-store' });
}

// POST /api/admin/files/bundle/authorize, then GET /api/admin/files/bundle?token=... {storageId?, dir} | {storageId?, files: [{path, name}], filename?}
// Streams one zip of managed files, for the file manager's and the share composer's
// directory download buttons. Exactly one of dir (a whole directory, paths stored
// relative to it, archive named after it) and files (explicit paths with archive names,
// for reference groups whose storage paths do not share one directory) must be given.
// Missing files fail fast with 404; the total stays under the bundle byte ceiling.
type BundleRequest = { storageId?: unknown; dir?: unknown; files?: unknown; filename?: unknown };
export async function handleAuthorizeManagedBundle(request: Request, env: Env): Promise<Response> {
	const owner = await requireOwner(request, env.R2_STORAGE, env.JWT_SECRET, { mutating: true });
	const body = await readJson<BundleRequest>(request, 65536);
	if (typeof body.dir !== 'string' && !Array.isArray(body.files))
		throw new ApiError(400, 'INVALID_REQUEST', 'A directory or file list is required');
	const resolved = await resolveStorage(env, requireStorageId(body.storageId));
	const now = getCurrentTimestamp();
	const token = await signJWT(
		{
			type: 'managed-bundle',
			iat: now,
			exp: now + 60,
			owner: owner.key,
			body: { ...body, storageId: resolved.info.id },
		},
		env.JWT_SECRET,
	);
	if (token.length > 12000) throw new ApiError(413, 'PAYLOAD_TOO_LARGE', 'Select a directory or fewer files');
	return json({ url: `/api/admin/files/bundle?token=${token}` }, 200, { 'Cache-Control': 'no-store' });
}
export async function handleDownloadManagedBundle(request: Request, env: Env): Promise<Response> {
	const owner = await requireOwner(request, env.R2_STORAGE, env.JWT_SECRET, { mutating: false });
	const token = new URL(request.url).searchParams.get('token');
	let body: BundleRequest;
	try {
		if (!token || token.length > 12000) throw new Error('Invalid token');
		const claims = (await verifyJWT(token, env.JWT_SECRET)) as {
			type: string;
			owner: string;
			exp: number;
			body: BundleRequest;
		};
		if (claims.type !== 'managed-bundle' || claims.owner !== owner.key || claims.exp <= getCurrentTimestamp())
			throw new Error('Invalid token');
		body = claims.body;
	} catch {
		throw new ApiError(401, 'AUTH_INVALID', 'Download authorization expired');
	}
	const resolved = await resolveStorage(env, requireStorageId(body.storageId));
	const driver = driverOf(resolved);
	const listPage = (prefix: string, cursor?: string) => driver.list(prefix, cursor);
	const statEntry = (path: string) => driver.stat(path);
	const readFull = async (path: string) => {
		const read = await driver.read(path, { kind: 'full' });
		if (!read) throw new ApiError(404, 'FILE_NOT_FOUND', 'File not found');
		return read;
	};

	let wanted: { path: string; name: string }[];
	let zipName: string;
	if (typeof body.dir === 'string') {
		const dir = validatePath(body.dir, { allowRoot: false });
		const target = await statEntry(dir);
		if (!target) throw new ApiError(404, 'FILE_NOT_FOUND', 'Directory not found');
		if (target.kind !== 'directory') throw new ApiError(400, 'INVALID_REQUEST', 'Not a directory');
		wanted = [];
		const walk = async (prefix: string): Promise<void> => {
			let cursor: string | undefined;
			do {
				const page = await listPage(prefix, cursor);
				for (const entry of page.entries) {
					if (entry.kind === 'directory') {
						await walk(entry.path);
					} else {
						if (wanted.length >= 1000) throw new ApiError(413, 'TOO_MANY_FILES', 'Download fewer files at a time');
						wanted.push({ path: entry.path, name: entry.path.slice(dir.length + 1) });
					}
				}
				cursor = page.cursor ?? undefined;
			} while (cursor);
		};
		await walk(dir);
		zipName = `${dir.split('/').pop() as string}.zip`;
	} else if (Array.isArray(body.files)) {
		if (body.files.length === 0 || body.files.length > 1000) {
			throw new ApiError(400, 'INVALID_REQUEST', 'A non-empty file list is required');
		}
		wanted = [];
		for (const item of body.files) {
			if (typeof item !== 'object' || item === null) throw new ApiError(400, 'INVALID_REQUEST', 'Invalid file list');
			const record = item as Record<string, unknown>;
			const path = validatePath(record.path);
			const name = typeof record.name === 'string' ? record.name : '';
			if (name === '' || utf8ByteLength(name) > LIMITS.maxPathBytes) {
				throw new ApiError(400, 'INVALID_REQUEST', 'Invalid archive name');
			}
			for (const segment of name.split('/')) validateSegment(segment);
			const target = await statEntry(path);
			if (!target) throw new ApiError(404, 'FILE_NOT_FOUND', 'File not found');
			if (target.kind !== 'file') throw new ApiError(400, 'INVALID_REQUEST', 'Only files can be bundled');
			wanted.push({ path, name });
		}
		const filename = typeof body.filename === 'string' && body.filename !== '' ? body.filename : 'bundle';
		for (const segment of filename.split('/')) validateSegment(segment);
		zipName = filename.endsWith('.zip') ? filename : `${filename}.zip`;
	} else {
		throw new ApiError(400, 'INVALID_REQUEST', 'A directory or file list is required');
	}

	const parts: BundleFile[] = [];
	let total = 0;
	for (const file of wanted) {
		const meta = await statEntry(file.path);
		if (!meta || meta.kind !== 'file' || meta.size === undefined)
			throw new ApiError(404, 'FILE_NOT_FOUND', 'File not found or size unavailable');
		total += meta.size;
		if (total > LIMITS.maxBundleBytes) {
			throw new ApiError(413, 'FILE_TOO_LARGE', 'This folder is too large to bundle');
		}
		parts.push({
			name: file.name,
			size: meta.size,
			body: null,
			open: async () => {
				const read = await readFull(file.path);
				if (read.size !== meta.size || !read.body) {
					await read.body?.cancel().catch(() => undefined);
					throw new Error('File changed while creating ZIP');
				}
				return read.body;
			},
		});
	}
	if (parts.length === 0) {
		throw new ApiError(404, 'FILE_NOT_FOUND', 'No downloadable files');
	}
	const { body: zipBody } = zipStream(parts);
	return new Response(zipBody, {
		status: 200,
		headers: {
			'Content-Type': 'application/zip',
			'Content-Disposition': contentDisposition(zipName),
			'Cache-Control': 'no-store',
			'X-Content-Type-Options': 'nosniff',
			'Referrer-Policy': 'no-referrer',
		},
	});
}
