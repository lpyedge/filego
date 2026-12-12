import type { OperationRecord } from '../../../shared/transfer-engine';
import { FileGoAPI } from './api';
import { ClientError, failureFrom } from './errors';
import { managedUploadBatches, MAX_MULTIPART_FILE_BYTES } from './multipart';

// Client for the Owner's managed files (My Files). Same-origin fetch: the Owner cookie travels with
// every request, and writes also carry the session's CSRF token. Server error text is never shown;
// failures keep the stable code, like every other API client in this app.

export interface StorageInfo {
	id: string;
	name: string;
	type: string;
	root: string;
	readOnly: boolean;
	available: boolean;
	remote?: string;
	source: 'managed';
	hasCredentials: boolean;
	capabilities: {
		writable: boolean;
		rangeRead: boolean;
		multipartUpload: boolean;
		resumableUpload: boolean;
		nativeMove: boolean;
		nativeDirectoryMove?: boolean;
		nativeCopy: boolean;
		versionBoundRead: boolean;
		recursiveOperations: boolean;
		maxSingleUploadBytes: number;
		maxFileBytes: number;
	};
}

export interface FileEntry {
	path: string;
	name: string;
	kind: 'file' | 'directory';
	size?: number;
	modifiedAt?: string;
	mimeType?: string;
	version?: string;
}

export interface FileOperationView {
	operationId: string;
	kind: string;
	source: string;
	target: string;
	size: number;
	state: string;
	copiedBytes: number;
	error: string | null;
	cursor?: string;
	stage?: 'delete';
}

export class FilesRequestError extends Error {
	constructor(
		readonly status: number,
		readonly code: string,
		/** The server's own explanation (English), when it gave one: why a request was refused. */
		readonly detail?: string,
	) {
		super(code);
	}
}

// The provider list is read by several pages in a row and costs a registry read on the server: keep it briefly,
// and drop it the moment anything changes providers
const STORAGES_TTL_MS = 10_000;
let storagesCache: { at: number; value: Promise<{ storages: StorageInfo[]; runtime: 'node' | 'worker' }> } | null = null;

async function request(path: string, init: RequestInit = {}): Promise<any> {
	const changesProviders = !!init.method && init.method !== 'GET' && /^\/api\/admin\/(storages|rclone)/.test(path);
	try {
		const response = await fetch(path, init);
		if (!response.ok) {
			const body = (await response.json().catch(() => ({}))) as { code?: string; error?: string };
			throw new FilesRequestError(
				response.status,
				typeof body.code === 'string' ? body.code : 'INTERNAL_ERROR',
				response.status < 500 && typeof body.error === 'string' ? body.error : undefined,
			);
		}
		return await response.json();
	} finally {
		if (changesProviders) storagesCache = null;
	}
}

function write(csrfToken: string, path: string, body: unknown): Promise<any> {
	return request(path, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', 'X-FileGo-CSRF': csrfToken },
		body: JSON.stringify(body),
	});
}

function remove(csrfToken: string, path: string): Promise<any> {
	return request(path, {
		method: 'DELETE',
		headers: { 'X-FileGo-CSRF': csrfToken },
	});
}

export interface RcWizardStep {
	sessionId: string;
	phase: string;
	step: number;
	revision: number;
	error?: string;
	storageId?: string;
	root?: string;
	question?: {
		field: string;
		kind: string;
		help: string;
		required: boolean;
		exclusive: boolean;
		choices: { label: string; value: string }[];
		hasDefault: boolean;
		safeDefault?: string;
	};
}
export interface RcStatus {
	supported: boolean;
	installed: boolean;
	version: string | null;
	enabled?: boolean;
	desired?: boolean;
	permitted?: boolean;
	phase?: string;
	latest?: string | null;
}
export const rcApi = {
	status: (): Promise<RcStatus> => request('/api/admin/rclone'),
	change: (csrf: string, action: 'enable' | 'disable' | 'install' | 'update' | 'check-update'): Promise<RcStatus> =>
		write(csrf, `/api/admin/rclone/${action}`, {}),
	providers: (): Promise<{ providers: { name: string; experimental: boolean }[] }> => request('/api/admin/rclone/providers'),
	start: (csrf: string, backend: string, displayName: string): Promise<RcWizardStep> =>
		write(csrf, '/api/admin/rclone/sessions', { backend, displayName }),
	step: (id: string): Promise<RcWizardStep> => request(`/api/admin/rclone/sessions/${encodeURIComponent(id)}`),
	advance: (
		csrf: string,
		id: string,
		action: 'answer' | 'verify' | 'commit' | 'cancel',
		body: Record<string, unknown>,
	): Promise<RcWizardStep> => write(csrf, `/api/admin/rclone/sessions/${encodeURIComponent(id)}/${action}`, body),
	export: (csrf: string, storageId?: string): Promise<{ filename: string; content: string; remotes: string[] }> => {
		return write(csrf, '/api/admin/rclone/config/export', storageId ? { storageId } : {});
	},
	import: (
		csrf: string,
		body: {
			content: string;
			displayName?: string;
			root?: string;
			readOnly?: boolean;
			storageId?: string;
			expectedRevision?: number;
			shareDecision?: 'keep';
			shareIds?: string[];
		},
	): Promise<{ storageId?: string; storageIds?: string[]; remote?: string; backend?: string; root?: string }> =>
		write(csrf, '/api/admin/rclone/config/import', body),
};
export function bytesToBase64(bytes: Uint8Array): string {
	let binary = '';
	for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return btoa(binary);
}

export const filesApi = {
	storages(): Promise<{ storages: StorageInfo[]; runtime: 'node' | 'worker' }> {
		if (storagesCache && Date.now() - storagesCache.at < STORAGES_TTL_MS) return storagesCache.value;
		const value = (request('/api/admin/storages') as Promise<{ storages: StorageInfo[]; runtime?: unknown }>).then((data) => ({
			storages: data.storages,
			runtime: data.runtime === 'node' ? ('node' as const) : ('worker' as const),
		}));
		const entry = { at: Date.now(), value };
		storagesCache = entry;
		// A failed read is never kept
		value.catch(() => {
			if (storagesCache === entry) storagesCache = null;
		});
		return value;
	},

	/** Probes one configured storage without moving any bytes; 503 when it is unavailable. */
	async testStorage(csrfToken: string, storageId: string): Promise<{ available: boolean; entries: number; latencyMs: number }> {
		const data = await write(csrfToken, `/api/admin/storages/${encodeURIComponent(storageId)}/test`, {});
		return { available: data.available as boolean, entries: data.entries as number, latencyMs: data.latencyMs as number };
	},

	/** Adds one Owner-managed provider; 201 with the stored entry, 400 when invalid or taken. */
	async createProvider(csrfToken: string, body: Record<string, unknown>): Promise<StorageInfo> {
		return (await write(csrfToken, '/api/admin/storages', body)).storage as StorageInfo;
	},

	/** Deletes one Owner-managed provider configuration, not its files. */
	async deleteProvider(csrfToken: string, storageId: string): Promise<void> {
		await remove(csrfToken, `/api/admin/storages/${encodeURIComponent(storageId)}`);
	},

	/** Edits one Owner-managed provider (the id cannot change); 200 with the stored entry. */
	async updateProvider(csrfToken: string, storageId: string, body: Record<string, unknown>): Promise<StorageInfo> {
		const data = await request(`/api/admin/storages/${encodeURIComponent(storageId)}`, {
			method: 'PATCH',
			headers: { 'Content-Type': 'application/json', 'X-FileGo-CSRF': csrfToken },
			body: JSON.stringify(body),
		});
		return data.storage as StorageInfo;
	},

	/** Full non-secret definition of one provider, for the edit form. */
	async getProvider(storageId: string): Promise<{ storage: StorageInfo; definition: Record<string, unknown> | null; revision?: number }> {
		return (await request(`/api/admin/storages/${encodeURIComponent(storageId)}`)) as {
			storage: StorageInfo;
			definition: Record<string, unknown> | null;
			revision?: number;
		};
	},

	/** Binding names of the extra R2 buckets bound to the Worker (found by type), for the bucket picker. Empty on Node. */
	async listR2Buckets(): Promise<string[]> {
		return ((await request('/api/admin/storages/r2-buckets')) as { bindings: string[] }).bindings;
	},

	/** The folders (key prefixes) one level below `path` in an extra R2 bucket, for the folder picker. */
	async browseR2Tree(
		binding: string,
		path: string,
	): Promise<{ path: string; parent: string | null; entries: { name: string; path: string }[]; truncated: boolean }> {
		return (await request(`/api/admin/storages/r2-tree?binding=${encodeURIComponent(binding)}&path=${encodeURIComponent(path)}`)) as {
			path: string;
			parent: string | null;
			entries: { name: string; path: string }[];
			truncated: boolean;
		};
	},

	/** Subdirectories of one absolute server path for the local-provider path picker
	 * (filesystem roots when omitted). Only the Node runtime answers; elsewhere the
	 * caller falls back to manual input. */
	async browseServerDir(
		path?: string,
	): Promise<{ path: string; parent: string | null; entries: { name: string; path: string }[]; truncated: boolean }> {
		const query = path === undefined ? '' : `?path=${encodeURIComponent(path)}`;
		return (await request(`/api/admin/storages/local-tree${query}`)) as {
			path: string;
			parent: string | null;
			entries: { name: string; path: string }[];
			truncated: boolean;
		};
	},

	/** Creates one subdirectory for the picker so an empty folder can be bound directly. */
	async mkdirServerDir(csrfToken: string, parent: string, name: string): Promise<{ path: string }> {
		return (await write(csrfToken, '/api/admin/storages/local-tree', { parent, name })) as { path: string };
	},

	/** rclone binary status (supported/installed/version/latest). */
	async rcloneStatus(): Promise<{
		supported: boolean;
		installed: boolean;
		version: string | null;
		latest: string | null;
		updateAvailable: boolean;
	}> {
		return (await request('/api/admin/rclone')) as {
			supported: boolean;
			installed: boolean;
			version: string | null;
			latest: string | null;
			updateAvailable: boolean;
		};
	},

	/** Downloads, verifies and installs the configured pinned rclone release. */
	async rcloneInstall(csrfToken: string, version?: string): Promise<{ version: string; updated: boolean }> {
		return (await write(csrfToken, '/api/admin/rclone/install', version ? { version } : {})) as {
			version: string;
			updated: boolean;
		};
	},

	/** Installs the pinned rclone release only when it is newer. */
	async rcloneUpdate(csrfToken: string): Promise<{ version: string | null; updated: boolean }> {
		return (await write(csrfToken, '/api/admin/rclone/update', {})) as { version: string | null; updated: boolean };
	},

	async list(
		storageId: string,
		path: string,
		cursor?: string,
		signal?: AbortSignal,
	): Promise<{ entries: FileEntry[]; cursor: string | null }> {
		const query = new URLSearchParams({ storageId, path });
		if (cursor) query.set('cursor', cursor);
		const data = await request(`/api/admin/files?${query}`, { signal });
		return { entries: data.entries as FileEntry[], cursor: data.cursor as string | null };
	},

	async stat(storageId: string, path: string): Promise<FileEntry | null> {
		const query = new URLSearchParams({ storageId, path });
		const data = (await request(`/api/admin/files/stat?${query}`)) as { entry: FileEntry | null };
		return data.entry;
	},

	mkdir(csrfToken: string, storageId: string, path: string): Promise<void> {
		return write(csrfToken, '/api/admin/files/mkdir', { storageId, path });
	},

	/** Renames one file or directory within its own folder. Directories rename where the provider supports it. */
	rename(csrfToken: string, storageId: string, source: string, name: string, expectedVersion?: string): Promise<{ path: string }> {
		return write(csrfToken, '/api/admin/files/rename', {
			storageId,
			source,
			name,
			...(expectedVersion !== undefined ? { expectedVersion } : {}),
		});
	},

	remove(csrfToken: string, storageId: string, entry: FileEntry, recursive = entry.kind === 'directory'): Promise<void> {
		return write(csrfToken, '/api/admin/files/delete', {
			storageId,
			path: entry.path,
			expectedVersion: entry.kind === 'file' ? entry.version : undefined,
			recursive,
			expectedKind: entry.kind,
		});
	},

	/** One bounded copy/move request (or the continuation of one); the copy/move engine follows the steps to the end. */
	transferStep(
		csrfToken: string,
		req: {
			kind: 'copy' | 'move';
			storageId: string;
			targetStorageId: string;
			source: string;
			target: string;
			expectedVersion?: string;
			overwrite?: boolean;
			operationId?: string;
			cursor?: string;
			abort?: boolean;
		},
	): Promise<FileOperationView> {
		const { kind, ...body } = req;
		return write(csrfToken, `/api/admin/files/${kind}`, body);
	},

	/** Creates a live path reference share for selected files or directories. */
	async share(csrfToken: string, storageId: string, paths: string[]): Promise<{ retrievalCode: string; expiryDate: string | null }> {
		const data = await write(csrfToken, '/api/admin/files/share', { storageId, paths });
		return { retrievalCode: data.retrievalCode as string, expiryDate: (data.expiryDate as string | null) ?? null };
	},

	contentUrl(storageId: string, path: string, inline = false): string {
		const query = new URLSearchParams({ storageId, path });
		if (inline) query.set('disposition', 'inline');
		return `/api/admin/files/content?${query}`;
	},

	/**
	 * Downloads one zip of managed files: a whole directory, or an explicit list of
	 * paths with archive names (for reference groups). Streams the response into a
	 * same-named file download.
	 */
	async bundleDownload(
		csrfToken: string,
		storageId: string,
		body: { dir: string } | { files: { path: string; name: string }[]; filename: string },
		filename: string,
	): Promise<void> {
		const response = await fetch('/api/admin/files/bundle/authorize', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', 'X-FileGo-CSRF': csrfToken },
			body: JSON.stringify({ storageId, ...body }),
		});
		if (!response.ok) {
			throw await failureFrom(response, 'error.generic');
		}
		const { url } = (await response.json()) as { url: string };
		const anchor = document.createElement('a');
		anchor.href = url;
		anchor.download = filename;
		anchor.click();
	},

	/**
	 * Reads at most `length` bytes from `start`. A server that ignores Range answers 200 with the whole
	 * body: only the wanted prefix is read and the rest of the stream is cancelled.
	 * `size` is the file's total size when the response tells it.
	 */
	async readBytes(
		storageId: string,
		path: string,
		start: number,
		length: number,
		signal?: AbortSignal,
	): Promise<{ bytes: Uint8Array; size: number | null }> {
		const response = await fetch(this.contentUrl(storageId, path), { headers: { Range: `bytes=${start}-${start + length - 1}` }, signal });
		if (response.status === 416) return { bytes: new Uint8Array(0), size: null };
		if (!response.ok) throw await failureFrom(response, 'error.generic');
		const total = /\/(\d+)$/.exec(response.headers.get('Content-Range') ?? '')?.[1] ?? response.headers.get('Content-Length');
		const skip = response.status === 206 ? 0 : start;
		const reader = response.body?.getReader();
		if (!reader)
			return { bytes: new Uint8Array(await response.arrayBuffer()).subarray(skip, skip + length), size: total ? Number(total) : null };
		const chunks: Uint8Array[] = [];
		let seen = 0;
		let kept = 0;
		while (kept < length) {
			const { done, value } = await reader.read();
			if (done) break;
			const from = Math.max(0, skip - seen);
			seen += value.length;
			if (from >= value.length) continue;
			const part = value.subarray(from, from + (length - kept));
			chunks.push(part);
			kept += part.length;
		}
		void reader.cancel().catch(() => undefined);
		const bytes = new Uint8Array(kept);
		let offset = 0;
		for (const chunk of chunks) {
			bytes.set(chunk, offset);
			offset += chunk.length;
		}
		return { bytes, size: total ? Number(total) : null };
	},

	/** Overwrites one file with already-encoded bytes, guarded by the version the preview was read at. */
	async saveBytes(
		csrfToken: string,
		storageId: string,
		path: string,
		expectedVersion: string,
		bytes: Uint8Array,
	): Promise<{ version: string; size: number }> {
		const response = await fetch('/api/admin/files/content', {
			method: 'PUT',
			headers: { 'Content-Type': 'application/json', 'X-FileGo-CSRF': csrfToken },
			body: JSON.stringify({ storageId, path, expectedVersion, contentBase64: bytesToBase64(bytes) }),
		});
		if (!response.ok) {
			const body = (await response.json().catch(() => ({}))) as { code?: string };
			throw new FilesRequestError(response.status, typeof body.code === 'string' ? body.code : 'INTERNAL_ERROR');
		}
		const data = (await response.json()) as { version: string; size: number };
		return { version: data.version, size: data.size };
	},

	/**
	 * Uploads files into a managed directory through the ordinary upload-session engine (small files
	 * and multipart alike), with a session whose target is that directory. The server publishes the
	 * staged files on Complete; no retrieval code is created.
	 */
	async upload(
		csrfToken: string,
		storageId: string,
		directory: string,
		files: File[],
		signal?: AbortSignal,
		onProgress?: (progress: ManagedUploadProgress) => void,
	): Promise<void> {
		if (files.some((file) => file.size > MAX_MULTIPART_FILE_BYTES)) throw new ClientError('error.fileTooLargeMax');
		if (new Set(files.map((file) => file.name)).size !== files.length) throw new ClientError('code.PATH_CONFLICT', 'PATH_CONFLICT');
		const api = new FileGoAPI();
		let committedBytes = 0;
		let committedFiles = 0;
		for (const batch of managedUploadBatches(files)) {
			signal?.throwIfAborted();
			onProgress?.({ phase: 'starting', loaded: committedBytes, committedFiles });
			const session = await api.createUploadSession(csrfToken, { kind: 'files', storageId, directory });
			try {
				const batchBytes = batch.reduce((total, file) => total + file.size, 0);
				const { uploadedFiles } = await api.uploadContent(
					session.sessionId,
					session.uploadToken,
					batch,
					[],
					onProgress
						? ({ loaded }) => onProgress({ phase: 'uploading', loaded: committedBytes + Math.min(batchBytes, loaded), committedFiles })
						: undefined,
					undefined,
					signal,
				);
				signal?.throwIfAborted();
				onProgress?.({ phase: 'saving', loaded: committedBytes + batchBytes, committedFiles });
				const response = await fetch(`/api/upload-sessions/${session.sessionId}/complete`, {
					method: 'POST',
					headers: { Authorization: `Bearer ${session.uploadToken}`, 'Content-Type': 'application/json' },
					body: JSON.stringify({ fileIds: uploadedFiles.map((file) => file.fileId) }),
					signal,
				});
				if (!response.ok) throw await failureFrom(response, 'error.complete');
				await response.json();
				committedBytes += batchBytes;
				committedFiles += batch.length;
				onProgress?.({ phase: 'saving', loaded: committedBytes, committedFiles });
			} catch (error) {
				// Best effort: completed batches stay in My Files; abandoned staging is cleaned by the scheduled job.
				await api.cancelSession(session.sessionId, session.uploadToken).catch(() => undefined);
				throw error;
			}
		}
	},
};

export interface ManagedUploadProgress {
	phase: 'starting' | 'uploading' | 'saving';
	loaded: number;
	committedFiles: number;
}

/** Copy / move history in the control plane: the same records from every browser. */
export const transfersApi = {
	list: (): Promise<{ records: OperationRecord[]; runner: 'server' | 'browser' }> => request('/api/admin/transfers'),
	create: async (
		csrfToken: string,
		record: Pick<OperationRecord, 'kind' | 'sourceStorageId' | 'destStorageId' | 'destDir' | 'name' | 'overwrite'> & {
			files: Array<Omit<OperationRecord['files'][number], 'status'>>;
		},
	): Promise<OperationRecord> => (await write(csrfToken, '/api/admin/transfers', record)).record as OperationRecord,
	// The browser driving a record (no server runner) writes it back under a lease
	drive: (csrfToken: string, record: OperationRecord, driverId: string): Promise<unknown> =>
		request(`/api/admin/transfers/${encodeURIComponent(record.id)}`, {
			method: 'PUT',
			headers: { 'Content-Type': 'application/json', 'X-FileGo-CSRF': csrfToken },
			body: JSON.stringify({ record, driverId }),
		}),
	remove: (csrfToken: string, id: string): Promise<unknown> => remove(csrfToken, `/api/admin/transfers/${encodeURIComponent(id)}`),
	clearFinished: (csrfToken: string): Promise<unknown> => write(csrfToken, '/api/admin/transfers/clear-finished', {}),
	run: (csrfToken: string, id: string, indices?: number[]): Promise<unknown> =>
		write(csrfToken, `/api/admin/transfers/${encodeURIComponent(id)}/run`, indices ? { indices } : {}),
	retryAll: (csrfToken: string): Promise<unknown> => write(csrfToken, '/api/admin/transfers/retry-all', {}),
	stop: (csrfToken: string, id: string): Promise<unknown> => write(csrfToken, `/api/admin/transfers/${encodeURIComponent(id)}/stop`, {}),
};
