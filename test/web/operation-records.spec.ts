import { describe, it, expect, vi, afterEach } from 'vitest';
import {
	appendRecord,
	clearFinishedRecords,
	getRecordsSnapshot,
	getRunnerMode,
	isDrivingTransfer,
	refreshRecords,
	removeRecord,
	resetOperationRecords,
	retryAllRecords,
	runOperation,
	subscribeRecords,
	summarizeRecord,
	type OperationFileRecord,
	type OperationRecord,
} from '../../src/web/shared/lib/operation-records';

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	resetOperationRecords();
});

const file = (name: string, status: OperationFileRecord['status'], extra: Partial<OperationFileRecord> = {}): OperationFileRecord => ({
	id: `id-${name}`,
	action: 'file',
	sourceStorageId: 'r2',
	destStorageId: 'r2b',
	sourcePath: `src/${name}`,
	destPath: `dest/${name}`,
	name,
	status,
	...extra,
});

function record(id: string, files: OperationFileRecord[], extra: Partial<OperationRecord> = {}): OperationRecord {
	return {
		id,
		kind: 'copy',
		createdAt: Date.now(),
		sourceStorageId: 'r2',
		destStorageId: 'r2b',
		destDir: 'dest',
		name: null,
		overwrite: false,
		files,
		...extra,
	};
}

interface Call {
	method: string;
	url: string;
	body?: Record<string, unknown>;
}
// A tiny fake server: answers by method + path from `routes`, remembers every call
function fakeServer(routes: Record<string, (call: Call) => unknown>) {
	const calls: Call[] = [];
	vi.stubGlobal(
		'fetch',
		vi.fn(async (url: string, init?: RequestInit) => {
			const call: Call = { method: init?.method ?? 'GET', url, body: init?.body ? JSON.parse(String(init.body)) : undefined };
			calls.push(call);
			const handler = routes[`${call.method} ${url}`] ?? routes[`${call.method} *`];
			if (!handler) return new Response(JSON.stringify({ code: 'NOT_FOUND' }), { status: 404 });
			const result = handler(call);
			return result instanceof Response ? result : Response.json(result);
		}),
	);
	return calls;
}

describe('operation records (server-kept)', () => {
	it('summarizes done, partial and failed records', () => {
		const sum = (files: OperationFileRecord[]) => summarizeRecord(record('x', files)).status;
		expect(sum([file('a', 'done'), file('b', 'done')])).toBe('done');
		expect(sum([file('a', 'done'), file('b', 'failed')])).toBe('partial');
		expect(sum([file('a', 'failed')])).toBe('failed');
		expect(sum([file('a', 'skipped')])).toBe('failed');
		expect(sum([file('a', 'running')])).toBe('running');
		expect(summarizeRecord(record('x', [file('a', 'done'), file('b', 'failed'), file('c', 'skipped')]))).toMatchObject({
			total: 3,
			done: 1,
			failed: 1,
			skipped: 1,
		});
	});

	it('loads the history and the runner mode from the server and tells subscribers', async () => {
		fakeServer({ 'GET /api/admin/transfers': () => ({ records: [record('r1', [file('a', 'failed')])], runner: 'server' }) });
		let notified = 0;
		const stop = subscribeRecords(() => {
			notified += 1;
		});
		await refreshRecords();
		expect(getRecordsSnapshot().map((r) => r.id)).toEqual(['r1']);
		expect(getRunnerMode()).toBe('server');
		expect(notified).toBe(1);
		stop();
	});

	it('creates a record on the server and shows it first', async () => {
		const calls = fakeServer({ 'POST /api/admin/transfers': () => ({ record: record('new', [file('a', 'pending')]) }) });
		resetOperationRecords([record('old', [file('o', 'done')])]);
		const created = await appendRecord('csrf', {
			kind: 'copy',
			sourceStorageId: 'r2',
			destStorageId: 'r2b',
			destDir: 'dest',
			name: null,
			overwrite: false,
			files: [],
		});
		expect(created.id).toBe('new');
		expect(getRecordsSnapshot().map((r) => r.id)).toEqual(['new', 'old']);
		expect(calls[0]).toMatchObject({ method: 'POST', url: '/api/admin/transfers' });
	});

	it('removes a record on the server, and clears finished ones by asking the server', async () => {
		const calls = fakeServer({
			'DELETE *': () => ({ deleted: true }),
			'POST /api/admin/transfers/clear-finished': () => ({ removed: 1 }),
			'GET /api/admin/transfers': () => ({ records: [record('keep', [file('a', 'failed')])], runner: 'server' }),
		});
		resetOperationRecords([record('gone', [file('a', 'done')]), record('keep', [file('a', 'failed')])]);
		await removeRecord('csrf', 'gone');
		expect(calls[0]).toMatchObject({ method: 'DELETE', url: '/api/admin/transfers/gone' });
		expect(getRecordsSnapshot().map((r) => r.id)).toEqual(['keep']);
		await clearFinishedRecords('csrf');
		expect(calls.some((call) => call.url === '/api/admin/transfers/clear-finished')).toBe(true);
	});

	it('with a server runner, starting and retrying only queue the batch and return at once', async () => {
		const calls = fakeServer({
			'GET /api/admin/transfers': () => ({ records: [], runner: 'server' }),
			'POST *': () => ({ queued: true }),
		});
		await refreshRecords();
		expect(await runOperation('csrf', 'abc', [1])).toBeUndefined();
		expect(calls.find((call) => call.url === '/api/admin/transfers/abc/run')?.body).toEqual({ indices: [1] });
		await retryAllRecords('csrf');
		expect(calls.some((call) => call.url === '/api/admin/transfers/retry-all')).toBe(true);
		expect(isDrivingTransfer()).toBe(false);
	});

	it('without a server runner, this tab runs the engine and writes the record back after each change', async () => {
		const stored: OperationRecord[] = [];
		const calls = fakeServer({
			'GET /api/admin/transfers': () => ({ records: [record('r1', [file('a.txt', 'pending')])], runner: 'browser' }),
			'GET *': () => ({ entries: [], cursor: null }),
			'POST /api/admin/files/copy': () => ({ operationId: 'op', state: 'done', copiedBytes: 4, size: 4, error: null }),
			'PUT *': (call) => {
				stored.push((call.body as { record: OperationRecord }).record);
				return { saved: true };
			},
		});
		await refreshRecords();
		expect(getRunnerMode()).toBe('browser');
		const running = runOperation('csrf', 'r1');
		// While it runs, leaving the page would interrupt it
		expect(isDrivingTransfer()).toBe(true);
		const settled = await running;
		expect(isDrivingTransfer()).toBe(false);
		expect(settled && summarizeRecord(settled).status).toBe('done');
		expect(calls.some((call) => call.method === 'POST' && call.url === '/api/admin/files/copy')).toBe(true);
		// The last write-back carries the finished record, with the lease released
		expect(stored.at(-1) && summarizeRecord(stored.at(-1)!).status).toBe('done');
		expect(stored.at(-1)?.active).toBe(false);
	});

	it('stops driving and refreshes when another tab wins the record (409 TRANSFER_CONFLICT)', async () => {
		const calls = fakeServer({
			'GET /api/admin/transfers': () => ({
				records: [record('r1', [file('a.txt', 'pending'), file('b.txt', 'pending')])],
				runner: 'browser',
			}),
			'GET *': () => ({ entries: [], cursor: null }),
			'POST /api/admin/files/copy': () => ({ operationId: 'op', state: 'done', copiedBytes: 4, size: 4, error: null }),
			'PUT *': () => new Response(JSON.stringify({ code: 'TRANSFER_CONFLICT', error: 'changed elsewhere' }), { status: 409 }),
		});
		await refreshRecords();
		await runOperation('csrf', 'r1');
		const settled = getRecordsSnapshot().find((candidate) => candidate.id === 'r1');
		// The loser stops instead of fighting: nothing is silently marked done, unfinished files stay retryable
		expect(settled?.files.every((item) => item.status !== 'done')).toBe(true);
		expect(settled?.files.some((item) => item.status === 'skipped')).toBe(true);
		// The abort triggered a refresh, so the winner's record replaces the stale local copy
		expect(calls.filter((call) => call.method === 'GET' && call.url === '/api/admin/transfers').length).toBeGreaterThan(1);
		expect(isDrivingTransfer()).toBe(false);
	});
});
