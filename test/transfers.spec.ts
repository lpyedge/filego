import { env } from 'cloudflare:test';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
	ensureTestR2Provider,
	ownerSignIn,
	resetStorage,
	setupTestEnvironment,
	testFetch,
	TEST_ORIGIN,
	userBucket,
} from './utils/test-setup';
import { createTransferRunner } from '../src/worker/transfers/runner';
import type { TransferRunner } from '../src/worker/transfers/store';
import {
	DRIVER_LEASE_MS,
	MAX_FINISHED_RECORDS,
	getTransfer,
	getTransferWithEtag,
	putTransfer,
	pruneTransfers,
	listTransfers,
	type StoredTransfer,
} from '../src/worker/transfers/store';
import type { OperationFileRecord, OperationRecord } from '../src/shared/transfer-engine';
import { errorCode, errorDetail, queueRecord, runRecord, summarizeRecord } from '../src/shared/transfer-engine';

type Owner = Awaited<ReturnType<typeof ownerSignIn>>;
const mutable = env as unknown as { TRANSFER_RUNNER?: TransferRunner };

async function admin(owner: Owner, path: string, init: { method?: string; body?: unknown } = {}): Promise<Response> {
	const method = init.method ?? 'GET';
	const headers: Record<string, string> = { Origin: TEST_ORIGIN, Cookie: owner.cookie };
	if (method !== 'GET') {
		headers['X-FileGo-CSRF'] = owner.csrfToken;
		headers['Content-Type'] = 'application/json';
	}
	return testFetch(`${TEST_ORIGIN}${path}`, { method, headers, body: init.body === undefined ? undefined : JSON.stringify(init.body) });
}

const item = (name: string, from = 'src', to = 'dest'): Omit<OperationFileRecord, 'status'> => ({
	action: 'file',
	sourceStorageId: 'r2',
	destStorageId: 'r2',
	sourcePath: `${from}/${name}`,
	destPath: `${to}/${name}`,
	name,
});

const newRecord = (files: Array<Omit<OperationFileRecord, 'status'>>, kind: 'copy' | 'move' = 'copy') => ({
	kind,
	sourceStorageId: 'r2',
	destStorageId: 'r2',
	destDir: 'dest',
	name: null,
	overwrite: false,
	files,
});

async function create(owner: Owner, body: unknown): Promise<OperationRecord> {
	const response = await admin(owner, '/api/admin/transfers', { method: 'POST', body });
	expect(response.status).toBe(201);
	return ((await response.json()) as { record: OperationRecord }).record;
}

async function list(owner: Owner): Promise<{ records: OperationRecord[]; runner: string }> {
	const response = await admin(owner, '/api/admin/transfers');
	expect(response.status).toBe(200);
	return (await response.json()) as { records: OperationRecord[]; runner: string };
}

async function settled(owner: Owner, id: string): Promise<OperationRecord> {
	for (let attempt = 0; attempt < 100; attempt++) {
		const found = (await list(owner)).records.find((record) => record.id === id)!;
		if (!found.active) return found;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	throw new Error('transfer did not finish');
}

const seed = (path: string, content: string) =>
	userBucket().put(`mounts/r2/${path}`, content, { httpMetadata: { contentType: 'text/plain' } });
const exists = async (path: string) => (await userBucket().head(`mounts/r2/${path}`)) !== null;

describe('copy / move records on the server', () => {
	let owner: Owner;
	beforeEach(async () => {
		await resetStorage();
		await setupTestEnvironment();
		owner = await ownerSignIn();
		await ensureTestR2Provider(owner);
	});
	afterEach(() => {
		delete mutable.TRANSFER_RUNNER;
	});

	describe('storing and listing', () => {
		it('creates a waiting record for the owner and lists it newest first', async () => {
			const first = await create(owner, newRecord([item('a.txt')]));
			const second = await create(owner, newRecord([item('b.txt'), item('c.txt')], 'move'));
			expect(first.files[0]).toMatchObject({ status: 'pending', sourcePath: 'src/a.txt' });
			expect(first.files[0].id).toBeTruthy();
			const { records, runner } = await list(owner);
			expect(runner).toBe('browser');
			expect(records.map((record) => record.id)).toEqual([second.id, first.id]);
			expect(records[0].kind).toBe('move');
		});

		it('is for the signed-in owner only', async () => {
			const response = await testFetch(`${TEST_ORIGIN}/api/admin/transfers`, { headers: { Origin: TEST_ORIGIN } });
			expect(response.status).toBe(401);
			const write = await testFetch(`${TEST_ORIGIN}/api/admin/transfers`, {
				method: 'POST',
				headers: { Origin: TEST_ORIGIN, 'Content-Type': 'application/json' },
				body: JSON.stringify(newRecord([item('a.txt')])),
			});
			expect(write.status).toBe(401);
		});

		it('refuses a malformed record', async () => {
			for (const body of [
				{ ...newRecord([item('a.txt')]), kind: 'rename' },
				{ ...newRecord([item('a.txt')]), overwrite: 'yes' },
				newRecord([]),
				newRecord([{ ...item('a.txt'), sourcePath: '../etc/passwd' }]),
				newRecord([{ ...item('a.txt'), action: 'delete' as 'file' }]),
				newRecord([{ ...item('a.txt'), name: 'x'.repeat(300) }]),
			]) {
				const response = await admin(owner, '/api/admin/transfers', { method: 'POST', body });
				expect(response.status, JSON.stringify(body).slice(0, 80)).toBe(400);
				await response.text();
			}
		});

		it('removes a record, but not one that is running', async () => {
			const record = await create(owner, newRecord([item('a.txt')]));
			const bucket = env.R2_STORAGE as unknown as R2Bucket;
			const stored = (await getTransfer(bucket, record.id)) as StoredTransfer;
			await putTransfer(bucket, { ...stored, active: true, driver: { id: 'tab', at: Date.now() } });
			const refused = await admin(owner, `/api/admin/transfers/${record.id}`, { method: 'DELETE' });
			expect(refused.status).toBe(409);
			expect(((await refused.json()) as { code: string }).code).toBe('TRANSFER_ACTIVE');
			await putTransfer(bucket, { ...stored, active: false });
			expect((await admin(owner, `/api/admin/transfers/${record.id}`, { method: 'DELETE' })).status).toBe(200);
			expect((await list(owner)).records).toHaveLength(0);
		});

		it('clears only the records that finished without a failure', async () => {
			const done = await create(owner, newRecord([item('a.txt')]));
			const failed = await create(owner, newRecord([item('b.txt')]));
			const bucket = env.R2_STORAGE as unknown as R2Bucket;
			const write = async (id: string, status: OperationFileRecord['status']) => {
				const stored = (await getTransfer(bucket, id)) as StoredTransfer;
				await putTransfer(bucket, { ...stored, files: stored.files.map((file) => ({ ...file, status })) });
			};
			await write(done.id, 'done');
			await write(failed.id, 'failed');
			const response = await admin(owner, '/api/admin/transfers/clear-finished', { method: 'POST', body: {} });
			expect(((await response.json()) as { removed: number }).removed).toBe(1);
			expect((await list(owner)).records.map((record) => record.id)).toEqual([failed.id]);
		});

		it('keeps the history bounded by finished records only', async () => {
			const bucket = env.R2_STORAGE as unknown as R2Bucket;
			const base = await create(owner, newRecord([item('a.txt')]));
			const stored = (await getTransfer(bucket, base.id)) as StoredTransfer;
			for (let index = 0; index < MAX_FINISHED_RECORDS + 5; index++) {
				await putTransfer(bucket, {
					...stored,
					id: crypto.randomUUID(),
					createdAt: index + 1,
					files: stored.files.map((file) => ({ ...file, status: 'done' as const })),
				});
			}
			// The unfinished record is older than all of them and still survives the prune
			await pruneTransfers(bucket);
			const remaining = await listTransfers(bucket);
			expect(remaining.filter((record) => record.files.every((file) => file.status === 'done'))).toHaveLength(MAX_FINISHED_RECORDS);
			expect(remaining.some((record) => record.id === base.id)).toBe(true);
		});
	});

	describe('driven by the browser (no server runner)', () => {
		const driven = (record: OperationRecord, active: boolean, status: OperationFileRecord['status'] = 'running') => ({
			...record,
			active,
			files: record.files.map((file) => ({ ...file, status })),
		});
		const put = (id: string, record: unknown, driverId: string) =>
			admin(owner, `/api/admin/transfers/${id}`, { method: 'PUT', body: { record, driverId } });

		it('lets one browser write the record back and refuses a second one while the lease is fresh', async () => {
			const record = await create(owner, newRecord([item('a.txt')]));
			expect((await put(record.id, driven(record, true), 'tab-a')).status).toBe(200);
			const busy = await put(record.id, driven(record, true), 'tab-b');
			expect(busy.status).toBe(409);
			expect(((await busy.json()) as { code: string }).code).toBe('TRANSFER_BUSY');
			// The same tab keeps writing; finishing releases the lease for anyone
			expect((await put(record.id, driven(record, true), 'tab-a')).status).toBe(200);
			expect((await put(record.id, driven(record, false, 'done'), 'tab-a')).status).toBe(200);
			expect((await put(record.id, driven(record, true), 'tab-b')).status).toBe(200);
		});

		it('hands the record over once the driver has been silent past the lease', async () => {
			const record = await create(owner, newRecord([item('a.txt')]));
			expect((await put(record.id, driven(record, true), 'tab-a')).status).toBe(200);
			const bucket = env.R2_STORAGE as unknown as R2Bucket;
			const stored = (await getTransfer(bucket, record.id)) as StoredTransfer;
			await putTransfer(bucket, { ...stored, driver: { id: 'tab-a', at: Date.now() - DRIVER_LEASE_MS - 1000 } });
			expect((await put(record.id, driven(record, true), 'tab-b')).status).toBe(200);
		});

		it('shows a record whose browser vanished as interrupted: everything unfinished failed, ready for one retry', async () => {
			const record = await create(owner, newRecord([item('a.txt'), item('b.txt'), item('c.txt')]));
			const running = {
				...record,
				active: true,
				files: [
					{ ...record.files[0], status: 'done' as const },
					{ ...record.files[1], status: 'running' as const },
					{ ...record.files[2], status: 'pending' as const },
				],
			};
			expect((await put(record.id, running, 'tab-a')).status).toBe(200);
			const bucket = env.R2_STORAGE as unknown as R2Bucket;
			const stored = (await getTransfer(bucket, record.id)) as StoredTransfer;
			await putTransfer(bucket, { ...stored, driver: { id: 'tab-a', at: Date.now() - DRIVER_LEASE_MS - 1000 } });
			const shown = (await list(owner)).records[0];
			expect(shown.active).toBe(false);
			expect(shown.files.map((file) => [file.status, file.error])).toEqual([
				['done', undefined],
				['failed', 'TRANSFER_INTERRUPTED'],
				['failed', 'TRANSFER_INTERRUPTED'],
			]);
			// Persisted, not just presented
			expect(((await getTransfer(bucket, record.id)) as StoredTransfer).files[2].status).toBe('failed');
		});

		it('rejects a record for another id or an unknown one', async () => {
			const record = await create(owner, newRecord([item('a.txt')]));
			expect((await put(crypto.randomUUID(), driven(record, true), 'tab-a')).status).toBe(400);
			const stranger = { ...driven(record, true), id: crypto.randomUUID() };
			expect((await put(stranger.id, stranger, 'tab-a')).status).toBe(404);
		});

		it('has no server runner to start, stop or retry with', async () => {
			const record = await create(owner, newRecord([item('a.txt')]));
			for (const path of [
				`/api/admin/transfers/${record.id}/run`,
				`/api/admin/transfers/${record.id}/stop`,
				'/api/admin/transfers/retry-all',
			]) {
				const response = await admin(owner, path, { method: 'POST', body: {} });
				expect(response.status, path).toBe(422);
				expect(((await response.json()) as { code: string }).code).toBe('CAPABILITY_NOT_SUPPORTED');
			}
		});
	});

	describe('run by the server runner (Node)', () => {
		const useRunner = () => (mutable.TRANSFER_RUNNER = createTransferRunner(env as never));
		const run = (id: string, indices?: number[]) =>
			admin(owner, `/api/admin/transfers/${id}/run`, { method: 'POST', body: indices ? { indices } : {} });

		it('copies in the background and records the outcome, with no browser driving it', async () => {
			useRunner();
			await seed('src/a.txt', 'alpha');
			await seed('src/b.txt', 'beta');
			const record = await create(owner, newRecord([item('a.txt'), item('b.txt')]));
			const started = await run(record.id);
			expect(started.status).toBe(202);
			const finished = await settled(owner, record.id);
			expect(finished.files.map((file) => file.status)).toEqual(['done', 'done']);
			expect(await exists('dest/a.txt')).toBe(true);
			expect(await exists('dest/b.txt')).toBe(true);
			expect(await exists('src/a.txt')).toBe(true);
			expect((await list(owner)).runner).toBe('server');
		});

		it('moves: the source is gone once the copy is complete', async () => {
			useRunner();
			await seed('src/m.txt', 'move me');
			const record = await create(owner, newRecord([item('m.txt')], 'move'));
			await run(record.id);
			expect((await settled(owner, record.id)).files[0].status).toBe('done');
			expect(await exists('dest/m.txt')).toBe(true);
			expect(await exists('src/m.txt')).toBe(false);
		});

		it('records a failure, and retrying runs only what was left, redoing it for real', async () => {
			useRunner();
			await seed('src/ok.txt', 'fine');
			const record = await create(owner, newRecord([item('ok.txt'), item('late.txt')]));
			await run(record.id);
			const first = await settled(owner, record.id);
			expect(first.files.map((file) => file.status)).toEqual(['done', 'failed']);
			expect(first.files[1].error).toBeTruthy();
			// The missing source appears; one retry finishes the record
			await seed('src/late.txt', 'now here');
			await run(record.id);
			const second = await settled(owner, record.id);
			expect(second.files.map((file) => file.status)).toEqual(['done', 'done']);
			expect(await exists('dest/late.txt')).toBe(true);
		});

		it('retries every record that has unfinished files in one call', async () => {
			useRunner();
			const one = await create(owner, newRecord([item('x1.txt')]));
			const two = await create(owner, newRecord([item('x2.txt')]));
			await run(one.id);
			await settled(owner, one.id);
			await run(two.id);
			await settled(owner, two.id);
			await seed('src/x1.txt', '1');
			await seed('src/x2.txt', '2');
			const response = await admin(owner, '/api/admin/transfers/retry-all', { method: 'POST', body: {} });
			expect(((await response.json()) as { queued: number }).queued).toBe(2);
			for (const id of [one.id, two.id]) expect((await settled(owner, id)).files[0].status).toBe('done');
		});

		it('settles records left running by a restart as failed, never resuming them by itself', async () => {
			const runner = useRunner();
			const record = await create(owner, newRecord([item('a.txt'), item('b.txt')]));
			const bucket = env.R2_STORAGE as unknown as R2Bucket;
			const stored = (await getTransfer(bucket, record.id)) as StoredTransfer;
			await putTransfer(bucket, {
				...stored,
				active: true,
				files: [
					{ ...stored.files[0], status: 'running' },
					{ ...stored.files[1], status: 'pending' },
				],
			});
			await runner.reconcile();
			const after = (await list(owner)).records[0];
			expect(after.active).toBe(false);
			expect(after.files.map((file) => [file.status, file.error])).toEqual([
				['failed', 'TRANSFER_INTERRUPTED'],
				['failed', 'TRANSFER_INTERRUPTED'],
			]);
			expect(await exists('dest/a.txt')).toBe(false);
		});

		it('does not take over a record the browser is driving', async () => {
			useRunner();
			const record = await create(owner, newRecord([item('a.txt')]));
			const response = await admin(owner, `/api/admin/transfers/${record.id}`, {
				method: 'PUT',
				body: { record: { ...record, active: true }, driverId: 'tab' },
			});
			expect(response.status).toBe(409);
			expect(((await response.json()) as { code: string }).code).toBe('TRANSFER_SERVER_MANAGED');
		});
	});

	describe('transfer-record concurrency (P2)', () => {
		const drive = (id: string, record: unknown, driverId: string) =>
			admin(owner, `/api/admin/transfers/${id}`, { method: 'PUT', body: { record, driverId } });
		const running = (record: OperationRecord) => ({
			...record,
			active: true,
			files: record.files.map((file) => ({ ...file, status: 'running' as const })),
		});

		it('lets only one of two concurrent drivers win, the other gets 409', async () => {
			const record = await create(owner, newRecord([item('a.txt')]));
			const [first, second] = await Promise.all([drive(record.id, running(record), 'tab-a'), drive(record.id, running(record), 'tab-b')]);
			expect([first.status, second.status].sort((a, b) => a - b)).toEqual([200, 409]);
			const loser = first.status === 409 ? first : second;
			expect(['TRANSFER_BUSY', 'TRANSFER_CONFLICT']).toContain(((await loser.json()) as { code: string }).code);
		});

		it('rejects a stale compare-and-swap write with 409 TRANSFER_CONFLICT', async () => {
			const bucket = env.R2_STORAGE as unknown as R2Bucket;
			const record = await create(owner, newRecord([item('a.txt')]));
			const first = await getTransferWithEtag(bucket, record.id);
			expect(first.record).not.toBeNull();
			// A newer write moves the etag forward
			await putTransfer(bucket, { ...(first.record as StoredTransfer), name: 'newer' });
			await expect(putTransfer(bucket, first.record as StoredTransfer, { expectedEtag: first.etag })).rejects.toMatchObject({
				status: 409,
				code: 'TRANSFER_CONFLICT',
			});
			// A write presenting the fresh etag still succeeds
			const second = await getTransferWithEtag(bucket, record.id);
			await putTransfer(bucket, second.record as StoredTransfer, { expectedEtag: second.etag });
			expect(((await getTransfer(bucket, record.id)) as StoredTransfer).name).toBe('newer');
		});

		it.each(['updated', 'deleted'])('does not settle a stale snapshot after the record is %s', async (change) => {
			const record = await create(owner, newRecord([item('a.txt')]));
			const stale = {
				...running(record),
				driver: { id: 'tab-a', at: Date.now() - DRIVER_LEASE_MS - 1000 },
			};
			const progress = { ...stale, files: stale.files.map((file) => ({ ...file, copiedBytes: 42 })) };
			const storage = env.R2_STORAGE as unknown as R2Bucket;
			await putTransfer(storage, stale);
			const transferKey = `transfers/${record.id}.json`;
			let attemptedSettlement = false;
			const wrapped = new Proxy(storage, {
				get(target, prop) {
					if (prop === 'put') {
						return async (...args: Parameters<R2Bucket['put']>) => {
							if (args[0] === transferKey && !attemptedSettlement) {
								attemptedSettlement = true;
								// The history request has read the stale record and is about to write it.
								if (change === 'updated') expect((await drive(record.id, progress, 'tab-b')).status).toBe(200);
								else await target.delete(transferKey);
							}
							return target.put(...args);
						};
					}
					const value: unknown = Reflect.get(target, prop, target);
					return typeof value === 'function' ? value.bind(target) : value;
				},
			});
			(env as unknown as Record<string, unknown>).R2_STORAGE = wrapped;
			try {
				const { records } = await list(owner);
				expect(attemptedSettlement).toBe(true);
				const persisted = await getTransfer(storage, record.id);
				if (change === 'updated') {
					expect(records).toEqual([expect.objectContaining({ active: true, files: progress.files })]);
					expect(records[0]).not.toHaveProperty('driver');
					expect(persisted).toMatchObject({ active: true, driver: { id: 'tab-b' }, files: progress.files });
				} else {
					expect(records).toEqual([]);
					expect(persisted).toBeNull();
				}
			} finally {
				(env as unknown as Record<string, unknown>).R2_STORAGE = storage;
			}
		});

		it('lets an out-of-date tab re-drive a record after it was settled as interrupted', async () => {
			// Documented choice: re-drive after settle resurrects the record as running, so the tab
			// retries what the settle marked failed — instead of forcing the tab to refetch with a 409.
			const record = await create(owner, newRecord([item('a.txt')]));
			const held = running(record);
			expect((await drive(record.id, held, 'tab-a')).status).toBe(200);
			const bucket = env.R2_STORAGE as unknown as R2Bucket;
			const stored = (await getTransfer(bucket, record.id)) as StoredTransfer;
			await putTransfer(bucket, { ...stored, driver: { id: 'tab-a', at: Date.now() - DRIVER_LEASE_MS - 1000 } });
			expect((await list(owner)).records[0].active).toBe(false);
			expect((await drive(record.id, held, 'tab-a')).status).toBe(200);
			const revived = (await getTransfer(bucket, record.id)) as StoredTransfer;
			expect(revived.active).toBe(true);
			expect(revived.driver?.id).toBe('tab-a');
		});

		it('forces both drivers past the read before either write: one wins CAS, survivor intact', async () => {
			// True-parallel race, not a best-effort Promise.all: a barrier on the test bucket's
			// `get`/`put` holds the first conditional write until both drive requests have finished
			// their reads (initial fetch + CAS read-check), so both present the SAME etag.
			// On the old last-writer-wins code both writes would succeed ([200, 200]) because the
			// second blind overwrite never compares etags; on the CAS code the loser's
			// `onlyIf.etagMatches` (plus the read-check) rejects it with 409.
			const record = await create(owner, newRecord([item('a.txt')]));
			const storage = env.R2_STORAGE as unknown as R2Bucket;
			const transferKey = `transfers/${record.id}.json`;
			const rawGet = storage.get.bind(storage) as (...args: unknown[]) => Promise<unknown>;
			const rawPut = storage.put.bind(storage) as (...args: unknown[]) => Promise<unknown>;
			let transferReads = 0;
			let transferPuts = 0;
			const gatedGet = (async (...args: unknown[]) => {
				if (args[0] === transferKey) transferReads += 1;
				return rawGet(...args);
			}) as unknown as R2Bucket['get'];
			const gatedPut = (async (...args: unknown[]) => {
				if (args[0] !== transferKey) return rawPut(...args);
				transferPuts += 1;
				if (transferPuts === 1) {
					// Hold the first write until both drivers have read (2 initial gets + 2 CAS
					// read-check gets). Poll so the event loop stays free for the other request.
					const deadline = Date.now() + 2000;
					while (transferReads < 4 && Date.now() < deadline) {
						await new Promise((resolve) => setTimeout(resolve, 5));
					}
				}
				return rawPut(...args);
			}) as unknown as R2Bucket['put'];
			const wrapped = new Proxy(storage, {
				get(target, prop) {
					if (prop === 'get') return gatedGet;
					if (prop === 'put') return gatedPut;
					const value: unknown = Reflect.get(target, prop, target);
					return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
				},
			});
			(env as unknown as Record<string, unknown>).R2_STORAGE = wrapped;
			try {
				const payloadA = { ...running(record), name: 'drive-a' };
				const payloadB = { ...running(record), name: 'drive-b' };
				const [responseA, responseB] = await Promise.all([drive(record.id, payloadA, 'tab-a'), drive(record.id, payloadB, 'tab-b')]);
				expect([responseA.status, responseB.status].sort((a, b) => a - b)).toEqual([200, 409]);
				const winner = responseA.status === 200 ? { driverId: 'tab-a', name: 'drive-a' } : { driverId: 'tab-b', name: 'drive-b' };
				const loser = responseA.status === 409 ? responseA : responseB;
				expect(['TRANSFER_BUSY', 'TRANSFER_CONFLICT']).toContain(((await loser.json()) as { code: string }).code);
				// Survivor intact: exactly the winner's payload, driven by the winner, nothing mixed.
				const stored = (await getTransfer(storage, record.id)) as StoredTransfer;
				expect(stored.name).toBe(winner.name);
				expect(stored.active).toBe(true);
				expect(stored.driver?.id).toBe(winner.driverId);
				expect(stored.corrupt).not.toBe(true);
				expect(stored.files).toHaveLength(1);
				expect(stored.files[0].status).toBe('running');
			} finally {
				(env as unknown as Record<string, unknown>).R2_STORAGE = storage;
			}
		});
	});

	describe('error visibility (P4)', () => {
		it('surfaces a transfer record that no longer parses instead of dropping it', async () => {
			const bucket = env.R2_STORAGE as unknown as R2Bucket;
			const id = crypto.randomUUID();
			await bucket.put(`transfers/${id}.json`, '{not valid json', {
				httpMetadata: { contentType: 'application/json' },
			});
			const found = (await listTransfers(bucket)).find((record) => record.id === id);
			expect(found).toMatchObject({ id, files: [], active: false, corrupt: true });
			expect(await getTransfer(bucket, id)).toMatchObject({ id, corrupt: true, files: [] });
			expect((await getTransferWithEtag(bucket, id)).record).toMatchObject({ id, corrupt: true });
		});

		it('treats a corrupt record as failed so clear-finished leaves the evidence in place', async () => {
			const bucket = env.R2_STORAGE as unknown as R2Bucket;
			const id = crypto.randomUUID();
			await bucket.put(`transfers/${id}.json`, '{not valid json', {
				httpMetadata: { contentType: 'application/json' },
			});
			const found = (await listTransfers(bucket)).find((record) => record.id === id);
			expect(found).toMatchObject({ id, files: [], active: false, corrupt: true });
			// Visible as failed in history, never as done
			expect(summarizeRecord(found as StoredTransfer).status).toBe('failed');
			const response = await admin(owner, '/api/admin/transfers/clear-finished', { method: 'POST', body: {} });
			expect(((await response.json()) as { removed: number }).removed).toBe(0);
			expect((await list(owner)).records.some((record) => record.id === id)).toBe(true);
			expect(await getTransfer(bucket, id)).toMatchObject({ id, corrupt: true });
		});

		it('keeps the stable error code while storing truncated, redacted provider detail', async () => {
			const failure = Object.assign(new Error(`vessel reports QUOTA exceeded on bucket bravo; token=abc123 ${'x'.repeat(300)}`), {
				code: 'QUOTA_BYTES',
				status: 413,
			});
			expect(errorCode(failure)).toBe('QUOTA_BYTES');
			const detail = errorDetail(failure);
			expect(detail).toBeDefined();
			expect(detail!.length).toBeLessThanOrEqual(200);
			expect(detail).toContain('vessel reports QUOTA exceeded');
			expect(detail).not.toContain('abc123');
			expect(detail).toContain('[redacted]');
			// Nothing beyond the code itself: no redundant detail stored
			expect(errorDetail(Object.assign(new Error('TRANSFER_STOPPED'), { name: 'AbortError' }))).toBeUndefined();
			expect(errorDetail(new Error('whatever'))).toBe('whatever');
			expect(errorDetail(null)).toBeUndefined();
		});

		it('runRecord stores both the stable code and the provider detail on a failed file', async () => {
			let record: OperationRecord = {
				id: crypto.randomUUID(),
				kind: 'copy',
				createdAt: Date.now(),
				sourceStorageId: 'r2',
				destStorageId: 'r2',
				destDir: 'dest',
				name: null,
				overwrite: true,
				files: [
					{
						id: 'f1',
						action: 'file',
						sourceStorageId: 'r2',
						sourcePath: 'src/a.txt',
						name: 'a.txt',
						destStorageId: 'r2',
						destPath: 'dest/a.txt',
						status: 'pending',
					},
				],
			};
			const store = {
				get: () => record,
				change: (change: (current: OperationRecord) => OperationRecord) => {
					record = change(record);
				},
			};
			const providerMessage = `provider QUOTA_BYTES on bucket bravo ${'y'.repeat(300)}`;
			const api = {
				stat: async () => null,
				list: async () => ({ entries: [], cursor: null }),
				mkdir: async () => {},
				removeEmptyDirectory: async () => {},
				step: async () => {
					throw Object.assign(new Error(providerMessage), { code: 'QUOTA_BYTES', status: 413 });
				},
			};
			await runRecord({ store, api, signal: new AbortController().signal, abort: () => {} });
			expect(record.active).toBe(false);
			expect(record.files[0].status).toBe('failed');
			expect(record.files[0].error).toBe('QUOTA_BYTES');
			expect(record.files[0].detail).toBeDefined();
			expect(record.files[0].detail!.length).toBeLessThanOrEqual(200);
			// Retrying clears the previous detail along with the error
			expect(queueRecord(record).files[0].detail).toBeUndefined();
			expect(queueRecord(record).files[0].error).toBeUndefined();
		});
	});
});
