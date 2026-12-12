import { filesApi, transfersApi, FilesRequestError, type FileEntry } from './files-api';
import {
	runRecord,
	retryable,
	summarizeRecord,
	type OperationRecord,
	type RecordStore,
	type TransferApi,
} from '../../../shared/transfer-engine';

export { retryable, summarizeRecord };
export type {
	OperationFileRecord,
	OperationFileStatus,
	OperationRecord,
	OperationStatus,
	OperationSummary,
} from '../../../shared/transfer-engine';

/**
 * Copy / move history, kept on the server so every browser shows the same records and a batch does not depend on
 * the tab that started it. Who executes a batch depends on the deployment: with a server runner (Node/Docker) the
 * server does, and this module only asks it to start, stop or retry; without one (Workers) this tab runs the same
 * engine and writes the record back after every change, under a short lease so two tabs never drive one record.
 */
let records: OperationRecord[] = [];
let recordsStatus: 'loading' | 'ready' | 'error' = 'loading';
let runner: 'server' | 'browser' = 'browser';
const listeners = new Set<() => void>();
// Records this tab is executing (browser-driven mode): their local copy is the truth until they finish
const driving = new Map<string, AbortController>();
// When each record was last changed by this tab. A list request that started before that is stale for the record
// (its answer predates what this tab already did), so the local copy wins.
const touched = new Map<string, number>();
const driverId = crypto.randomUUID();

function emit(): void {
	for (const listener of [...listeners]) listener();
}
export function subscribeRecords(listener: () => void): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}
export function getRecordsSnapshot(): OperationRecord[] {
	return records;
}
export function getRecordsStatus(): 'loading' | 'ready' | 'error' {
	return recordsStatus;
}
/** True while this tab is executing a batch itself (Workers): leaving the page would interrupt it. */
export function isDrivingTransfer(): boolean {
	return driving.size > 0;
}
export function getRunnerMode(): 'server' | 'browser' {
	return runner;
}
export function resetOperationRecords(next: OperationRecord[] = []): void {
	records = next;
	recordsStatus = 'loading';
	emit();
}
const getRecord = (recordId: string) => records.find((record) => record.id === recordId);

export async function refreshRecords(): Promise<void> {
	const started = Date.now();
	const { records: remote, runner: mode } = await transfersApi.list();
	runner = mode;
	const newerHere = (id: string) => driving.has(id) || (touched.get(id) ?? 0) >= started;
	const merged = remote.map((record) => (newerHere(record.id) ? (getRecord(record.id) ?? record) : record));
	// A record created here since the request started is not in its answer yet
	for (const local of records) if (newerHere(local.id) && !merged.some((record) => record.id === local.id)) merged.push(local);
	records = merged.sort((a, b) => b.createdAt - a.createdAt);
	recordsStatus = 'ready';
	emit();
}

export async function retryRecords(): Promise<void> {
	try {
		await refreshRecords();
	} catch {
		recordsStatus = 'error';
		emit();
	}
}

// Keep the list fresh while anything shows it: quickly while a batch runs, lazily otherwise, and at once on return to the tab
let watchers = 0;
let pollTimer: ReturnType<typeof setTimeout> | undefined;
async function poll(): Promise<void> {
	await retryRecords();
	// A hidden tab stops polling; refreshNow restarts it when the tab is shown again
	if (watchers === 0 || document.visibilityState === 'hidden') return;
	pollTimer = setTimeout(() => void poll(), records.some((record) => record.active) ? 1500 : 15000);
}
const refreshNow = () => {
	if (document.visibilityState === 'hidden' || watchers === 0) return;
	clearTimeout(pollTimer);
	void poll();
};
export function watchRecords(): () => void {
	if (watchers++ === 0) {
		document.addEventListener('visibilitychange', refreshNow);
		window.addEventListener('focus', refreshNow);
		void poll();
	}
	return () => {
		if (--watchers === 0) {
			clearTimeout(pollTimer);
			document.removeEventListener('visibilitychange', refreshNow);
			window.removeEventListener('focus', refreshNow);
		}
	};
}

export async function appendRecord(csrfToken: string, input: Parameters<typeof transfersApi.create>[1]): Promise<OperationRecord> {
	const record = await transfersApi.create(csrfToken, input);
	touched.set(record.id, Date.now());
	records = [record, ...records];
	emit();
	return record;
}

export async function removeRecord(csrfToken: string, recordId: string): Promise<void> {
	if (driving.has(recordId)) return;
	await transfersApi.remove(csrfToken, recordId);
	touched.delete(recordId);
	records = records.filter((record) => record.id !== recordId);
	emit();
}

export async function clearFinishedRecords(csrfToken: string): Promise<void> {
	await transfersApi.clearFinished(csrfToken);
	await refreshRecords();
}

export async function stopOperation(csrfToken: string, recordId: string): Promise<void> {
	if (runner === 'server') {
		await transfersApi.stop(csrfToken, recordId);
		await refreshRecords();
	} else driving.get(recordId)?.abort();
}

function browserApi(csrfToken: string): TransferApi {
	return {
		stat: (storageId, path) => filesApi.stat(storageId, path),
		list: (storageId, path, cursor) => filesApi.list(storageId, path, cursor),
		mkdir: (storageId, path) => filesApi.mkdir(csrfToken, storageId, path),
		removeEmptyDirectory: (storageId, entry) => filesApi.remove(csrfToken, storageId, entry as FileEntry, false),
		step: (request) => filesApi.transferStep(csrfToken, request),
	};
}

const WRITE_BACK_MS = 1000;
const HEARTBEAT_MS = 15000;

/** Browser-driven execution: the engine runs here, and the record is written back so other browsers can follow it. */
async function drive(csrfToken: string, recordId: string, indices?: number[]): Promise<OperationRecord | undefined> {
	if (driving.size > 0) return getRecord(recordId); // One batch per tab; no duplicate retry clicks
	if (!getRecord(recordId)) return undefined;
	const controller = new AbortController();
	driving.set(recordId, controller);
	let writing: Promise<void> | null = null;
	let dirty = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const push = (): Promise<void> => {
		clearTimeout(timer);
		timer = undefined;
		if (writing) {
			dirty = true;
			return writing;
		}
		writing = (async () => {
			do {
				dirty = false;
				const current = getRecord(recordId);
				if (!current) break;
				await transfersApi.drive(csrfToken, current, driverId).catch((error: unknown) => {
					// Another browser took the record over: stop here rather than fight it
					if (error instanceof FilesRequestError && (error.code === 'TRANSFER_BUSY' || error.code === 'TRANSFER_CONFLICT')) {
						controller.abort();
						// Show the winner's record instead of this tab's stale copy
						void refreshRecords().catch(() => undefined);
					}
				});
			} while (dirty);
			writing = null;
		})();
		return writing;
	};
	const store: RecordStore = {
		get: () => getRecord(recordId),
		change(change, persist = true) {
			touched.set(recordId, Date.now());
			records = records.map((record) => (record.id === recordId ? change(record) : record));
			emit();
			if (persist) void push();
			else timer ??= setTimeout(() => void push(), WRITE_BACK_MS);
		},
	};
	const heartbeat = setInterval(() => void push(), HEARTBEAT_MS);
	try {
		await runRecord({ store, api: browserApi(csrfToken), signal: controller.signal, abort: () => controller.abort(), indices });
	} finally {
		clearInterval(heartbeat);
		await push();
		touched.set(recordId, Date.now());
		driving.delete(recordId);
	}
	return getRecord(recordId);
}

// A queue request the server refused because this tab lost a race (another tab runs it, the record
// changed elsewhere, or it is still running): refresh so the list shows the winner, then tell the
// caller in plain language with the original code kept for display.
const TRANSFER_RACE_MESSAGES: Record<string, string> = {
	TRANSFER_BUSY: 'Another tab is already running this transfer.',
	TRANSFER_CONFLICT: 'This transfer changed elsewhere. The list was refreshed — retry if needed.',
	TRANSFER_ACTIVE: 'Stop the running transfer first, then retry.',
};

async function friendlyTransferError(error: unknown): Promise<Error> {
	if (error instanceof FilesRequestError && error.code in TRANSFER_RACE_MESSAGES) {
		await refreshRecords().catch(() => undefined);
		const friendly = new Error(TRANSFER_RACE_MESSAGES[error.code]) as Error & { code?: string };
		friendly.code = error.code;
		return friendly;
	}
	throw error;
}

/**
 * Starts (or retries) the unfinished files of a record. With a server runner this only queues the batch and
 * resolves at once, since the server carries on whether or not this tab stays; otherwise it resolves when the
 * batch is finished.
 */
export async function runOperation(csrfToken: string, recordId: string, indices?: number[]): Promise<OperationRecord | undefined> {
	if (runner === 'server') {
		try {
			await transfersApi.run(csrfToken, recordId, indices);
		} catch (error) {
			throw await friendlyTransferError(error);
		}
		await refreshRecords();
		return undefined;
	}
	return drive(csrfToken, recordId, indices);
}

/** Retries every unfinished file of every record, one record after another. */
export async function retryAllRecords(csrfToken: string): Promise<void> {
	if (runner === 'server') {
		try {
			await transfersApi.retryAll(csrfToken);
		} catch (error) {
			throw await friendlyTransferError(error);
		}
		await refreshRecords();
		return;
	}
	for (const record of records.filter((candidate) => !candidate.active && candidate.files.some(retryable)).reverse()) {
		await drive(csrfToken, record.id);
	}
}
