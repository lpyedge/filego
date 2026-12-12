import { requireOwner } from '../auth/sessions';
import { ApiError } from '../errors';
import { json, readJson } from '../http';
import type { Env } from '../types';
import { getCurrentTimestamp } from '../utils';
import { retryable, summarizeRecord, type OperationRecord } from '../../shared/transfer-engine';
import {
	DRIVER_LEASE_MS,
	deleteTransfer,
	getTransfer,
	getTransferWithEtag,
	listTransfersWithEtags,
	parseDrivenTransfer,
	parseNewTransfer,
	pruneTransfers,
	putTransfer,
	requireTransferId,
	settleIfAbandoned,
	type StoredTransfer,
} from './store';

// Copy / move history, in the control plane: every browser sees the same records.
// With a server runner (Node) the server executes batches; without one (Workers) the browser drives the engine
// and writes its record back under a lease. Either way, GET tells which one applies.
const NO_STORE = { 'Cache-Control': 'no-store' };
const MAX_DRIVEN_BYTES = 8 * 1024 * 1024;

function noRunner(): ApiError {
	return new ApiError(422, 'CAPABILITY_NOT_SUPPORTED', 'This deployment cannot run transfers on the server');
}

// A record that claims to be running with nobody driving it is settled as interrupted
async function currentRecords(env: Env): Promise<OperationRecord[]> {
	const now = getCurrentTimestamp() * 1000;
	const runner = env.TRANSFER_RUNNER;
	const records: OperationRecord[] = [];
	for (const { record: stored, etag } of await listTransfersWithEtags(env.R2_STORAGE)) {
		const alive = runner ? runner.isActive(stored.id) : !!stored.driver && now - stored.driver.at < DRIVER_LEASE_MS;
		const live = runner?.snapshot(stored.id);
		const settled = live ?? (etag === null ? stored : settleIfAbandoned(stored, alive));
		let current: StoredTransfer | null = settled;
		if (!live && settled !== stored && etag !== null) {
			try {
				await putTransfer(env.R2_STORAGE, settled, { expectedEtag: etag });
			} catch (error) {
				if (!(error instanceof ApiError) || error.code !== 'TRANSFER_CONFLICT') throw error;
				current = await getTransfer(env.R2_STORAGE, stored.id);
			}
		}
		if (!current) continue;
		const { driver: _driver, ...record } = current;
		void _driver;
		records.push(record);
	}
	return records;
}

// GET /api/admin/transfers
export async function handleListTransfers(request: Request, env: Env): Promise<Response> {
	await requireOwner(request, env.R2_STORAGE, env.JWT_SECRET, { mutating: false });
	return json({ records: await currentRecords(env), runner: env.TRANSFER_RUNNER ? 'server' : 'browser' }, 200, NO_STORE);
}

// POST /api/admin/transfers {kind, sourceStorageId, destStorageId, destDir, name, overwrite, files} - creates a waiting record
export async function handleCreateTransfer(request: Request, env: Env): Promise<Response> {
	await requireOwner(request, env.R2_STORAGE, env.JWT_SECRET, { mutating: true });
	const record = parseNewTransfer(await readJson<unknown>(request, MAX_DRIVEN_BYTES), Date.now());
	await putTransfer(env.R2_STORAGE, record);
	await pruneTransfers(env.R2_STORAGE);
	return json({ record }, 201, NO_STORE);
}

// PUT /api/admin/transfers/:id {record, driverId} - the browser driving a record (no server runner) writes it back
export async function handleDriveTransfer(request: Request, env: Env, id: string): Promise<Response> {
	await requireOwner(request, env.R2_STORAGE, env.JWT_SECRET, { mutating: true });
	if (env.TRANSFER_RUNNER) throw new ApiError(409, 'TRANSFER_SERVER_MANAGED', 'The server runs this transfer');
	const body = await readJson<{ record?: unknown; driverId?: unknown }>(request, MAX_DRIVEN_BYTES);
	if (typeof body.driverId !== 'string' || body.driverId.length === 0 || body.driverId.length > 64) {
		throw new ApiError(400, 'INVALID_REQUEST', 'A driver id is required');
	}
	const record = parseDrivenTransfer(body.record);
	if (record.id !== requireTransferId(id)) throw new ApiError(400, 'INVALID_REQUEST', 'Transfer id mismatch');
	const { record: existing, etag } = await getTransferWithEtag(env.R2_STORAGE, record.id);
	if (!existing) throw new ApiError(404, 'TRANSFER_NOT_FOUND', 'No such transfer');
	const now = getCurrentTimestamp() * 1000;
	// Two tabs must never drive one record at once: the driver id is a fencing token, honored while its lease is fresh
	if (existing.driver && existing.driver.id !== body.driverId && now - existing.driver.at < DRIVER_LEASE_MS) {
		throw new ApiError(409, 'TRANSFER_BUSY', 'Another browser is running this transfer');
	}
	const stored: StoredTransfer = { ...record, ...(record.active ? { driver: { id: body.driverId, at: now } } : {}) };
	// Compare-and-swap on the etag just read: a concurrent writer that landed in between loses here
	// instead of this write silently overwriting it last-writer-wins.
	try {
		await putTransfer(env.R2_STORAGE, stored, { expectedEtag: etag ?? undefined });
	} catch (error) {
		if (error instanceof ApiError && error.status === 409) {
			const fresh = await getTransfer(env.R2_STORAGE, record.id);
			if (fresh?.driver && fresh.driver.id !== body.driverId && getCurrentTimestamp() * 1000 - fresh.driver.at < DRIVER_LEASE_MS) {
				throw new ApiError(409, 'TRANSFER_BUSY', 'Another browser is running this transfer');
			}
			throw new ApiError(409, 'TRANSFER_CONFLICT', 'Transfer changed, fetch the latest record and retry');
		}
		throw error;
	}
	await pruneTransfers(env.R2_STORAGE);
	return json({ saved: true }, 200, NO_STORE);
}

// DELETE /api/admin/transfers/:id
export async function handleDeleteTransfer(request: Request, env: Env, id: string): Promise<Response> {
	await requireOwner(request, env.R2_STORAGE, env.JWT_SECRET, { mutating: true });
	const recordId = requireTransferId(id);
	const found = (await currentRecords(env)).find((record) => record.id === recordId);
	if (found?.active) throw new ApiError(409, 'TRANSFER_ACTIVE', 'Stop the transfer before removing it');
	await deleteTransfer(env.R2_STORAGE, recordId);
	return json({ deleted: true }, 200, NO_STORE);
}

// POST /api/admin/transfers/clear-finished - removes every record that completed without a failure or a skip
export async function handleClearFinishedTransfers(request: Request, env: Env): Promise<Response> {
	await requireOwner(request, env.R2_STORAGE, env.JWT_SECRET, { mutating: true });
	let removed = 0;
	for (const record of await currentRecords(env)) {
		if (summarizeRecord(record).status === 'done') {
			await deleteTransfer(env.R2_STORAGE, record.id);
			removed++;
		}
	}
	return json({ removed }, 200, NO_STORE);
}

// POST /api/admin/transfers/:id/run {indices?} - the server runner queues the unfinished files of a record
export async function handleRunTransfer(request: Request, env: Env, id: string): Promise<Response> {
	await requireOwner(request, env.R2_STORAGE, env.JWT_SECRET, { mutating: true });
	if (!env.TRANSFER_RUNNER) throw noRunner();
	const recordId = requireTransferId(id);
	const body = await readJson<{ indices?: unknown }>(request);
	if (
		body.indices !== undefined &&
		(!Array.isArray(body.indices) || !body.indices.every((index) => Number.isInteger(index) && index >= 0))
	) {
		throw new ApiError(400, 'INVALID_REQUEST', 'Invalid file indices');
	}
	if (body.indices !== undefined) {
		const existing = await getTransfer(env.R2_STORAGE, recordId);
		if (!existing) throw new ApiError(404, 'TRANSFER_NOT_FOUND', 'No such transfer');
		if ((body.indices as number[]).some((index) => index >= existing.files.length)) {
			throw new ApiError(400, 'INVALID_REQUEST', 'Invalid file indices');
		}
		if ((body.indices as number[]).length === 0) {
			throw new ApiError(400, 'INVALID_REQUEST', 'Invalid file indices');
		}
	}
	const queued = await env.TRANSFER_RUNNER.enqueue(recordId, body.indices as number[] | undefined);
	return json({ queued }, 202, NO_STORE);
}

// POST /api/admin/transfers/retry-all - queues every record that has failed or skipped files, one after another
export async function handleRetryAllTransfers(request: Request, env: Env): Promise<Response> {
	await requireOwner(request, env.R2_STORAGE, env.JWT_SECRET, { mutating: true });
	if (!env.TRANSFER_RUNNER) throw noRunner();
	let queued = 0;
	// Oldest first, so the history keeps the order the user started things in
	for (const record of (await currentRecords(env)).reverse()) {
		if (!record.active && record.files.some(retryable) && (await env.TRANSFER_RUNNER.enqueue(record.id))) queued++;
	}
	return json({ queued }, 202, NO_STORE);
}

// POST /api/admin/transfers/:id/stop
export async function handleStopTransfer(request: Request, env: Env, id: string): Promise<Response> {
	await requireOwner(request, env.R2_STORAGE, env.JWT_SECRET, { mutating: true });
	if (!env.TRANSFER_RUNNER) throw noRunner();
	await env.TRANSFER_RUNNER.stop(requireTransferId(id));
	return json({ stopped: true }, 202, NO_STORE);
}
