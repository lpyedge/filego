import { requireOwner } from '../auth/sessions';
import { ApiError } from '../errors';
import { parseRange, assertConsistentRead } from '../files/browse';
import type { FileEntry, FileRead, RangeResult } from '../files/model';
import type { Driver } from '../drivers/resolve';
import { referenceEntries, collectReferences, fileInfo, childId, childPath, liveTarget, parseLocation } from './source';
import { validatePath, validateSegment } from '../files/paths';
import { json, readJson, sessionErrorToApi } from '../http';
import { LIMITS } from '../limits';
import { enforceRateLimit, enforceGlobalRateLimit } from '../ratelimit';
import { SessionError, abandonSession, getSessionRecord } from '../session';
import {
	SHARES_PAGE_DEFAULT,
	SHARES_PAGE_MAX,
	listShares,
	extendShare,
	revokeShare,
	getChest,
	finalizeChest,
	updateShareTitle,
	normalizeTitle,
} from './store';
import { fileKey } from '../storage/keys';
import { openSession } from '../uploads/store';
import { Env, ChestFile, RetrieveChestResponse, ChestManifest, ReferenceLocation } from '../types';
import { dataBucket } from '../storage/buckets';
import { zipStream, type BundleFile } from './bundle';
import { bearerToken } from '../uploads/authorization';
import {
	getCurrentTimestamp,
	signJWT,
	verifyJWT,
	isValidUUID,
	isValidValidityDays,
	isValidRetrievalCode,
	createChestJWT,
	verifyChestJWT,
	createDownloadJWT,
	DOWNLOAD_COOKIE_SECONDS,
	verifyDownloadJWT,
	contentDisposition,
	generateUUID,
	calculateExpiry,
} from '../utils';

// GET /api/admin/shares?limit=&cursor= - Owner's live shares, one bounded page at a time
export async function handleListShares(request: Request, env: Env): Promise<Response> {
	await requireOwner(request, env.R2_STORAGE, env.JWT_SECRET, { mutating: false });
	const { searchParams } = new URL(request.url);
	const raw = searchParams.get('limit');
	const limit = raw === null ? SHARES_PAGE_DEFAULT : Number(raw);
	if (!Number.isInteger(limit) || limit < 1 || limit > SHARES_PAGE_MAX) {
		throw new ApiError(400, 'INVALID_REQUEST', `limit must be a whole number from 1 to ${SHARES_PAGE_MAX}`);
	}
	const cursor = searchParams.get('cursor') || undefined;
	if (cursor !== undefined && cursor.length > 2048) {
		throw new ApiError(400, 'INVALID_REQUEST', 'Invalid cursor');
	}
	return json(await listShares(env.R2_STORAGE, getCurrentTimestamp(), limit, cursor), 200, { 'Cache-Control': 'no-store' });
}

// PATCH /api/admin/shares/:sessionId {validityDays?, title?} - Owner moves a live share's expiry later,
// or permanent (-1), and/or renames its label. Either field may be omitted; at least one must be present.
export async function handleExtendShare(request: Request, env: Env, sessionId: string): Promise<Response> {
	await requireOwner(request, env.R2_STORAGE, env.JWT_SECRET, { mutating: true });
	if (!isValidUUID(sessionId)) throw new ApiError(404, 'SHARE_NOT_FOUND', 'Share not found');
	const { validityDays, title: rawTitle } = await readJson<{ validityDays?: unknown; title?: unknown }>(request);
	const wantsTitle = rawTitle !== undefined;
	const title = wantsTitle ? normalizeTitle(rawTitle) : undefined;
	if (validityDays === undefined && !wantsTitle) {
		throw new ApiError(400, 'INVALID_REQUEST', 'Nothing to update');
	}
	if (validityDays !== undefined && !isValidValidityDays(validityDays)) {
		throw new ApiError(400, 'INVALID_REQUEST', 'validityDays must be one of 1, 3, 7, 14, 30, 90 or -1 (permanent)');
	}
	try {
		const expiresAt =
			validityDays === undefined
				? ((await getSessionRecord(env.R2_STORAGE, sessionId))?.record.expiresAt ?? null)
				: await extendShare(env.R2_STORAGE, sessionId, validityDays, getCurrentTimestamp());
		if (wantsTitle) await updateShareTitle(env.R2_STORAGE, sessionId, title);
		return json({ expiresAt, title: title === undefined && !wantsTitle ? undefined : (title ?? null) }, 200, {
			'Cache-Control': 'no-store',
		});
	} catch (error) {
		if (error instanceof SessionError && (error.code === 'NOT_FOUND' || error.code === 'INVALID_TRANSITION')) {
			throw new ApiError(404, 'SHARE_NOT_FOUND', 'Share not found');
		}
		if (error instanceof SessionError) throw sessionErrorToApi(error);
		throw error;
	}
}

// DELETE /api/admin/shares/:sessionId - Owner withdraws a share; the code stops working at once
export async function handleRevokeShare(request: Request, env: Env, sessionId: string): Promise<Response> {
	await requireOwner(request, env.R2_STORAGE, env.JWT_SECRET, { mutating: true });
	if (!isValidUUID(sessionId)) throw new ApiError(404, 'SHARE_NOT_FOUND', 'Share not found');
	try {
		const removed = await revokeShare(env.R2_STORAGE, sessionId, getCurrentTimestamp(), dataBucket(env));
		return json({ revoked: true, contentRemoved: removed }, 200, { 'Cache-Control': 'no-store' });
	} catch (error) {
		if (error instanceof SessionError) {
			if (error.code === 'NOT_FOUND' || error.code === 'INVALID_TRANSITION') {
				throw new ApiError(404, 'SHARE_NOT_FOUND', 'Share not found');
			}
			throw sessionErrorToApi(error);
		}
		throw error;
	}
}

// POST /api/retrieve - Look up a chest. The code travels in the JSON body, never in the URL.
export async function handleRetrieveChest(request: Request, env: Env): Promise<Response> {
	await enforceRateLimit(env.RETRIEVE_LIMITER, request, 'retrieve');
	// Many addresses together (a botnet, rotating proxies) are capped here, after the per-client limit
	await enforceGlobalRateLimit(env.RETRIEVE_GLOBAL_LIMITER, 'retrieve');
	const body = await readJson<{ code?: unknown; folder?: unknown; cursor?: unknown }>(request);
	if (typeof body.code !== 'string') {
		throw new ApiError(400, 'INVALID_REQUEST', 'Retrieval code is required');
	}
	if (!isValidRetrievalCode(body.code)) {
		throw new ApiError(400, 'INVALID_CODE', 'Invalid retrieval code format');
	}

	const manifest = await getChest(env.R2_STORAGE, body.code, getCurrentTimestamp());
	if (!manifest) {
		throw new ApiError(404, 'CHEST_NOT_FOUND', 'Retrieval code not found or expired');
	}

	const entries = referenceEntries(manifest);
	const files: ChestFile[] = [];
	let cursor: string | null | undefined;
	if (body.folder !== undefined) {
		const location = parseLocation(body.folder);
		const target = await liveTarget(env, manifest, location.rootId, location);
		if (!target || target.entry.kind !== 'directory') throw new ApiError(404, 'FILE_NOT_FOUND', 'Folder not found');
		const driver = target.driver;
		if (body.cursor !== undefined && (typeof body.cursor !== 'string' || body.cursor.length > 2048))
			throw new ApiError(400, 'INVALID_CURSOR', 'Invalid cursor');
		const page = await driver.list(target.path, body.cursor as string | undefined, 100);
		cursor = page.cursor;
		for (const entry of page.entries) {
			childPath(target.path, entry);
			const relative = location.path ? `${location.path}/${entry.name}` : entry.name;
			// Non-object drivers may omit directory timestamps; fill from a stat best effort.
			let listed = entry;
			if (entry.kind === 'directory' && entry.modifiedAt === undefined) {
				const child = target.path ? `${target.path}/${entry.name}` : entry.name;
				const stated = await driver.stat(child).catch(() => null);
				if (stated?.modifiedAt) listed = { ...entry, modifiedAt: stated.modifiedAt };
			}
			const reference = { rootId: location.rootId, path: relative };
			files.push({ ...fileInfo(await childId(reference), entry.name, listed), reference, note: false });
		}
	} else {
		const known = new Set(entries.map((entry) => entry.fileId));
		for (const file of manifest.files) {
			if (!known.has(file.fileId)) {
				files.push({ ...file, note: file.isText });
				continue;
			}
			const live = await liveTarget(env, manifest, file.fileId).catch(() => null);
			if (!live) {
				files.push({ ...file, alive: false, note: false });
				continue;
			}
			files.push({
				...fileInfo(file.fileId, file.filename, live.entry),
				note: false,
				...(live.entry.kind === 'directory' ? { reference: { rootId: file.fileId, path: '' } } : {}),
			});
		}
		if (!files.some((file) => file.alive !== false)) throw new ApiError(404, 'CHEST_NOT_FOUND', 'Retrieval code not found or expired');
	}

	const response: RetrieveChestResponse = {
		files,
		...(cursor !== undefined ? { cursor } : {}),
		chestToken: await createChestJWT(manifest.sessionId, body.code, manifest.expiresAt, env.JWT_SECRET),
		expiryDate: manifest.expiresAt ? new Date(manifest.expiresAt * 1000).toISOString() : null,
		title: typeof manifest.title === 'string' && manifest.title !== '' ? manifest.title : null,
	};
	return json(response, 200, { 'Cache-Control': 'no-store' });
}

const DOWNLOAD_COOKIE_PREFIX = 'filego_dl_';

function downloadCookieName(fileId: string): string {
	return `${DOWNLOAD_COOKIE_PREFIX}${fileId}`;
}

// Reads one cookie by name from a Cookie header
function cookieValue(header: string | null, name: string): string | null {
	for (const part of (header ?? '').split(';')) {
		const [key, ...rest] = part.trim().split('=');
		if (key === name) {
			return rest.join('=');
		}
	}
	return null;
}

// POST /api/download/authorize - Trade the retrieval token for a download Cookie for one file
export async function handleAuthorizeDownload(request: Request, env: Env): Promise<Response> {
	await enforceRateLimit(env.RETRIEVE_LIMITER, request, 'download-authorize');
	let chest;
	try {
		chest = await verifyChestJWT(bearerToken(request), env.JWT_SECRET);
	} catch (error) {
		if (error instanceof ApiError) throw error;
		throw new ApiError(401, 'AUTH_INVALID', 'Invalid token');
	}

	const { fileId, reference: rawReference } = await readJson<{ fileId?: unknown; reference?: unknown }>(request);
	if (typeof fileId !== 'string' || !isValidUUID(fileId)) {
		throw new ApiError(400, 'INVALID_REQUEST', 'Invalid file ID format');
	}

	const manifest = await getChest(env.R2_STORAGE, chest.code, getCurrentTimestamp());
	if (!manifest || manifest.sessionId !== chest.sessionId) {
		throw new ApiError(404, 'CHEST_NOT_FOUND', 'Retrieval code not found or expired');
	}
	const reference = rawReference === undefined ? undefined : parseLocation(rawReference);
	if (reference && (reference.path === '' || (await childId(reference)) !== fileId))
		throw new ApiError(404, 'FILE_NOT_FOUND', 'File not found in this chest');
	if (reference || isReferenceFile(manifest, fileId)) {
		const live = await liveTarget(env, manifest, fileId, reference);
		if (!live || live.entry.kind !== 'file') throw new ApiError(404, 'FILE_NOT_FOUND', 'File not found in this chest');
	} else if (!manifest.files.some((file) => file.fileId === fileId)) {
		throw new ApiError(404, 'FILE_NOT_FOUND', 'File not found in this chest');
	}
	const token = await createDownloadJWT(
		{ sessionId: chest.sessionId, code: chest.code, fileId, ...(reference ? { reference } : {}) },
		env.JWT_SECRET,
	);
	// Path-scoped to this file, so the browser sends it only to this file's download URL
	const cookie = [
		`${downloadCookieName(fileId)}=${token}`,
		'HttpOnly',
		'Secure',
		'SameSite=Strict',
		`Path=/api/download/${fileId}`,
		`Max-Age=${DOWNLOAD_COOKIE_SECONDS}`,
	].join('; ');

	return json({ authorized: true, fileId }, 200, { 'Cache-Control': 'no-store', 'Set-Cookie': cookie });
}

// GET|HEAD /api/download/:fileId - Authorized file download or metadata.
export async function handleDownloadFile(request: Request, env: Env, fileId: string): Promise<Response> {
	const token = cookieValue(request.headers.get('Cookie'), downloadCookieName(fileId));
	if (!token) {
		throw new ApiError(401, 'AUTH_REQUIRED', 'Download authorization required');
	}

	let claims;
	try {
		claims = await verifyDownloadJWT(token, env.JWT_SECRET);
	} catch {
		throw new ApiError(401, 'AUTH_INVALID', 'Download authorization expired');
	}
	if (claims.fileId !== fileId || !isValidUUID(fileId)) {
		throw new ApiError(401, 'AUTH_INVALID', 'Download authorization does not match this file');
	}

	// The cookie says who may download; the chest decides whether it still may (expiry, revocation)
	const manifest = await getChest(env.R2_STORAGE, claims.code, getCurrentTimestamp());
	if (!manifest || manifest.sessionId !== claims.sessionId) throw new ApiError(404, 'FILE_NOT_FOUND', 'File not found or chest expired');
	const reference = claims.reference;
	if (reference || isReferenceFile(manifest, fileId)) {
		if (reference && (await childId(reference)) !== fileId) throw new ApiError(404, 'FILE_NOT_FOUND', 'File not found');
		const live = await liveTarget(env, manifest, fileId, reference);
		if (!live || live.entry.kind !== 'file') throw new ApiError(404, 'FILE_NOT_FOUND', 'File not found or share expired');
		const driver = live.driver;
		return downloadResponse(request, live.entry, live.filename.split('/').pop()!, driver.features.rangeRead, async (range) => {
			const read = await driver.read(live.path, range);
			if (!read) throw new ApiError(404, 'FILE_NOT_FOUND', 'File not found');
			return read;
		});
	}
	const file = manifest.files.find((candidate) => candidate.fileId === fileId);
	if (!file) throw new ApiError(404, 'FILE_NOT_FOUND', 'File not found or share expired');
	const bucket = dataBucket(env);
	const key = fileKey(claims.sessionId, fileId);
	const head = await bucket.head(key);
	if (!head) throw new ApiError(404, 'FILE_NOT_FOUND', 'File not found in storage');
	return downloadResponse(
		request,
		{ path: file.filename, name: file.filename, kind: 'file', size: head.size, version: head.etag, mimeType: file.mimeType },
		file.filename,
		true,
		async (range) => {
			const object = await bucket.get(key, range.kind === 'range' ? { range: { offset: range.offset, length: range.length } } : undefined);
			if (!object) throw new ApiError(404, 'FILE_NOT_FOUND', 'File not found in storage');
			return {
				body: object.body,
				size: object.size,
				version: object.etag,
				mimeType: file.mimeType,
				...(range.kind === 'range' ? { range: { offset: range.offset, length: range.length } } : {}),
			};
		},
	);
}

/** Shared HTTP download semantics for live references and share-owned objects. */
async function downloadResponse(
	request: Request,
	head: FileEntry,
	filename: string,
	supportsRange: boolean,
	read: (range: RangeResult) => Promise<FileRead>,
): Promise<Response> {
	const version = head.version;
	const etag = version && (version.startsWith('"') || version.startsWith('W/"') ? version : `"${version}"`);
	const ifRange = request.headers.get('If-Range');
	const canRange = supportsRange && head.size !== undefined;
	const range = parseRange(
		request.method !== 'HEAD' && canRange && (!ifRange || (!!etag && !etag.startsWith('W/') && (ifRange === etag || ifRange === version)))
			? request.headers.get('Range')
			: null,
		head.size ?? 0,
	);
	const headers = new Headers({
		'Content-Type': head.mimeType ?? 'application/octet-stream',
		'Content-Disposition': contentDisposition(filename),
		'Accept-Ranges': canRange ? 'bytes' : 'none',
		'Cache-Control': 'no-store',
		'X-Content-Type-Options': 'nosniff',
		'Referrer-Policy': 'no-referrer',
		...(etag ? { ETag: etag } : {}),
	});
	if (range.kind === 'unsatisfiable') {
		headers.set('Content-Range', `bytes */${head.size}`);
		return new Response(null, { status: 416, headers });
	}
	if (request.method === 'HEAD') {
		if (head.size !== undefined) headers.set('Content-Length', String(head.size));
		return new Response(null, { status: 200, headers });
	}
	const result = await read(range);
	await assertConsistentRead(head, result, range);
	headers.set('Content-Type', result.mimeType ?? head.mimeType ?? 'application/octet-stream');
	headers.set('Content-Length', String(result.range?.length ?? result.size));
	if (result.range)
		headers.set('Content-Range', `bytes ${result.range.offset}-${result.range.offset + result.range.length - 1}/${result.size}`);
	return new Response(result.body, { status: result.range ? 206 : 200, headers });
}

/**
 * POST /api/download/bundle - Streams one zip holding every currently downloadable file of
 * the share (staged uploads plus live references, dead ones skipped), named by the manifest's
 * display names. An optional JSON body {dir} scopes the bundle to one folder (paths inside
 * are stored relative to it, and the archive takes the folder's name). The bundle is
 * assembled while streaming with constant memory; entries are stored, not deflated.
 * Bearer: the retrieval credential, like download authorization.
 */
interface BundleScope {
	dir: string;
	folder?: ReferenceLocation;
}
async function bundleScope(request: Request): Promise<BundleScope> {
	let dir = '';
	let folder: ReferenceLocation | undefined;
	try {
		const text = await request.text();
		if (text.length > LIMITS.maxJsonRequestBytes) throw new ApiError(413, 'INVALID_REQUEST', 'Bundle parameters are too large');
		if (text.trim() !== '') {
			const body = JSON.parse(text) as { dir?: unknown; folder?: unknown };
			if (typeof body !== 'object' || body === null) throw new ApiError(400, 'INVALID_REQUEST', 'Invalid directory');
			if (body.folder !== undefined) folder = parseLocation(body.folder);
			if (body.dir !== undefined) {
				if (typeof body.dir !== 'string' || body.dir === '') throw new ApiError(400, 'INVALID_REQUEST', 'Invalid directory');
				dir = body.dir.replace(/^\/+/, '').replace(/\/+$/, '');
				if (dir === '' || dir.length > LIMITS.maxPathBytes) throw new ApiError(400, 'INVALID_REQUEST', 'Invalid directory');
				for (const segment of dir.split('/')) validateSegment(segment);
			}
		}
	} catch (error) {
		// An empty body means the whole share; anything else malformed is rejected
		if (error instanceof ApiError) throw error;
		if (error instanceof SyntaxError) throw new ApiError(400, 'INVALID_REQUEST', 'Invalid directory');
		throw error;
	}
	if (dir && folder) throw new ApiError(400, 'INVALID_REQUEST', 'Select one bundle scope');
	return { dir, folder };
}
async function bundleChest(request: Request, env: Env) {
	try {
		return await verifyChestJWT(bearerToken(request), env.JWT_SECRET);
	} catch (error) {
		if (error instanceof ApiError) throw error;
		throw new ApiError(401, 'AUTH_INVALID', 'Invalid token');
	}
}
/** Short, narrowly scoped download URL; no browser Blob and no retrieval token in the URL. */
export async function handleAuthorizeShareBundle(request: Request, env: Env): Promise<Response> {
	const chest = await bundleChest(request, env);
	const manifest = await getChest(env.R2_STORAGE, chest.code, getCurrentTimestamp());
	if (!manifest || manifest.sessionId !== chest.sessionId)
		throw new ApiError(404, 'CHEST_NOT_FOUND', 'Retrieval code not found or expired');
	const scope = await bundleScope(request);
	if (scope.folder) {
		const live = await liveTarget(env, manifest, scope.folder.rootId, scope.folder);
		if (!live || live.entry.kind !== 'directory') throw new ApiError(404, 'FILE_NOT_FOUND', 'Folder not found');
	}
	const now = getCurrentTimestamp();
	const token = await signJWT(
		{ type: 'share-bundle', code: chest.code, sessionId: chest.sessionId, ...scope, iat: now, exp: now + 60 },
		env.JWT_SECRET,
	);
	return json({ url: `/api/download/bundle?token=${encodeURIComponent(token)}` }, 200, {
		'Cache-Control': 'no-store',
		'Referrer-Policy': 'no-referrer',
	});
}
export async function handleDownloadBundle(request: Request, env: Env): Promise<Response> {
	let chest: { code: string; sessionId: string };
	let scope: BundleScope;
	if (request.method === 'GET') {
		try {
			const token = new URL(request.url).searchParams.get('token');
			if (!token || token.length > 8192) throw new Error('Missing bundle token');
			const payload = await verifyJWT(token, env.JWT_SECRET);
			if (
				payload.type !== 'share-bundle' ||
				typeof payload.code !== 'string' ||
				typeof payload.sessionId !== 'string' ||
				typeof payload.dir !== 'string'
			)
				throw new Error('Invalid bundle token');
			chest = { code: payload.code, sessionId: payload.sessionId };
			scope = { dir: payload.dir, folder: payload.folder === undefined ? undefined : parseLocation(payload.folder) };
		} catch {
			throw new ApiError(401, 'AUTH_INVALID', 'Invalid or expired bundle token');
		}
	} else {
		chest = await bundleChest(request, env);
		scope = await bundleScope(request);
	}
	const { dir, folder } = scope;
	const manifest = await getChest(env.R2_STORAGE, chest.code, getCurrentTimestamp());
	if (!manifest || manifest.sessionId !== chest.sessionId)
		throw new ApiError(404, 'CHEST_NOT_FOUND', 'Retrieval code not found or expired');
	const inScope = (name: string): string | null => {
		if (dir === '') return name;
		if (name === dir) return name.split('/').pop() as string;
		if (name.startsWith(`${dir}/`)) return name.slice(dir.length + 1);
		return null;
	};
	let zipName = dir === '' ? `filego-${chest.code}.zip` : `${dir.split('/').pop()}.zip`;
	const parts: BundleFile[] = [];
	let total = 0;
	let visited = 0;
	const checkBudget = (size: number) => {
		total += size;
		if (total > LIMITS.maxBundleBytes || parts.length >= LIMITS.maxRecursiveEntries)
			throw new ApiError(413, 'FILE_TOO_LARGE', 'This share is too large to bundle; download smaller folders or individual files');
	};
	const addReference = async (reader: Driver, path: string, name: string, size?: number) => {
		// Open each body lazily when ZIP consumption reaches it; no pile of remote response streams.
		const bytes = size ?? (await reader.head(path))?.size;
		if (bytes === undefined) throw new ApiError(503, 'STORAGE_UNAVAILABLE', 'File size is unavailable');
		checkBudget(bytes);
		parts.push({
			name,
			size: bytes,
			body: null,
			open: async () => {
				const read = await reader.read(path, { kind: 'full' });
				if (!read?.body || read.size !== bytes) {
					await read?.body?.cancel().catch(() => undefined);
					throw new Error('File changed during bundle');
				}
				return read.body;
			},
		});
	};
	const walk = async (reader: Driver, path: string, display: string) => {
		let cursor: string | undefined;
		do {
			const page = await reader.list(path, cursor);
			for (const entry of page.entries) {
				if (++visited > LIMITS.maxRecursiveEntries)
					throw new ApiError(413, 'FILE_TOO_LARGE', 'Too many bundle entries; download smaller folders');
				const child = childPath(path, entry);
				const name = display ? `${display}/${entry.name}` : entry.name;
				if (entry.kind === 'directory') await walk(reader, child, name);
				else await addReference(reader, child, name, entry.size);
			}
			if (page.cursor && page.cursor === cursor) throw new ApiError(503, 'STORAGE_UNAVAILABLE', 'Invalid listing cursor');
			cursor = page.cursor ?? undefined;
		} while (cursor);
	};
	if (folder) {
		const live = await liveTarget(env, manifest, folder.rootId, folder);
		if (!live || live.entry.kind !== 'directory') throw new ApiError(404, 'FILE_NOT_FOUND', 'Folder not found');
		zipName = `${live.filename.split('/').pop()}.zip`;
		await walk(live.driver, live.path, '');
	} else
		for (const file of manifest.files) {
			const scoped = inScope(file.filename);
			if (scoped === null) continue;
			if (isReferenceFile(manifest, file.fileId)) {
				const live = await liveTarget(env, manifest, file.fileId).catch(() => null);
				if (!live) continue;
				if (live.entry.kind === 'directory') await walk(live.driver, live.path, scoped);
				else await addReference(live.driver, live.path, scoped, live.entry.size);
			} else {
				const stored = await dataBucket(env).head(fileKey(manifest.sessionId, file.fileId));
				if (!stored) throw new ApiError(500, 'INTERNAL_ERROR', 'A shared file is missing');
				checkBudget(stored.size);
				parts.push({
					name: scoped,
					size: stored.size,
					body: null,
					open: async () => {
						const object = await dataBucket(env).get(fileKey(manifest.sessionId, file.fileId));
						if (!object?.body) throw new Error('Shared file missing');
						return object.body;
					},
				});
			}
		}

	if (parts.length === 0) {
		throw new ApiError(404, 'FILE_NOT_FOUND', 'No downloadable files');
	}
	const { body } = zipStream(parts);
	return new Response(body, {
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

function isReferenceFile(manifest: ChestManifest, fileId: string): boolean {
	return referenceEntries(manifest).some((entry) => entry.fileId === fileId);
}

// Store file or directory roots, not a snapshot of directory contents.
export async function handleCreateReferenceShare(request: Request, env: Env): Promise<Response> {
	await requireOwner(request, env.R2_STORAGE, env.JWT_SECRET, { mutating: true });
	const body = await readJson<{ storageId?: unknown; paths?: unknown; validityDays?: unknown; title?: unknown }>(request);
	if (!Array.isArray(body.paths) || body.paths.length === 0 || body.paths.length > LIMITS.maxBatchOperations)
		throw new ApiError(400, 'INVALID_REQUEST', 'Invalid paths list');
	const validityDays = body.validityDays === undefined ? -1 : body.validityDays;
	if (!isValidValidityDays(validityDays)) throw new ApiError(400, 'INVALID_REQUEST', 'Invalid validity period');
	const paths = body.paths.map((path) => validatePath(path));
	if (new Set(paths).size !== paths.length) throw new ApiError(400, 'INVALID_REQUEST', 'Duplicate paths');
	const storageId = body.storageId;
	if (typeof storageId !== 'string') throw new ApiError(400, 'INVALID_REQUEST', 'Invalid storage');
	const { entries, files } = await collectReferences(
		env,
		storageId,
		paths.map((path) => ({ path, name: path })),
	);

	const bucket = env.R2_STORAGE;
	const sessionId = generateUUID();
	const createdAt = getCurrentTimestamp();
	const expiresAt = calculateExpiry(validityDays);
	const title = normalizeTitle(body.title);
	await openSession(bucket, sessionId, createdAt);
	try {
		const code = await finalizeChest(
			bucket,
			sessionId,
			{
				createdAt,
				files,
				expiresAt,
				validityDays,
				...(title !== undefined ? { title } : {}),
				source: { kind: 'reference', storageId, entries },
			},
			dataBucket(env),
		);
		if (code === null) {
			throw new ApiError(500, 'CODE_GENERATION_FAILED', 'Failed to generate unique retrieval code');
		}
		return json(
			{
				retrievalCode: code,
				expiryDate: expiresAt ? new Date(expiresAt * 1000).toISOString() : null,
				storageId,
				files: entries.map((entry) => ({ fileId: entry.fileId, path: entry.path })),
			},
			200,
			{ 'Cache-Control': 'no-store' },
		);
	} catch (error) {
		// The share did not publish: abandon the backing session so its records are cleaned up.
		// The managed files were never touched - a reference share owns no bytes.
		await abandonSession(bucket, sessionId).catch(() => undefined);
		throw error;
	}
}
