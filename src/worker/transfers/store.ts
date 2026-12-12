import { ApiError } from '../errors';
import { validatePath } from '../files/paths';
import {
	interruptRecord,
	summarizeRecord,
	type OperationFileRecord,
	type OperationRecord,
	type TransferAction,
} from '../../shared/transfer-engine';

// Copy / move records live in the control plane, one object each, so every browser sees the same history
// and a batch outlives the tab that started it.
const PREFIX = 'transfers/';
export const MAX_FINISHED_RECORDS = 30;
export const MAX_RECORD_FILES = 10000;
// A browser driving a record (Workers runtime) renews its lease on every write; past this it is presumed gone
export const DRIVER_LEASE_MS = 45_000;

export interface StoredTransfer extends OperationRecord {
	// Browser-driven mode only: which tab holds the record, and when it last wrote
	driver?: { id: string; at: number };
	// The stored JSON no longer parsed: listTransfers surfaces this placeholder (files empty)
	// instead of silently dropping the record, so corruption is visible and can be cleaned up
	corrupt?: boolean;
}

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACTIONS: readonly TransferAction[] = ['file', 'scan', 'directory', 'mkdir', 'rmdir'];
const STATUSES = ['pending', 'running', 'done', 'failed', 'skipped'] as const;

const key = (id: string) => `${PREFIX}${id}.json`;
export function requireTransferId(value: unknown): string {
	if (typeof value !== 'string' || !ID.test(value)) throw new ApiError(400, 'INVALID_REQUEST', 'Invalid transfer id');
	return value;
}

const bad = (what: string) => new ApiError(400, 'INVALID_REQUEST', `Invalid transfer: ${what}`);
const text = (value: unknown, what: string, max = 255): string => {
	if (typeof value !== 'string' || value.length > max) throw bad(what);
	return value;
};
const optionalText = (value: unknown, what: string, max: number): string | undefined =>
	value === undefined ? undefined : text(value, what, max);
const count = (value: unknown, what: string): number | undefined => {
	if (value === undefined) return undefined;
	if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw bad(what);
	return value;
};

function parseFile(raw: unknown, withState: boolean): OperationFileRecord {
	if (typeof raw !== 'object' || raw === null) throw bad('file');
	const file = raw as Record<string, unknown>;
	const action = (file.action ?? 'file') as TransferAction;
	if (!ACTIONS.includes(action)) throw bad('action');
	const parsed: OperationFileRecord = {
		action,
		sourceStorageId: text(file.sourceStorageId, 'source storage', 64),
		destStorageId: text(file.destStorageId, 'destination storage', 64),
		sourcePath: validatePath(file.sourcePath),
		destPath: validatePath(file.destPath),
		name: text(file.name, 'name'),
		status: 'pending',
	};
	const id = optionalText(file.id, 'id', 64);
	if (id !== undefined) parsed.id = id;
	const version = optionalText(file.version, 'version', 1024);
	if (version !== undefined) parsed.version = version;
	const size = count(file.size, 'size');
	if (size !== undefined) parsed.size = size;
	if (file.prepared !== undefined) {
		if (typeof file.prepared !== 'boolean') throw bad('prepared');
		parsed.prepared = file.prepared;
	}
	if (withState) {
		if (!STATUSES.includes(file.status as (typeof STATUSES)[number])) throw bad('status');
		parsed.status = file.status as OperationFileRecord['status'];
		const copied = count(file.copiedBytes, 'copied bytes');
		if (copied !== undefined) parsed.copiedBytes = copied;
		const error = optionalText(file.error, 'error', 64);
		if (error !== undefined) parsed.error = error;
		const detail = optionalText(file.detail, 'detail', 200);
		if (detail !== undefined) parsed.detail = detail;
		if (file.resume !== undefined) {
			const resume = file.resume as { operationId?: unknown; cursor?: unknown } | null;
			if (typeof resume !== 'object' || resume === null) throw bad('resume');
			parsed.resume = { operationId: text(resume.operationId, 'resume', 128), cursor: text(resume.cursor, 'resume', 8192) };
		}
	}
	return parsed;
}

function parseHeader(raw: Record<string, unknown>): Omit<OperationRecord, 'id' | 'createdAt' | 'files' | 'active'> {
	if (raw.kind !== 'copy' && raw.kind !== 'move') throw bad('kind');
	if (typeof raw.overwrite !== 'boolean') throw bad('overwrite');
	return {
		kind: raw.kind,
		sourceStorageId: text(raw.sourceStorageId, 'source storage', 64),
		destStorageId: text(raw.destStorageId, 'destination storage', 64),
		destDir: validatePath(raw.destDir ?? '', { allowRoot: true }),
		name: raw.name === null || raw.name === undefined ? null : text(raw.name, 'name'),
		overwrite: raw.overwrite,
	};
}

function parseFiles(raw: unknown, withState: boolean): OperationFileRecord[] {
	if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_RECORD_FILES) throw bad('files');
	return raw.map((file) => parseFile(file, withState));
}

/** A new record from the browser: every file waits, ids and time are the server's. */
export function parseNewTransfer(body: unknown, now: number): OperationRecord {
	if (typeof body !== 'object' || body === null) throw bad('body');
	const raw = body as Record<string, unknown>;
	const files = parseFiles(raw.files, false).map((file) => ({ ...file, id: crypto.randomUUID() }));
	return { ...parseHeader(raw), id: crypto.randomUUID(), createdAt: now, files };
}

/** A whole record written back by the browser that is driving it. */
export function parseDrivenTransfer(body: unknown): OperationRecord {
	if (typeof body !== 'object' || body === null) throw bad('body');
	const raw = body as Record<string, unknown>;
	if (typeof raw.createdAt !== 'number' || !Number.isFinite(raw.createdAt)) throw bad('created time');
	return {
		...parseHeader(raw),
		id: requireTransferId(raw.id),
		createdAt: raw.createdAt,
		active: raw.active === true,
		files: parseFiles(raw.files, true),
	};
}

async function readStoredWithEtag(bucket: R2Bucket, id: string): Promise<{ record: StoredTransfer | null; etag: string | null }> {
	const object = await bucket.get(key(id));
	if (!object) return { record: null, etag: null };
	const etag = object.etag ?? null;
	try {
		return { record: JSON.parse(await object.text()) as StoredTransfer, etag };
	} catch {
		// Never a silent null: a record that no longer parses stays visible as an empty,
		// inactive placeholder (marked corrupt) instead of vanishing from history.
		console.error(`Corrupt transfer record ${id}: stored JSON does not parse`);
		return { record: corruptPlaceholder(id), etag };
	}
}

/** What a stored record looks like once its JSON no longer parses: visible, inert, never run. */
function corruptPlaceholder(id: string): StoredTransfer {
	return {
		id,
		kind: 'copy',
		createdAt: Date.now(),
		sourceStorageId: '',
		destStorageId: '',
		destDir: '',
		name: null,
		overwrite: false,
		active: false,
		files: [],
		corrupt: true,
	};
}

async function readStored(bucket: R2Bucket, id: string): Promise<StoredTransfer | null> {
	const { record } = await readStoredWithEtag(bucket, id);
	return record;
}

export async function getTransfer(bucket: R2Bucket, id: string): Promise<StoredTransfer | null> {
	return readStored(bucket, id);
}

/** The stored record plus the etag a compare-and-swap write must present back. */
export async function getTransferWithEtag(bucket: R2Bucket, id: string): Promise<{ record: StoredTransfer | null; etag: string | null }> {
	return readStoredWithEtag(bucket, id);
}

export interface PutTransferOptions {
	// Compare-and-swap: only write when the stored object still has this etag (the one returned by
	// getTransferWithEtag). A mismatch throws 409 TRANSFER_CONFLICT instead of overwriting.
	// Omit for an unconditional write (create, server runner). `null` means "must not exist".
	expectedEtag?: string | null;
}

const transferConflict = () => new ApiError(409, 'TRANSFER_CONFLICT', 'Transfer changed, fetch the latest record and retry');

export async function putTransfer(bucket: R2Bucket, record: StoredTransfer, options?: PutTransferOptions): Promise<void> {
	const body = JSON.stringify(record);
	const expected = options?.expectedEtag;
	if (expected === undefined) {
		await bucket.put(key(record.id), body, { httpMetadata: { contentType: 'application/json' } });
		return;
	}
	// Read-check first so a stale writer fails even where the runtime ignores conditional writes;
	// the conditional write below still closes the read/write race where it is honored.
	const current = await bucket.get(key(record.id));
	if (!current) {
		if (expected !== null) throw transferConflict();
	} else if (current.etag != null && current.etag !== expected) {
		throw transferConflict();
	}
	const stored =
		expected === null
			? await bucket.put(key(record.id), body, {
					httpMetadata: { contentType: 'application/json' },
					onlyIf: new Headers({ 'If-None-Match': '*' }),
				})
			: await bucket.put(key(record.id), body, {
					httpMetadata: { contentType: 'application/json' },
					onlyIf: { etagMatches: expected },
				});
	if (stored === null) throw transferConflict();
}

export async function deleteTransfer(bucket: R2Bucket, id: string): Promise<void> {
	await bucket.delete(key(id));
}

export async function listTransfersWithEtags(bucket: R2Bucket): Promise<Array<{ record: StoredTransfer; etag: string | null }>> {
	const found: Array<{ record: StoredTransfer; etag: string | null }> = [];
	let cursor: string | undefined;
	do {
		const page = await bucket.list({ prefix: PREFIX, cursor, limit: 200 });
		// The listing can predate the body reads, so use the ETag from each GET.
		const stored = await Promise.all(
			page.objects.map((object) => readStoredWithEtag(bucket, object.key.slice(PREFIX.length, -'.json'.length))),
		);
		// Corrupt records arrive as placeholders (files empty, corrupt flag set): still listed, never dropped
		for (const { record, etag } of stored) if (record) found.push({ record, etag });
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
	return found.sort((a, b) => b.record.createdAt - a.record.createdAt);
}

export async function listTransfers(bucket: R2Bucket): Promise<StoredTransfer[]> {
	return (await listTransfersWithEtags(bucket)).map(({ record }) => record);
}

/** Keeps the history bounded: only finished records count, an unfinished one is never evicted to make room. */
export async function pruneTransfers(bucket: R2Bucket): Promise<void> {
	let finished = 0;
	for (const record of await listTransfers(bucket)) {
		if (summarizeRecord(record).status === 'done' && ++finished > MAX_FINISHED_RECORDS) await deleteTransfer(bucket, record.id);
	}
}

/** A record that says it is running but has no driver any more (restart, closed tab): settle it as interrupted. */
export function settleIfAbandoned(record: StoredTransfer, driverAlive: boolean): StoredTransfer {
	if (!record.active || driverAlive) return record;
	const settled: StoredTransfer = interruptRecord(record);
	delete settled.driver;
	return settled;
}

/**
 * Runs copy / move records on the server, in the background, one batch at a time: closing the browser does not
 * interrupt a transfer, and any browser sees its progress. It exists only on the Node runtime (the Worker cannot
 * keep a task alive after its response), which provides it as `env.TRANSFER_RUNNER`; without it the browser drives
 * the same engine and writes the record back. A transfer is authorized when it is created, so it keeps running if
 * the owner signs out; stopping it is an explicit act.
 */
export interface TransferRunner {
	/** Queues the unfinished files of a record (or only `indices`); the record shows as waiting at once. */
	enqueue(recordId: string, indices?: number[]): Promise<boolean>;
	/** Stops the running record, or removes a queued one. */
	stop(recordId: string): Promise<void>;
	isActive(recordId: string): boolean;
	/** The live state of a record that is running or queued (fresher than the stored copy). */
	snapshot(recordId: string): OperationRecord | undefined;
	/** After a restart nothing is running: settles every record that claims to be. Never resumes anything. */
	reconcile(): Promise<void>;
}
