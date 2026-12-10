/**
 * The copy / move engine: the one implementation of how a batch of files is planned, transferred, retried and
 * recorded. It knows nothing about where it runs: the browser (Workers runtime) and the Node server (background
 * runner) each hand it a TransferApi (how to touch storage) and a RecordStore (where the record lives).
 * Errors are plain objects with a stable `code` and an HTTP-like `status` (FilesRequestError and ApiError both fit),
 * so no runtime-specific error class is needed here.
 */

export type TransferAction = 'scan' | 'mkdir' | 'file' | 'rmdir' | 'directory';
export type TransferKind = 'copy' | 'move';
export interface TransferItem {
	id: string;
	action: TransferAction;
	sourceStorageId: string;
	sourcePath: string;
	name: string;
	destStorageId: string;
	destPath: string;
	version?: string;
	size?: number;
	prepared?: boolean;
}

export type OperationFileStatus = 'pending' | 'running' | 'done' | 'failed' | 'skipped';
export type OperationStatus = 'running' | 'done' | 'partial' | 'failed';
export interface OperationFileRecord extends Omit<TransferItem, 'id' | 'action'> {
	id?: string;
	action?: TransferItem['action'];
	status: OperationFileStatus;
	copiedBytes?: number;
	resume?: { operationId: string; cursor: string };
	error?: string;
	/** Provider detail behind `error`, safe for the record: single-line, redacted, at most 200 chars */
	detail?: string;
}
export interface OperationRecord {
	id: string;
	kind: TransferKind;
	createdAt: number;
	sourceStorageId: string;
	destStorageId: string;
	destDir: string;
	name: string | null;
	overwrite: boolean;
	active?: boolean;
	files: OperationFileRecord[];
}
export interface OperationSummary {
	total: number;
	done: number;
	failed: number;
	skipped: number;
	pending: number;
	running: number;
	status: OperationStatus;
}

export function summarizeRecord(record: OperationRecord): OperationSummary {
	const counts = { done: 0, failed: 0, skipped: 0, pending: 0, running: 0 };
	for (const file of record.files) counts[file.status]++;
	// Storage-level corruption marker (see StoredTransfer.corrupt): not part of the engine
	// type, so checked structurally. A corrupt placeholder has no files and must never read as done.
	const corrupt = (record as { corrupt?: boolean }).corrupt === true;
	return {
		total: record.files.length,
		...counts,
		status: corrupt
			? 'failed'
			: record.active || counts.pending || counts.running
				? 'running'
				: counts.failed === 0 && counts.skipped === 0
					? 'done'
					: counts.done
						? 'partial'
						: 'failed',
	};
}

export function retryable(file: OperationFileRecord): boolean {
	return file.status === 'failed' || file.status === 'skipped';
}

/** Marks the unfinished files of a record (or only `indices`) as waiting their turn, and the record as running. */
export function queueRecord(record: OperationRecord, indices?: number[]): OperationRecord {
	return {
		...record,
		active: true,
		files: record.files.map((file, i) =>
			file.status !== 'done' && (indices === undefined || indices.includes(i))
				? { ...file, status: 'pending', error: undefined, detail: undefined }
				: file,
		),
	};
}

/**
 * What is left of a record whose driver vanished (browser closed, process restarted): nothing is running any
 * more, and everything that had not finished counts as failed, so one retry picks all of it up.
 */
export function interruptRecord(record: OperationRecord): OperationRecord {
	return {
		...record,
		active: false,
		files: record.files.map((file) =>
			file.status === 'running' || file.status === 'pending' ? { ...file, status: 'failed', error: 'TRANSFER_INTERRUPTED' } : file,
		),
	};
}

// --- Paths ---

export const joinPath = (parent: string, name: string) => (parent ? `${parent}/${name}` : name);
export const parentPath = (path: string) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');
const childOf = (path: string, root: string) => path.startsWith(`${root}/`);
const MAX_ITEMS = 10000;
const makeId = () => crypto.randomUUID();

export function renamedPath(path: string, index: number, directory = false): string {
	const name = path.split('/').pop()!;
	const dot = directory ? -1 : name.lastIndexOf('.');
	const stem = dot > 0 ? name.slice(0, dot) : name;
	const suffix = dot > 0 ? name.slice(dot) : '';
	return joinPath(parentPath(path), `${stem}_${index}${suffix}`);
}

/** Plan the checked entries as batch roots. When a parent and its expanded child are both checked, transfer the tree only once. */
export function rootItems(
	entries: EngineEntry[],
	sourceStorageId: string,
	destStorageId: string,
	destDir: string,
	name: string | null,
	kind: TransferKind,
	nativeDirectoryMove = false,
): TransferItem[] {
	// When a parent and its expanded child are both checked, transfer the tree only once.
	const roots = entries.filter((entry) => !entries.some((other) => other.kind === 'directory' && childOf(entry.path, other.path)));
	return roots.map((entry) => ({
		id: makeId(),
		action:
			entry.kind === 'file' ? 'file' : kind === 'move' && sourceStorageId === destStorageId && nativeDirectoryMove ? 'directory' : 'scan',
		sourceStorageId,
		sourcePath: entry.path,
		name: entry.name,
		destStorageId,
		destPath: joinPath(destDir, roots.length === 1 && entries.length === 1 && name !== null ? name : entry.name),
		version: entry.version,
		size: entry.size,
	}));
}

// --- What the engine needs from its host ---

export interface EngineEntry {
	path: string;
	name: string;
	kind: 'file' | 'directory';
	size?: number;
	version?: string;
}

/** One bounded copy/move request, or the continuation of one (the same shape the transfer endpoint answers with). */
export interface TransferStepView {
	operationId: string;
	state: string;
	copiedBytes: number;
	size: number;
	error: string | null;
	cursor?: string;
	stage?: 'delete';
}
export interface TransferStepRequest {
	kind: TransferKind;
	storageId: string;
	targetStorageId: string;
	source: string;
	target: string;
	expectedVersion?: string;
	overwrite?: boolean;
	operationId?: string;
	cursor?: string;
	abort?: boolean;
}

export interface TransferApi {
	stat(storageId: string, path: string): Promise<EngineEntry | null>;
	list(storageId: string, path: string, cursor?: string): Promise<{ entries: EngineEntry[]; cursor: string | null }>;
	mkdir(storageId: string, path: string): Promise<void>;
	/** Removes one directory, never its contents. */
	removeEmptyDirectory(storageId: string, entry: EngineEntry): Promise<void>;
	step(request: TransferStepRequest): Promise<TransferStepView>;
}

export interface RecordStore {
	get(): OperationRecord | undefined;
	/** `persist: false` is for high-frequency progress that need not survive a crash. */
	change(change: (record: OperationRecord) => OperationRecord, persist?: boolean): void;
}

export class TransferError extends Error {
	constructor(
		readonly code: string,
		readonly status = 0,
	) {
		super(code);
	}
}

const stopped = () => Object.assign(new Error('Transfer stopped'), { name: 'AbortError' });

export function errorCode(error: unknown): string {
	const candidate = error as { name?: unknown; code?: unknown; status?: unknown; message?: unknown } | null;
	if (candidate?.name === 'AbortError') return 'TRANSFER_STOPPED';
	if (typeof candidate?.code === 'string' && typeof candidate.status === 'number') return candidate.code;
	if (error instanceof Error && ['DIRECTORY_TOO_LARGE', 'INVALID_CURSOR', 'STORAGE_UNAVAILABLE'].includes(error.message))
		return error.message;
	return 'TRANSFER_INTERRUPTED';
}

// Credential-shaped fragments are never stored on the record, only in server logs
const SECRET_PATTERN =
	/(bearer\s+[^\s]+|basic\s+[^\s]+|token\s*[=:]\s*[^\s]+|password\s*[=:]\s*[^\s]+|secret\s*[=:]\s*[^\s]+|cookie\s*[=:]\s*[^\s]+)/gi;

/**
 * The provider detail behind a failure, safe to keep on the record next to the stable `error` code:
 * one line, credential-shaped values redacted, truncated to 200 chars. Returns undefined when there is
 * nothing beyond the code itself, so records stay clean for synthetic errors (stops, interrupts).
 */
export function errorDetail(error: unknown): string | undefined {
	const message =
		error instanceof Error
			? error.message
			: typeof (error as { message?: unknown } | null)?.message === 'string'
				? (error as { message: string }).message
				: undefined;
	if (!message) return undefined;
	const cleaned = message
		.replace(/[\r\n\t]+/g, ' ')
		.replace(SECRET_PATTERN, '[redacted]')
		.trim();
	if (!cleaned || cleaned === errorCode(error)) return undefined;
	return cleaned.slice(0, 200) || undefined;
}

const statusOf = (error: unknown) => (error as { status?: unknown } | null)?.status;

// --- Planning ---

/** Enumerate a root completely before mutating it. Keep every directory, including nested empty ones. */
export async function expandDirectory(
	root: TransferItem,
	kind: TransferKind,
	list: TransferApi['list'],
	signal?: AbortSignal,
): Promise<TransferItem[]> {
	const result: TransferItem[] = [];
	const visited = new Set<string>();
	function add(action: TransferAction, path: string, name: string, version?: string, size?: number) {
		if (result.length >= MAX_ITEMS) throw new Error('DIRECTORY_TOO_LARGE');
		result.push({
			...root,
			id: makeId(),
			action,
			sourcePath: path,
			destPath: `${root.destPath}${path.slice(root.sourcePath.length)}`,
			name,
			version,
			size,
			prepared: false,
		});
	}
	async function walk(path: string, name: string): Promise<void> {
		if (signal?.aborted) throw stopped();
		if (visited.has(path)) throw new Error('STORAGE_UNAVAILABLE');
		visited.add(path);
		add('mkdir', path, name);
		const cursors = new Set<string>();
		let cursor: string | undefined;
		do {
			if (signal?.aborted) throw stopped();
			const page = await list(root.sourceStorageId, path, cursor);
			for (const entry of page.entries) {
				if (!childOf(entry.path, path) || parentPath(entry.path) !== path || entry.name !== entry.path.split('/').pop())
					throw new Error('STORAGE_UNAVAILABLE');
				if (entry.kind === 'directory') await walk(entry.path, entry.name);
				else {
					if (visited.has(entry.path)) throw new Error('STORAGE_UNAVAILABLE');
					visited.add(entry.path);
					add('file', entry.path, entry.name, entry.version, entry.size);
				}
			}
			if (page.cursor && cursors.has(page.cursor)) throw new Error('INVALID_CURSOR');
			if (page.cursor) cursors.add(page.cursor);
			cursor = page.cursor ?? undefined;
		} while (cursor);
		// Never recursively delete a directory after moving a snapshot: new/unmoved files stay safe.
		if (kind === 'move') add('rmdir', path, name);
	}
	await walk(root.sourcePath, root.name);
	return result;
}

// --- One file ---

/** Ordinary file transfer, following the continuation steps to the end. Retry never deletes an existing destination. */
export async function transferFile(
	api: TransferApi,
	kind: TransferKind,
	source: { storageId: string; path: string; name: string; version?: string },
	dest: { storageId: string; path: string },
	overwrite: boolean,
	options?: {
		signal?: AbortSignal;
		resume?: { operationId: string; cursor: string };
		onProgress?: (view: TransferStepView) => void;
	},
): Promise<void> {
	if (source.storageId === dest.storageId && source.path === dest.path) return;
	const body = {
		kind,
		storageId: source.storageId,
		targetStorageId: dest.storageId,
		source: source.path,
		target: dest.path,
		expectedVersion: source.version,
		overwrite,
	};
	const signal = options?.signal;
	if (signal?.aborted) throw stopped();
	let operation = await api.step({ ...body, ...options?.resume });
	options?.onProgress?.(operation);
	// Stop between bounded requests, not by aborting the network while a move is committing.
	while (operation.state === 'continue') {
		if (!operation.cursor) throw new TransferError('INTERNAL_ERROR', 500);
		const next = { ...body, operationId: operation.operationId, cursor: operation.cursor };
		if (signal?.aborted) {
			if (operation.stage !== 'delete') await api.step({ ...next, abort: true });
			throw stopped();
		}
		operation = await api.step(next);
		options?.onProgress?.(operation);
	}
	if (operation.state !== 'done') throw new TransferError(operation.error ?? 'CONFLICT', 409);
}

// --- A whole record ---

/**
 * Runs the unfinished files of one record (or only `indices`) one after another. The record carries every
 * result, so a stop, a crash or a restart leaves exact state to retry from. Hosts keep the registry of running
 * records (one batch at a time) and own the AbortController; `abort` is how the engine asks its host to stop.
 */
export async function runRecord(options: {
	store: RecordStore;
	api: TransferApi;
	signal: AbortSignal;
	abort: () => void;
	indices?: number[];
}): Promise<void> {
	const { store, api, signal } = options;
	const initial = store.get();
	if (!initial) return;
	const selected = initial.files
		.filter((file, i) => file.status !== 'done' && (options.indices === undefined || options.indices.includes(i)))
		.map((file) => file.id!);
	let stopReason = 'TRANSFER_STOPPED';
	const updateItem = (itemId: string, patch: Partial<OperationFileRecord>, persist = true) =>
		store.change(
			(record) => ({ ...record, files: record.files.map((file) => (file.id === itemId ? { ...file, ...patch } : file)) }),
			persist,
		);
	store.change((record) => queueRecord(record, options.indices));
	try {
		while (selected.length && !signal.aborted) {
			const itemId = selected.shift()!;
			let item = store.get()?.files.find((file) => file.id === itemId);
			if (!item) continue;
			updateItem(itemId, { status: 'running', copiedBytes: item.resume ? item.size : 0, detail: undefined }, false);
			try {
				const action = item.action ?? 'file';
				const same = item.sourceStorageId === item.destStorageId;
				// A child cannot proceed while its planned parent failed to be created.
				if (
					action !== 'rmdir' &&
					store
						.get()
						?.files.some(
							(other) =>
								other.id !== itemId &&
								other.action === 'mkdir' &&
								other.destStorageId === item!.destStorageId &&
								item!.destPath.startsWith(`${other.destPath}/`) &&
								other.status !== 'done',
						)
				)
					throw new TransferError('PATH_CONFLICT', 409);
				if (action === 'rmdir') {
					const rootPath = item.sourcePath;
					if (
						store
							.get()
							?.files.some(
								(other) =>
									other.id !== itemId &&
									other.sourceStorageId === item!.sourceStorageId &&
									(other.sourcePath === rootPath || other.sourcePath.startsWith(`${rootPath}/`)) &&
									other.status !== 'done',
							)
					)
						throw new TransferError('DIRECTORY_NOT_EMPTY', 409);
					const target = await api.stat(item.destStorageId, item.destPath);
					if (target?.kind !== 'directory') throw new TransferError('PATH_CONFLICT', 409);
					const existing = await api.stat(item.sourceStorageId, item.sourcePath);
					if (existing) {
						if (existing.kind !== 'directory') throw new TransferError('PATH_CONFLICT', 409);
						// Non-recursive only: never erase failed, new or unscanned descendants.
						await api.removeEmptyDirectory(item.sourceStorageId, existing);
					}
				} else if (action === 'mkdir') {
					const existing = await api.stat(item.destStorageId, item.destPath);
					if (!existing) await api.mkdir(item.destStorageId, item.destPath);
					else if (existing.kind !== 'directory') throw new TransferError('PATH_CONFLICT', 409);
				} else {
					const directory = action === 'scan' || action === 'directory';
					if (same && directory && (item.destPath.startsWith(`${item.sourcePath}/`) || item.sourcePath.startsWith(`${item.destPath}/`)))
						throw new TransferError('PATH_CONFLICT', 409);
					if (same && item.sourcePath === item.destPath && (initial.kind === 'move' || initial.overwrite)) {
						updateItem(itemId, { status: 'done' });
						continue;
					}
					let overwrite = false;
					if (!item.prepared) {
						let target = item.destPath;
						let existing = await api.stat(item.destStorageId, target);
						if (!initial.overwrite && existing) {
							for (let n = 1; existing && n <= 99; n++) {
								target = renamedPath(item.destPath, n, directory);
								existing = await api.stat(item.destStorageId, target);
							}
							if (existing) throw new TransferError('PATH_CONFLICT', 409);
						}
						overwrite = initial.overwrite && !directory && existing?.kind === 'file';
						// Record the chosen final path BEFORE writes. Interrupted moves cannot silently create a second copy.
						item = { ...item, prepared: true, destPath: target };
						updateItem(itemId, { prepared: true, destPath: target });
					}
					if (signal.aborted) throw stopped();
					if (action === 'scan' || action === 'directory') {
						if (action === 'directory' && !(await api.stat(item.destStorageId, item.destPath))) {
							try {
								await transferFile(
									api,
									'move',
									{ storageId: item.sourceStorageId, path: item.sourcePath, name: item.name },
									{ storageId: item.destStorageId, path: item.destPath },
									false,
									{ signal },
								);
								updateItem(itemId, { status: 'done' });
								continue;
							} catch (error) {
								if (errorCode(error) !== 'CAPABILITY_NOT_SUPPORTED') throw error;
							}
						}
						const plan = await expandDirectory(
							{ ...item, id: itemId, action: 'scan' },
							initial.kind,
							(s, p, c) => api.list(s, p, c),
							signal,
						);
						store.change((record) => ({
							...record,
							files: record.files.flatMap((file) =>
								file.id === itemId ? plan.map((task) => ({ ...task, status: 'pending' as const })) : [file],
							),
						}));
						selected.unshift(...plan.map((task) => task.id));
						continue;
					}
					await transferFile(
						api,
						initial.kind,
						{ storageId: item.sourceStorageId, path: item.sourcePath, name: item.name, version: item.version },
						{ storageId: item.destStorageId, path: item.destPath },
						overwrite,
						{
							signal,
							resume: item.resume,
							onProgress: (view) => {
								const resume = view.stage === 'delete' && view.cursor ? { operationId: view.operationId, cursor: view.cursor } : undefined;
								updateItem(itemId, { copiedBytes: view.copiedBytes, size: view.size, ...(resume ? { resume } : {}) }, !!resume);
							},
						},
					);
				}
				updateItem(itemId, {
					status: 'done',
					resume: undefined,
					copiedBytes: store.get()?.files.find((file) => file.id === itemId)?.size ?? item.size,
					error: undefined,
				});
			} catch (error) {
				const code = errorCode(error);
				updateItem(itemId, { status: code === 'TRANSFER_STOPPED' ? 'skipped' : 'failed', error: code, detail: errorDetail(error) });
				if (code === 'STORAGE_CHANGED' || statusOf(error) === 401) {
					stopReason = code;
					options.abort();
					break;
				}
			}
		}
	} finally {
		store.change((record) => ({
			...record,
			active: false,
			files: record.files.map((file) => (file.status === 'pending' ? { ...file, status: 'skipped', error: stopReason } : file)),
		}));
	}
}
