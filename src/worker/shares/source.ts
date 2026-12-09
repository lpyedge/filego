import { ApiError } from '../errors';
import { driverOf, type Driver } from '../drivers/resolve';
import type { FileEntry } from '../files/model';
import { joinPath, validatePath } from '../files/paths';
import { LIMITS } from '../limits';
import { resolveStorage } from '../storages';
import type { ChestFile, ChestManifest, Env, LiveReferenceEntry, ReferenceLocation } from '../types';
import { generateUUID, isValidUUID } from '../utils';

/** Normalize without expanding old file lists into a broader directory permission. */
export function referenceEntries(manifest: ChestManifest): LiveReferenceEntry[] {
	const source = manifest.source;
	if (!source || source.kind === 'share-owned') return [];
	return source.entries;
}

export function fileInfo(fileId: string, filename: string, entry: FileEntry): ChestFile {
	const name = filename.split('/').pop() ?? filename;
	const mimeType = entry.mimeType ?? 'application/octet-stream';
	return {
		fileId,
		filename,
		kind: entry.kind,
		size: entry.size ?? 0,
		modifiedAt: entry.modifiedAt ?? null,
		mimeType,
		isText: entry.kind === 'file' && mimeType.startsWith('text/'),
		fileExtension: entry.kind === 'file' && name.includes('.') ? name.split('.').pop()!.toLowerCase() : null,
	};
}

export async function collectReferences(env: Env, storageId: string, items: Array<{ path: unknown; name?: unknown }>) {
	const resolved = await resolveStorage(env, storageId);
	const driver = driverOf(resolved);
	const entries: LiveReferenceEntry[] = [];
	const files: ChestFile[] = [];
	const seen = new Set<string>();
	for (const item of items) {
		const path = validatePath(item.path);
		if (seen.has(path)) throw new ApiError(400, 'INVALID_REQUEST', 'Duplicate paths');
		seen.add(path);
		if (entries.length >= LIMITS.maxFilesPerSession) throw new ApiError(413, 'TOO_MANY_FILES', 'Too many referenced items');
		const entry = await driver.stat(path);
		if (!entry) throw new ApiError(404, 'FILE_NOT_FOUND', 'Referenced item not found');
		const name = item.name === undefined ? entry.name : validatePath(item.name);
		const fileId = generateUUID();
		entries.push({ fileId, path, kind: entry.kind, size: entry.size ?? 0, storageId: resolved.info.id });
		files.push(fileInfo(fileId, name, entry));
	}
	return { entries, files, storageId: resolved.info.id };
}

/** A locator can only descend from the explicitly shared root, never from the provider root. */
export function referenceTarget(
	manifest: ChestManifest,
	fileId: string,
	location?: ReferenceLocation,
): { storageId: string; path: string; filename: string; kind: 'file' | 'directory' } | null {
	const rootId = location?.rootId ?? fileId;
	const root = referenceEntries(manifest).find((entry) => entry.fileId === rootId);
	const display = manifest.files.find((file) => file.fileId === rootId);
	if (!root || !display) return null;
	const storageId = root.storageId ?? (manifest.source?.kind === 'reference' ? manifest.source.storageId : undefined);
	if (!storageId) return null;
	const rootPath = validatePath(root.path);
	if (!location) return { storageId, path: rootPath, filename: display.filename, kind: root.kind ?? 'file' };
	if (root.kind !== 'directory') return null;
	const relative = validatePath(location.path, { allowRoot: true });
	return {
		storageId,
		path: relative ? validatePath(`${rootPath}/${relative}`) : rootPath,
		filename: relative ? `${display.filename}/${relative}` : display.filename,
		kind: relative ? 'file' : 'directory',
	};
}

export function parseLocation(value: unknown): ReferenceLocation {
	if (!value || typeof value !== 'object') throw new ApiError(400, 'INVALID_REQUEST', 'Invalid folder locator');
	const { rootId, path } = value as Record<string, unknown>;
	if (typeof rootId !== 'string' || !isValidUUID(rootId)) throw new ApiError(400, 'INVALID_REQUEST', 'Invalid folder locator');
	return { rootId, path: validatePath(path, { allowRoot: true }) };
}

/** Stable child UUID; signed download cookie also binds the locator and chest. */
export async function childId(location: ReferenceLocation): Promise<string> {
	const hash = new Uint8Array(
		await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify([location.rootId, location.path]))),
	);
	const hex = Array.from(hash.slice(0, 16), (byte) => byte.toString(16).padStart(2, '0')).join('');
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export async function liveTarget(env: Env, manifest: ChestManifest, fileId: string, location?: ReferenceLocation) {
	const target = referenceTarget(manifest, fileId, location);
	if (!target) return null;
	let driver: Driver;
	try {
		const resolved = await resolveStorage(env, target.storageId);
		driver = driverOf(resolved);
	} catch {
		return null;
	}
	if (location) {
		const root = referenceTarget(manifest, location.rootId);
		if (!root || (await driver.stat(root.path))?.kind !== 'directory') return null;
	}
	const entry = await driver.stat(target.path);
	if (!entry || (!location && entry.kind !== target.kind)) return null;
	return { ...target, entry, driver };
}

/** Trust only immediate descendants returned by the adapter; validate every path. */
export function childPath(parent: string, entry: FileEntry): string {
	const path = joinPath(parent, entry.name);
	if (entry.path !== path) throw new ApiError(503, 'STORAGE_UNAVAILABLE', 'Invalid directory listing');
	return path;
}
