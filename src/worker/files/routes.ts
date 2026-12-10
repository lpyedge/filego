import { requireOwner } from '../auth/sessions';
import { ApiError } from '../errors';
import { validatePath, validateSegment } from './paths';
import { readJson, json } from '../http';
import { LIMITS } from '../limits';
import { resolveStorage, requireStorageId, requireWritable } from '../storages';
import { Env } from '../types';
import { generateUUID } from '../utils';
import { driverOf } from '../drivers/resolve';
import { transferFile } from './transfer';

// POST /api/admin/files/mkdir {storageId, path}
export async function handleMkdir(request: Request, env: Env): Promise<Response> {
	await requireOwner(request, env.R2_STORAGE, env.JWT_SECRET, { mutating: true });
	const body = await readJson<{ storageId?: unknown; path?: unknown }>(request);
	const resolved = await resolveStorage(env, requireStorageId(body.storageId));
	requireWritable(resolved.info);
	const path = validatePath(body.path);
	await driverOf(resolved).mkdir(path);
	return json({ created: true, path }, 200, { 'Cache-Control': 'no-store' });
}

// POST /api/admin/files/delete {storageId, path, expectedVersion?, recursive?}
export async function handleDeleteFile(request: Request, env: Env): Promise<Response> {
	await requireOwner(request, env.R2_STORAGE, env.JWT_SECRET, { mutating: true });
	const body = await readJson<{
		storageId?: unknown;
		path?: unknown;
		expectedVersion?: unknown;
		recursive?: unknown;
		expectedKind?: unknown;
	}>(request);
	const resolved = await resolveStorage(env, requireStorageId(body.storageId));
	requireWritable(resolved.info);
	const path = validatePath(body.path);
	if (body.expectedVersion !== undefined && typeof body.expectedVersion !== 'string') {
		throw new ApiError(400, 'INVALID_REQUEST', 'Invalid expected version');
	}
	if (body.recursive !== undefined && typeof body.recursive !== 'boolean') {
		throw new ApiError(400, 'INVALID_REQUEST', 'Invalid recursive flag');
	}
	const driver = driverOf(resolved);
	if (body.expectedKind !== undefined) {
		if (body.expectedKind !== 'file' && body.expectedKind !== 'directory') throw new ApiError(400, 'INVALID_REQUEST', 'Invalid entry kind');
		const entry = await driver.stat(path);
		if (!entry) throw new ApiError(404, 'FILE_NOT_FOUND', 'Entry not found');
		if (entry.kind !== body.expectedKind) throw new ApiError(409, 'PATH_CONFLICT', 'Entry kind changed');
	}
	const result = await driver.delete(path, {
		expectedVersion: body.expectedVersion as string | undefined,
		recursive: body.recursive === true,
	});
	return json({ deleted: true, ...result }, 200, { 'Cache-Control': 'no-store' });
}

// POST /api/admin/files/copy|move {storageId, source, target, expectedVersion?, operationId}
export async function handleCopyMove(request: Request, env: Env, kind: 'copy' | 'move'): Promise<Response> {
	await requireOwner(request, env.R2_STORAGE, env.JWT_SECRET, { mutating: true });
	const body = await readJson<{
		storageId?: unknown;
		source?: unknown;
		target?: unknown;
		targetStorageId?: unknown;
		cursor?: unknown;
		abort?: unknown;
		expectedVersion?: unknown;
		operationId?: unknown;
		overwrite?: unknown;
	}>(request, LIMITS.maxMultipartCompleteJsonBytes);
	const storageId = requireStorageId(body.storageId);
	const source = validatePath(body.source);
	const target = validatePath(body.target);
	if (body.expectedVersion !== undefined && typeof body.expectedVersion !== 'string') {
		throw new ApiError(400, 'INVALID_REQUEST', 'Invalid expected version');
	}
	const targetStorageId = body.targetStorageId ?? storageId;
	if (
		typeof storageId !== 'string' ||
		typeof targetStorageId !== 'string' ||
		(body.cursor !== undefined && typeof body.cursor !== 'string') ||
		(body.abort !== undefined && typeof body.abort !== 'boolean') ||
		(body.operationId !== undefined && (typeof body.operationId !== 'string' || body.operationId.length > 128))
	)
		throw new ApiError(400, 'INVALID_REQUEST', 'Invalid transfer parameters');
	if (body.overwrite !== undefined && typeof body.overwrite !== 'boolean')
		throw new ApiError(400, 'INVALID_REQUEST', 'Invalid overwrite flag');
	const operationId = (body.operationId as string | undefined) ?? generateUUID();
	const result = await transferFile(env, {
		kind,
		storageId,
		targetStorageId,
		source,
		target,
		operationId,
		expectedVersion: body.expectedVersion as string | undefined,
		cursor: body.cursor as string | undefined,
		abort: body.abort === true,
		overwrite: body.overwrite === true,
	});
	return json(result, result.state === 'continue' ? 202 : 200, { 'Cache-Control': 'no-store' });
}

// POST /api/admin/files/rename {storageId, source, name, expectedVersion?} - Renames one file or
// directory within its own folder. Files rename on every provider through the single-file move
// channel; directories rename where the provider moves them natively (same-filesystem rename),
// otherwise 422 with CAPABILITY_NOT_SUPPORTED. Never overwrites: an existing name is 409.
export async function handleRename(request: Request, env: Env): Promise<Response> {
	await requireOwner(request, env.R2_STORAGE, env.JWT_SECRET, { mutating: true });
	const body = await readJson<{
		storageId?: unknown;
		source?: unknown;
		name?: unknown;
		expectedVersion?: unknown;
	}>(request);
	const resolved = await resolveStorage(env, requireStorageId(body.storageId));
	requireWritable(resolved.info);
	const source = validatePath(body.source);
	if (typeof body.name !== 'string') throw new ApiError(400, 'INVALID_PATH', 'Invalid file name');
	validateSegment(body.name);
	if (body.expectedVersion !== undefined && typeof body.expectedVersion !== 'string') {
		throw new ApiError(400, 'INVALID_REQUEST', 'Invalid expected version');
	}
	const cut = source.lastIndexOf('/');
	const directory = cut < 0 ? '' : source.slice(0, cut);
	const current = cut < 0 ? source : source.slice(cut + 1);
	if (current === body.name) return json({ renamed: true, path: source }, 200, { 'Cache-Control': 'no-store' });
	const target = directory === '' ? body.name : `${directory}/${body.name}`;
	validatePath(target);
	const input = {
		kind: 'move' as const,
		storageId: resolved.info.id,
		targetStorageId: resolved.info.id,
		source,
		target,
		operationId: generateUUID(),
		expectedVersion: body.expectedVersion as string | undefined,
		overwrite: false,
	};
	// A move copies first and deletes the source second: the engine's single-file
	// channel reports the deletion as a continuation, so finish it here before answering.
	// Either both sides agree (renamed) or the copy outcome is explicit and the source is kept.
	let result = await transferFile(env, input);
	if (result.stage === 'delete' && result.state === 'continue' && result.cursor) {
		result = await transferFile(env, { ...input, cursor: result.cursor });
	}
	return json({ renamed: true, path: target, ...result }, 200, { 'Cache-Control': 'no-store' });
}

// POST /api/admin/files/batch {storageId, operations:[{action, ...}]} - Bounded, per-item results, never atomic
export async function handleFilesBatch(request: Request, env: Env): Promise<Response> {
	await requireOwner(request, env.R2_STORAGE, env.JWT_SECRET, { mutating: true });
	const body = await readJson<{ storageId?: unknown; operations?: unknown }>(request);
	const resolved = await resolveStorage(env, requireStorageId(body.storageId));
	const driver = driverOf(resolved);
	if (!Array.isArray(body.operations) || body.operations.length === 0 || body.operations.length > LIMITS.maxBatchOperations) {
		throw new ApiError(400, 'INVALID_REQUEST', 'Invalid operations list');
	}
	const results: Record<string, unknown>[] = [];
	for (const item of body.operations) {
		const entry = (typeof item === 'object' && item !== null ? item : {}) as Record<string, unknown>;
		try {
			if (entry.action === 'delete') {
				requireWritable(resolved.info);
				const path = validatePath(entry.path);
				const result = await driver.delete(path, { recursive: entry.recursive === true });
				results.push({ action: 'delete', ok: true, ...result });
			} else if (entry.action === 'mkdir') {
				requireWritable(resolved.info);
				const path = validatePath(entry.path);
				await driver.mkdir(path);
				results.push({ action: 'mkdir', ok: true, path });
			} else if (entry.action === 'copy' || entry.action === 'move') {
				// A cursor belongs to the single transfer endpoint; never start an untracked batch multipart.
				const source = validatePath(entry.source);
				const target = validatePath(entry.target);
				const stat = await driver.stat(source);
				if (!stat || stat.kind !== 'file') throw new ApiError(404, 'FILE_NOT_FOUND', 'Source file not found');
				if ((stat.size ?? 0) > 20 * 1024 * 1024)
					throw new ApiError(400, 'INVALID_REQUEST', 'Use the single transfer endpoint for large files');
				const targetStorageId = entry.targetStorageId ?? resolved.info.id;
				if (typeof targetStorageId !== 'string') throw new ApiError(400, 'INVALID_REQUEST', 'Invalid destination storage');
				const input = {
					kind: entry.action as 'copy' | 'move',
					storageId: resolved.info.id,
					targetStorageId,
					source,
					target,
					operationId: generateUUID(),
				};
				let result = await transferFile(env, input);
				if (result.stage === 'delete') result = await transferFile(env, { ...input, cursor: result.cursor });
				results.push({ action: entry.action, ok: result.state === 'done', ...result });
			} else {
				results.push({ action: String(entry.action ?? ''), ok: false, code: 'INVALID_REQUEST' });
			}
		} catch (error) {
			if (error instanceof ApiError) {
				results.push({ action: String(entry.action ?? ''), ok: false, code: error.code, status: error.status });
			} else {
				throw error;
			}
		}
	}
	return json({ results }, 200, { 'Cache-Control': 'no-store' });
}
