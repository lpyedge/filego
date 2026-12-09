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
	putTransfer,
	pruneTransfers,
	listTransfers,
	type StoredTransfer,
} from '../src/worker/transfers/store';
import type { OperationFileRecord, OperationRecord } from '../src/shared/transfer-engine';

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
});
