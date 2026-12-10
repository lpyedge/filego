import { ApiError } from '../errors';
import { resolveDriver } from '../drivers/resolve';
import { validatePath } from '../files/paths';
import { transferFile as transferStep } from '../files/transfer';
import type { Env } from '../types';
import {
	errorCode,
	interruptRecord,
	queueRecord,
	runRecord,
	type OperationRecord,
	type RecordStore,
	type TransferApi,
} from '../../shared/transfer-engine';
import { getTransfer, listTransfers, putTransfer, type StoredTransfer, type TransferRunner } from './store';

// In-process access to storage: the same driver calls the owner-authenticated routes make, minus the HTTP hop
function serverApi(env: Env): TransferApi {
	return {
		async stat(storageId, path) {
			const { driver } = await resolveDriver(env, storageId);
			return driver.stat(validatePath(path));
		},
		async list(storageId, path, cursor) {
			const { driver } = await resolveDriver(env, storageId);
			const page = await driver.list(validatePath(path, { allowRoot: true }), cursor);
			return { entries: page.entries, cursor: page.cursor ?? null };
		},
		async mkdir(storageId, path) {
			const { driver } = await resolveDriver(env, storageId);
			await driver.mkdir(validatePath(path));
		},
		async removeEmptyDirectory(storageId, directory) {
			const { driver } = await resolveDriver(env, storageId);
			const path = validatePath(directory.path);
			const current = await driver.stat(path);
			if (!current) return;
			if (current.kind !== 'directory') throw new ApiError(409, 'PATH_CONFLICT', 'Entry kind changed');
			await driver.delete(path, { recursive: false });
		},
		async step(request) {
			return transferStep(env, {
				kind: request.kind,
				storageId: request.storageId,
				targetStorageId: request.targetStorageId,
				source: validatePath(request.source),
				target: validatePath(request.target),
				expectedVersion: request.expectedVersion,
				cursor: request.cursor,
				abort: request.abort === true,
				overwrite: request.overwrite === true,
				operationId: request.operationId ?? crypto.randomUUID(),
			});
		},
	};
}

const PROGRESS_FLUSH_MS = 1000;

export function createTransferRunner(env: Env): TransferRunner {
	const api = serverApi(env);
	const queue: Array<{ id: string; indices?: number[] }> = [];
	const live = new Map<string, OperationRecord>();
	const controllers = new Map<string, AbortController>();
	let draining = false;

	const save = (record: OperationRecord) => putTransfer(env.R2_STORAGE, record as StoredTransfer);

	// The record the engine works on lives in memory; writes are coalesced into one at a time, and byte progress
	// is flushed at most once a second while state changes are written at once
	const storeFor = (id: string, initial: OperationRecord): { store: RecordStore; flush: () => Promise<void> } => {
		live.set(id, initial);
		let writing: Promise<void> | null = null;
		let dirty = false;
		let timer: ReturnType<typeof setTimeout> | null = null;
		const write = (): Promise<void> => {
			if (timer) {
				clearTimeout(timer);
				timer = null;
			}
			if (writing) {
				dirty = true;
				return writing;
			}
			writing = (async () => {
				try {
					do {
						dirty = false;
						try {
							await save(live.get(id)!);
						} catch (error) {
							// Never swallow persistence failures: log them and stay dirty so the next
							// change/flush retries. Reads (snapshot/GET) keep serving the in-memory record meanwhile.
							console.error('Transfer runner failed to persist record:', error);
							dirty = true;
							break;
						}
					} while (dirty);
				} finally {
					writing = null;
				}
			})();
			return writing;
		};
		return {
			store: {
				get: () => live.get(id),
				change(change, persist = true) {
					live.set(id, change(live.get(id)!));
					if (persist) void write();
					else if (!timer) timer = setTimeout(() => void write(), PROGRESS_FLUSH_MS);
				},
			},
			flush: write,
		};
	};

	const run = async (id: string, indices?: number[]) => {
		const stored = await getTransfer(env.R2_STORAGE, id);
		if (!stored) return;
		const controller = new AbortController();
		controllers.set(id, controller);
		const { store, flush } = storeFor(id, queueRecord(stored, indices));
		try {
			await runRecord({ store, api, signal: controller.signal, abort: () => controller.abort(), indices });
		} catch (error) {
			// The engine records each file's own failure; anything escaping it still must not strand the record as running
			console.error('Transfer runner failed:', errorCode(error));
			store.change((record) => interruptRecord(record));
		} finally {
			await flush();
			controllers.delete(id);
			live.delete(id);
		}
	};

	const drain = async () => {
		if (draining) return;
		draining = true;
		try {
			for (let next = queue.shift(); next; next = queue.shift()) await run(next.id, next.indices);
		} finally {
			draining = false;
		}
	};

	return {
		async enqueue(recordId, indices) {
			if (live.has(recordId) || queue.some((item) => item.id === recordId)) return false;
			const stored = await getTransfer(env.R2_STORAGE, recordId);
			if (!stored) return false;
			// Show it waiting right away; the engine takes over when its turn comes
			const waiting = queueRecord(stored, indices);
			live.set(recordId, waiting);
			await save(waiting);
			queue.push({ id: recordId, indices });
			void drain();
			return true;
		},
		async stop(recordId) {
			const controller = controllers.get(recordId);
			if (controller) {
				controller.abort();
				return;
			}
			const at = queue.findIndex((item) => item.id === recordId);
			if (at < 0) return;
			queue.splice(at, 1);
			const waiting = live.get(recordId);
			live.delete(recordId);
			if (waiting) {
				const stopped = {
					...waiting,
					active: false,
					files: waiting.files.map((file) =>
						file.status === 'pending' ? { ...file, status: 'skipped' as const, error: 'TRANSFER_STOPPED' } : file,
					),
				};
				await save(stopped);
			}
		},
		isActive: (recordId) => live.has(recordId),
		snapshot: (recordId) => live.get(recordId),
		async reconcile() {
			for (const record of await listTransfers(env.R2_STORAGE)) {
				if (record.active || record.files.some((file) => file.status === 'running' || file.status === 'pending')) {
					await save(interruptRecord(record));
				}
			}
		},
	};
}
