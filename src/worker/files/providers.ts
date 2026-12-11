import { requireOwner } from '../auth/sessions';
import { ApiError } from '../errors';
import { json, readJson } from '../http';
import { listStorages } from '../storages';
import { normaliseRoot, validateProviderEntry } from '../storage/provider-entry';
import { extraBucket, extraBucketBindings } from '../storage/r2-bindings';
import { loadRegistry, saveRegistry, validateProviderCredentials, type RegistryState, type StorageConfigEntry } from '../storage/registry';
import type { Env } from '../types';
import { confirmProviderChange } from '../shares/provider-change';

function invalid(message: string): never {
	throw new ApiError(400, 'INVALID_REQUEST', message);
}
function conflict(message: string): never {
	throw new ApiError(409, 'CONFLICT', message);
}
function objectBody(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== 'object' || Array.isArray(value)) invalid('The provider definition is not valid');
	return value as Record<string, unknown>;
}
function expectedRevision(state: RegistryState, body: Record<string, unknown>): void {
	if (body.expectedRevision !== undefined && body.expectedRevision !== state.revision)
		conflict('The provider list changed; reload before saving');
}
function credentials(
	type: StorageConfigEntry['type'],
	old: Record<string, string>,
	patch: unknown,
	create = false,
): Record<string, string> {
	let next = { ...old };
	if (patch !== undefined) {
		const value = objectBody(patch);
		if (value.action === 'keep') {
			if (create) invalid('New credentials cannot be kept');
		} else if (value.action === 'replace') {
			const error = validateProviderCredentials(value.value);
			if (error) invalid(error);
			next = { ...(value.value as Record<string, string>) };
		} else {
			const error = validateProviderCredentials(value);
			if (error) invalid(error);
			// Nonempty credential fields merge; {} explicitly clears.
			next = Object.keys(value).length ? { ...next, ...(value as Record<string, string>) } : {};
		}
	}
	if (type === 's3' && (!next.ACCESS_KEY_ID || !next.SECRET_ACCESS_KEY)) invalid('An S3 mount needs credentials');
	if (type === 'webdav' && !next.TOKEN && Boolean(next.USERNAME) !== Boolean(next.PASSWORD))
		invalid('WebDAV credentials need both username and password');
	if ((type === 'r2' || type === 'local') && Object.keys(next).length) invalid('Local storage does not accept remote credentials');
	return next;
}
function getEntry(state: RegistryState, id: string): StorageConfigEntry {
	const entry = state.entries.find((entry) => entry.id === id);
	if (!entry) throw new ApiError(404, 'STORAGE_NOT_FOUND', 'Storage not found');
	return entry;
}
async function validateCandidate(env: Env, next: RegistryState, id: string): Promise<void> {
	// Validate the candidate snapshot before publication; no remote write probe.
	// A Local root that is system data or outside the allowed roots is refused with the reason, not just "unavailable"
	const entry = next.entries.find((item) => item.id === id);
	if (entry?.type === 'local' && typeof entry.root === 'string') {
		const reason = env.RUNTIME_SERVICES?.local?.rejection?.(entry.root);
		if (reason) invalid(reason);
	}
	const info = (await listStorages(env, next)).find((item) => item.id === id);
	if (!info?.available) invalid('The storage is not available');
}

export async function handleCreateProvider(request: Request, env: Env): Promise<Response> {
	await requireOwner(request, env.R2_STORAGE, env.JWT_SECRET, { mutating: true });
	const body = objectBody(await readJson<unknown>(request, 16384));
	const state = await loadRegistry(env);
	expectedRevision(state, body);
	const validated = validateProviderEntry(body, { definitionOnly: true });
	if (!validated.entry) invalid(validated.error ?? 'The provider definition is not valid');
	if (state.entries.some((entry) => entry.id === validated.entry?.id)) invalid('A provider with this id already exists');
	const entry = { ...validated.entry };
	const next = {
		...state,
		entries: [...state.entries, entry],
		secrets: { ...state.secrets, [entry.id]: credentials(entry.type, {}, body.credentials, true) },
	};
	await validateCandidate(env, next, entry.id);
	await confirmProviderChange(env, entry.id, body.shareDecision, body.shareIds);
	await saveRegistry(env, next);
	return json({ storage: (await listStorages(env, next)).find((storage) => storage.id === entry.id), revision: state.revision + 1 }, 201, {
		'Cache-Control': 'no-store',
	});
}

export async function handleGetProvider(request: Request, env: Env, storageId: string): Promise<Response> {
	await requireOwner(request, env.R2_STORAGE, env.JWT_SECRET, { mutating: false });
	const state = await loadRegistry(env);
	const entry = getEntry(state, storageId);
	const { remoteName: _remote, ...definition } = entry;
	const storage = (await listStorages(env, state)).find((item) => item.id === storageId);
	return json(
		{ storage, revision: state.revision, definition: { ...definition, credentialsSet: Object.keys(state.secrets[storageId] ?? {}) } },
		200,
		{ 'Cache-Control': 'no-store' },
	);
}

export async function handleUpdateProvider(request: Request, env: Env, storageId: string): Promise<Response> {
	await requireOwner(request, env.R2_STORAGE, env.JWT_SECRET, { mutating: true });
	const patch = objectBody(await readJson<unknown>(request, 16384));
	const state = await loadRegistry(env);
	expectedRevision(state, patch);
	const existing = getEntry(state, storageId);
	if (patch.id !== undefined && patch.id !== storageId) invalid('The provider id cannot be changed');
	if (patch.type !== undefined && patch.type !== existing.type) invalid('The storage type cannot be changed');
	if (existing.type === 'rclone-rc') {
		const allowed = new Set(['name', 'root', 'readOnly', 'expectedRevision', 'shareDecision', 'shareIds']);
		if (Object.keys(patch).some((key) => !allowed.has(key))) invalid('Only name, root and access may be edited');
		const updates: Partial<import('../storage/registry').StorageConfigEntry> = {};
		if (patch.name !== undefined) {
			if (typeof patch.name !== 'string' || !patch.name.trim() || patch.name.length > 100) invalid('Only the display name may be edited');
			updates.name = (patch.name as string).trim();
		} else {
			updates.name = existing.name ?? storageId;
		}
		if (patch.readOnly !== undefined) {
			if (typeof patch.readOnly !== 'boolean') invalid('Invalid read-only flag');
			updates.readOnly = patch.readOnly as boolean;
		}
		if (patch.root !== undefined) {
			if (typeof patch.root !== 'string' || patch.root.length > 500) invalid('The root is not valid');
			const trimmed = (patch.root as string).trim().replace(/^\/+/, '').replace(/\/+$/, '');
			if (trimmed !== '') {
				if (trimmed.includes('\\') || trimmed.includes(':')) invalid('The root is not valid');
				// Same logical-path rules as every provider root (no dot segments, no control chars).
				const segments = trimmed.split('/');
				if (segments.some((seg) => seg === '' || seg === '.' || seg === '..')) invalid('The root is not valid');
			}
			const normalized = trimmed === '' ? '' : trimmed;
			updates.root = normalized;
		}
		const next = {
			...state,
			entries: state.entries.map((item) =>
				item.id === storageId
					? {
							...item,
							name: updates.name ?? item.name,
							...(updates.root !== undefined ? { root: updates.root } : {}),
							...(updates.readOnly !== undefined ? { readOnly: updates.readOnly } : {}),
						}
					: item,
			),
		};
		await validateCandidate(env, next, storageId);
		if (updates.root !== undefined && updates.root !== (existing.root ?? ''))
			await confirmProviderChange(env, storageId, patch.shareDecision, patch.shareIds);
		await saveRegistry(env, next);
		return json({ storage: (await listStorages(env, next)).find((item) => item.id === storageId), revision: state.revision + 1 }, 200, {
			'Cache-Control': 'no-store',
		});
	}
	const merged: Record<string, unknown> = {
		...existing,
		...patch,
		id: storageId,
	};
	// Null clears optional connection fields; no silent clearing from omitted fields.
	for (const key of ['endpoint', 'region', 'pathStyle'] as const) if (merged[key] === null) delete merged[key];
	const validated = validateProviderEntry(merged, { definitionOnly: true });
	if (!validated.entry) invalid(validated.error ?? 'The provider definition is not valid');
	const entry = { ...validated.entry };
	const after = credentials(entry.type, state.secrets[storageId] ?? {}, patch.credentials);
	const next = {
		...state,
		entries: state.entries.map((item) => (item.id === storageId ? entry : item)),
		secrets: { ...state.secrets, [storageId]: after },
	};
	await validateCandidate(env, next, storageId);
	if (
		['root', 'binding', 'bucket', 'endpoint'].some(
			(key) => existing[key as keyof StorageConfigEntry] !== entry[key as keyof StorageConfigEntry],
		)
	)
		await confirmProviderChange(env, storageId, patch.shareDecision, patch.shareIds);
	await saveRegistry(env, next);
	return json({ storage: (await listStorages(env, next)).find((storage) => storage.id === storageId), revision: state.revision + 1 }, 200, {
		'Cache-Control': 'no-store',
	});
}

export async function handleDeleteProvider(request: Request, env: Env, storageId: string): Promise<Response> {
	await requireOwner(request, env.R2_STORAGE, env.JWT_SECRET, { mutating: true });
	const state = await loadRegistry(env);
	getEntry(state, storageId);
	const secrets = { ...state.secrets };
	delete secrets[storageId];
	await saveRegistry(env, { ...state, entries: state.entries.filter((item) => item.id !== storageId), secrets });
	return json({ deleted: storageId, revision: state.revision + 1 }, 200, { 'Cache-Control': 'no-store' });
}

// GET /api/admin/storages/local-tree?path= - Owner only. Lists subdirectories of one
// absolute server path (or filesystem roots when omitted) so the provider form can
// offer a clickable directory tree instead of a hand-typed path. Only the Node
// runtime provides the browser; elsewhere this answers 501 and the form keeps its
// manual input. The control-plane state directory is never listable.
export async function handleBrowseServerDir(request: Request, env: Env): Promise<Response> {
	await requireOwner(request, env.R2_STORAGE, env.JWT_SECRET, { mutating: false });
	if (!env.SERVER_DIR_BROWSER) {
		throw new ApiError(501, 'CAPABILITY_NOT_SUPPORTED', 'Directory browsing is not available on this runtime');
	}
	const { searchParams } = new URL(request.url);
	const raw = searchParams.get('path');
	const listing = await env.SERVER_DIR_BROWSER(raw === null || raw === '' ? undefined : raw);
	return json(listing, 200, { 'Cache-Control': 'no-store' });
}

// GET /api/admin/storages/r2-tree?binding=&path= - Owner only. The folders (key prefixes) one level below `path` in an
// extra R2 bucket, for the provider form's folder picker; the same shape as local-tree. Only an extra bucket can be
// browsed (never R2_STORAGE or R2_FILES, see r2-bindings.ts).
export async function handleBrowseR2Tree(request: Request, env: Env): Promise<Response> {
	await requireOwner(request, env.R2_STORAGE, env.JWT_SECRET, { mutating: false });
	const { searchParams } = new URL(request.url);
	const bucket = extraBucket(env, searchParams.get('binding') ?? '');
	if (!bucket) invalid('That bucket is not bound to this Worker');
	const path = normaliseRoot(searchParams.get('path') ?? '');
	if (path === null) invalid('The folder is not valid');
	const page = await bucket.list({ prefix: path, delimiter: '/', limit: 500 });
	const entries = page.delimitedPrefixes.map((prefix) => ({ name: prefix.slice(path.length).replace(/\/$/, ''), path: prefix }));
	const parent = path === '' ? null : path.replace(/[^/]+\/$/, '');
	return json({ path, parent, entries, truncated: page.truncated }, 200, { 'Cache-Control': 'no-store' });
}

// GET /api/admin/storages/r2-buckets - Owner only. The binding names of the extra R2 buckets bound to this Worker
// (found by type, never R2_STORAGE or R2_FILES), for the provider form's bucket picker. Empty on Node.
export async function handleListR2Buckets(request: Request, env: Env): Promise<Response> {
	await requireOwner(request, env.R2_STORAGE, env.JWT_SECRET, { mutating: false });
	return json({ bindings: extraBucketBindings(env) }, 200, { 'Cache-Control': 'no-store' });
}

// POST /api/admin/storages/local-tree {parent, name} - Owner only. Creates one
// subdirectory so the picker can bind an empty folder without touching a terminal.
export async function handleMkdirServerDir(request: Request, env: Env): Promise<Response> {
	await requireOwner(request, env.R2_STORAGE, env.JWT_SECRET, { mutating: true });
	if (!env.SERVER_DIR_MKDIR) {
		throw new ApiError(501, 'CAPABILITY_NOT_SUPPORTED', 'Directory creation is not available on this runtime');
	}
	const body = await readJson<{ parent?: unknown; name?: unknown }>(request, 4096);
	if (typeof body.parent !== 'string' || typeof body.name !== 'string') {
		throw new ApiError(400, 'INVALID_REQUEST', 'A parent directory and a name are required');
	}
	return json(await env.SERVER_DIR_MKDIR(body.parent, body.name), 200, { 'Cache-Control': 'no-store' });
}
