import { ApiError } from './errors';
import type { DataStore, FileDriver, RuntimeServices, StorageCapabilities, WebDavDriverConfig } from './files/model';
import { LIMITS } from './limits';
import { createS3Bucket } from './s3';
import { WebDavDriverImpl } from './webdav';
import type { Env } from './types';
import { dataBucket } from './storage/buckets';
import { extraBucket } from './storage/r2-bindings';
import { normaliseRoot, STORAGE_ID, validBoundRoot } from './storage/provider-entry';
import { loadRegistry, type RegistryState, type StorageConfigEntry, type StorageType } from './storage/registry';

export interface StorageInfo {
	id: string;
	name: string;
	type: StorageType;
	root: string;
	readOnly: boolean;
	available: boolean;
	capabilities: StorageCapabilities;
	/** All entries are Owner-managed; no entry is special. */
	source: 'managed';
	/** Whether the secrets this provider needs are stored (inline values or deployment variables). Never the values. */
	hasCredentials: boolean;
	/** OAuth linking preset of an rclone provider (name only; custom URLs never leave the server). */
	/** Safe display label for an rclone gateway (for example "gdrive:backup"). Never a credential. */
	remote?: string;
}

export interface ResolvedStorage {
	info: StorageInfo;
	// Object-bucket data store (r2 / s3 / local). Null for driver-style providers (WebDAV).
	store: DataStore | null;
	driver?: FileDriver;
}

export const R2_CAPABILITIES: StorageCapabilities = {
	writable: true,
	rangeRead: true,
	multipartUpload: true,
	resumableUpload: true,
	// R2 has no rename: stream copy, then delete the source on move
	nativeMove: false,
	nativeCopy: false,
	safeCreate: true,
	conditionalWrite: true,
	versionBoundRead: true,
	// The R2 binding has no conditional delete; versioned deletes check metadata before deleting
	conditionalDelete: false,
	recursiveOperations: true,
	maxSingleUploadBytes: LIMITS.maxSmallFileBytes,
	maxFileBytes: LIMITS.maxMultipartFileBytes,
};

const S3_CAPABILITIES: StorageCapabilities = {
	writable: true,
	rangeRead: true,
	multipartUpload: true,
	resumableUpload: true,
	nativeMove: false,
	nativeCopy: true,
	// Conditional headers are sent, but compatibility is not a capability proof.
	safeCreate: false,
	conditionalWrite: false,
	// An S3 ETag is not a guaranteed immutable version across compatible services
	versionBoundRead: false,
	// No blanket conditional-delete guarantee for arbitrary compatible servers.
	conditionalDelete: false,
	recursiveOperations: true,
	maxSingleUploadBytes: LIMITS.maxSmallFileBytes,
	maxFileBytes: LIMITS.maxMultipartFileBytes,
};

const UNAVAILABLE_CAPABILITIES: StorageCapabilities = {
	writable: false,
	rangeRead: false,
	multipartUpload: false,
	resumableUpload: false,
	nativeMove: false,
	nativeCopy: false,
	safeCreate: false,
	conditionalWrite: false,
	versionBoundRead: false,
	conditionalDelete: false,
	recursiveOperations: false,
	maxSingleUploadBytes: 0,
	maxFileBytes: 0,
};

export interface ParsedStorage {
	info: StorageInfo;
	entry?: StorageConfigEntry;
	root: string;
	failure?: string;
}

function parseEntries(managed: StorageConfigEntry[] = [], runtime?: RuntimeServices): ParsedStorage[] {
	const parsed: ParsedStorage[] = [];
	// Every entry is an ordinary managed entry; nothing is hardcoded here.
	const seen = new Set<string>();
	for (const candidate of managed) {
		const entry = (typeof candidate === 'object' && candidate !== null ? candidate : {}) as StorageConfigEntry;
		const id = typeof entry.id === 'string' ? entry.id : '';
		const type = entry.type;
		const typeOk = type === 'r2' || type === 's3' || type === 'webdav' || type === 'local' || type === 'rclone-rc';
		if (!STORAGE_ID.test(id) || !typeOk) {
			console.error('A managed storage entry was skipped: invalid id/type');
			continue;
		}
		if (seen.has(id)) {
			// A duplicate id is listed as unavailable instead of vanishing, so its owner
			// can still see and delete it.
			parsed.push({
				info: {
					id,
					name: typeof entry.name === 'string' && entry.name !== '' ? entry.name : id,
					type,
					root: '',
					readOnly: true,
					available: false,
					capabilities: UNAVAILABLE_CAPABILITIES,
					source: 'managed',
					hasCredentials: false,
				},
				entry,
				root: '',
				failure: 'id conflict',
			});
			continue;
		}
		seen.add(id);
		const badField =
			(['endpoint', 'bucket', 'region', 'remote', 'binding'] as const).some(
				(key) => entry[key] !== undefined && typeof entry[key] !== 'string',
			) ||
			(entry.pathStyle !== undefined && typeof entry.pathStyle !== 'boolean') ||
			(entry.readOnly !== undefined && typeof entry.readOnly !== 'boolean') ||
			(entry.capabilities !== undefined && (typeof entry.capabilities !== 'object' || entry.capabilities === null));
		if (badField) {
			parsed.push({
				info: {
					id,
					name: typeof entry.name === 'string' && entry.name !== '' ? entry.name : id,
					type,
					root: '',
					readOnly: true,
					available: false,
					capabilities: UNAVAILABLE_CAPABILITIES,
					source: 'managed',
					hasCredentials: false,
				},
				entry,
				root: '',
				failure: 'invalid field types',
			});
			continue;
		}
		const readOnly = entry.readOnly !== false;
		// A local root is a physical filesystem path, not a key prefix: it is never normalised or shown
		const root = type === 'local' ? '' : normaliseRoot(entry.root);
		const base: StorageInfo = {
			id,
			name: typeof entry.name === 'string' && entry.name !== '' ? entry.name : id,
			type,
			root: root ?? '',
			readOnly,
			available: false,
			capabilities: UNAVAILABLE_CAPABILITIES,
			source: 'managed',
			hasCredentials: false,
		};
		if (root === null) {
			parsed.push({ info: base, entry, root: '', failure: 'invalid root' });
			continue;
		}
		if (type === 'r2') {
			// An R2 root is the bound directory for that id: any non-empty prefix
			// except control-plane ranges, otherwise the file manager would list
			// sessions, auth or share records as files.
			if (entry.binding === undefined && !validBoundRoot(root)) {
				parsed.push({ info: base, entry, root: '', failure: 'reserved r2 root' });
				continue;
			}
			const capabilities = { ...(runtime?.builtinCapabilities ?? R2_CAPABILITIES), writable: !readOnly };
			parsed.push({ info: { ...base, capabilities }, entry, root });
		} else if (type === 's3') {
			const capabilities = { ...S3_CAPABILITIES, writable: !readOnly };
			parsed.push({ info: { ...base, capabilities }, entry, root });
		} else if (type === 'local') {
			const capabilities = {
				...R2_CAPABILITIES,
				// A local version is size+mtime based, not an immutable content version
				nativeCopy: true,
				nativeMove: true,
				nativeDirectoryMove: true,
				versionBoundRead: false,
				// Local deletes are version-checked under the store's own serialisation
				conditionalDelete: true,
				writable: !readOnly,
			};
			parsed.push({ info: { ...base, capabilities }, entry, root });
		} else if (type === 'rclone-rc') {
			base.remote = entry.backendType;
			parsed.push({
				info: {
					...base,
					capabilities: {
						...UNAVAILABLE_CAPABILITIES,
						writable: !readOnly,
						rangeRead: true,
						nativeCopy: true,
						nativeMove: true,
						maxSingleUploadBytes: LIMITS.maxSmallFileBytes,
						maxFileBytes: LIMITS.maxMultipartFileBytes,
					},
				},
				entry,
				root,
			});
		} else {
			// WebDAV capabilities are only what the deployment verified and declared
			const declared = entry.capabilities ?? {};
			const capabilities: StorageCapabilities = {
				...UNAVAILABLE_CAPABILITIES,
				writable: !readOnly,
				rangeRead: declared.rangeRead === true,
				nativeCopy: declared.nativeCopy === true,
				nativeMove: declared.nativeMove === true,
				nativeDirectoryMove: declared.nativeMove === true,
				recursiveOperations: false,
				maxSingleUploadBytes: LIMITS.maxSmallFileBytes,
				maxFileBytes: LIMITS.maxMultipartFileBytes,
			};
			parsed.push({ info: { ...base, capabilities }, entry, root });
		}
	}
	// Persisted order; no id is special. Same-directory bindings are allowed:
	// the Owner tracks what points where, so no overlap refusal here.
	for (const candidate of parsed) {
		if (candidate.info.type === 'local' && runtime?.local && candidate.entry?.root) {
			const local = runtime.local;
			const canonical = local.canonicalRoot(candidate.entry.root);
			if (!canonical) {
				candidate.failure = 'unsafe local root';
				continue;
			}
		}
	}
	return parsed;
}

/** All configured storages, healthy or not; one fresh registry snapshot per read. */
export async function listStorages(env: Env, snapshot?: RegistryState): Promise<StorageInfo[]> {
	const state = snapshot ?? (await loadRegistry(env));
	return Promise.all(
		parseEntries(state.entries, env.RUNTIME_SERVICES).map(async (candidate) => {
			const merged = { ...state.secrets[candidate.info.id] };
			let available = false;
			try {
				available = diagnose(env, candidate, merged).ok;
			} catch {
				/* isolate invalid provider */
			}
			return {
				...candidate.info,
				available,
				hasCredentials: Object.keys(merged).length > 0 || hasNeededSecrets(candidate.info.type, merged),
			};
		}),
	);
}

function diagnose(
	env: Env,
	candidate: ParsedStorage,
	secrets: Record<string, string>,
): { ok: boolean; store?: DataStore; webdav?: WebDavDriverConfig; driver?: FileDriver } {
	const { entry, info } = candidate;
	if (candidate.failure || !entry) return { ok: false };
	if (entry.endpoint) {
		try {
			const url = new URL(entry.endpoint);
			if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash || url.search) return { ok: false };
		} catch {
			return { ok: false };
		}
	}
	if (info.type === 'r2') {
		// An extra bucket is looked up by its binding on every call, so a removed binding is honestly unavailable
		if (entry.binding !== undefined) {
			const extra = extraBucket(env, entry.binding);
			return extra ? { ok: true, store: { bucket: extra, root: candidate.root } } : { ok: false };
		}
		// The stored prefix is the bound directory; no credentials, no endpoint.
		if (candidate.root === '') return { ok: false };
		const builtin = env.RUNTIME_SERVICES?.builtinBucket;
		// Node serves r2 entries from its dedicated local directory. The registry
		// entry is live: resolving by id always uses the current binding.
		if (builtin) return { ok: true, store: { bucket: builtin, root: '' } };
		return { ok: true, store: { bucket: dataBucket(env), root: candidate.root } };
	}
	if (info.type === 's3') {
		if (
			typeof entry.bucket !== 'string' ||
			!/^[a-z0-9][a-z0-9.-]{0,62}$/.test(entry.bucket) ||
			(entry.region !== undefined && !/^[a-z0-9-]{1,64}$/.test(entry.region))
		) {
			return { ok: false };
		}
		const accessKeyId = secrets.ACCESS_KEY_ID;
		const secretAccessKey = secrets.SECRET_ACCESS_KEY;
		if (!accessKeyId || !secretAccessKey) return { ok: false };
		const bucket = createS3Bucket({
			endpoint: entry.endpoint,
			region: entry.region ?? 'us-east-1',
			bucket: entry.bucket,
			pathStyle: entry.pathStyle ?? entry.endpoint !== undefined,
			accessKeyId,
			secretAccessKey,
			sessionToken: secrets.SESSION_TOKEN,
		});
		return { ok: true, store: { bucket, root: candidate.root } };
	}
	if (info.type === 'local') {
		const local = env.RUNTIME_SERVICES?.local;
		if (!local || typeof entry.root !== 'string' || !entry.root) return { ok: false };
		// On the Node runtime a managed or env local root must still stay clear of the
		// control-plane state directory; the server registers this guard at startup.
		// Resolution is live by id: the current binding is always used.
		const canonical = local.canonicalRoot(entry.root);
		if (!canonical) return { ok: false };
		return { ok: true, store: { bucket: local.open(canonical), root: '' } };
	}
	if (info.type === 'rclone-rc') {
		const backend = env.RCLONE_BACKEND;
		if (!backend?.driver || !entry.remoteName || !entry.backendType) return { ok: false };
		const driver = backend.driver(entry.remoteName, candidate.root);
		return driver ? { ok: true, driver } : { ok: false };
	}
	if (info.type === 'webdav') {
		if (typeof entry.endpoint !== 'string' || !entry.endpoint) return { ok: false };
		const config: WebDavDriverConfig = {
			endpoint: entry.endpoint,
			root: candidate.root,
			username: secrets.USERNAME,
			password: secrets.PASSWORD,
			token: secrets.TOKEN,
		};
		const hasAny = !!(config.token || config.username || config.password);
		if (hasAny && !config.token && !(config.username && config.password)) return { ok: false };
		return { ok: true, webdav: config };
	}
	return { ok: false };
}

/**
 * Whether the stored secrets cover what this provider kind needs. Inline values win over
 * deployment variables; the check mirrors diagnose() without touching the network.
 */
export function hasNeededSecrets(type: StorageType, secrets: Record<string, string>): boolean {
	if (type === 's3') return !!secrets.ACCESS_KEY_ID && !!secrets.SECRET_ACCESS_KEY;
	if (type === 'webdav') return !!secrets.TOKEN || (!!secrets.USERNAME && !!secrets.PASSWORD);
	return false;
}

/** Resolve definition, secrets and driver from the same fresh snapshot. */
export async function resolveStorage(
	env: Env,
	storageId: unknown,
	snapshot?: RegistryState,
): Promise<ResolvedStorage & { webdav?: WebDavDriverConfig }> {
	if (typeof storageId !== 'string' || !STORAGE_ID.test(storageId)) {
		throw new ApiError(400, 'INVALID_REQUEST', 'Invalid storage id');
	}
	const state = snapshot ?? (await loadRegistry(env));
	const candidate = parseEntries(state.entries, env.RUNTIME_SERVICES).find((item) => item.info.id === storageId);
	if (!candidate) throw new ApiError(404, 'STORAGE_NOT_FOUND', 'Storage not found');
	const merged = { ...state.secrets[storageId] };
	let found: ReturnType<typeof diagnose>;
	try {
		found = diagnose(env, candidate, merged);
	} catch {
		throw new ApiError(503, 'STORAGE_UNAVAILABLE', 'This storage is not available');
	}
	if (!found.ok) throw new ApiError(503, 'STORAGE_UNAVAILABLE', 'This storage is not available');
	const driver = found.driver ?? (found.webdav ? new WebDavDriverImpl(found.webdav) : null);
	if (!found.store && !driver) throw new ApiError(503, 'STORAGE_UNAVAILABLE', 'This storage is not available');
	return {
		info: {
			...candidate.info,
			available: true,
			hasCredentials: Object.keys(merged).length > 0 || hasNeededSecrets(candidate.info.type, merged),
		},
		store: found.store ?? null,
		webdav: found.webdav,
		driver: driver ?? undefined,
	};
}

/** Refuses a write against a read-only or non-writable storage. */
export function requireWritable(info: StorageInfo): void {
	if (info.readOnly || !info.capabilities.writable) {
		throw new ApiError(403, 'STORAGE_READ_ONLY', 'This storage is read-only');
	}
}

// Every admin file/share route names its storage explicitly now that the
// default flag is gone. A missing id is a 400, never a silent fallback.
export function requireStorageId(value: unknown): string {
	if (typeof value !== 'string' || value.length === 0) throw new ApiError(400, 'INVALID_REQUEST', 'Invalid storage');
	return value;
}
