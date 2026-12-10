import { describe, it, expect, vi } from 'vitest';
import {
	expandDirectory,
	interruptRecord,
	queueRecord,
	rootItems,
	runRecord,
	summarizeRecord,
	transferFile,
	type EngineEntry,
	type OperationRecord,
	type RecordStore,
	type TransferApi,
	type TransferStepRequest,
} from '../../src/shared/transfer-engine';

// The one copy / move engine, driven by an in-memory storage and record, exactly as the browser and the Node runner drive it

function memoryStore(record: OperationRecord): RecordStore & { record: () => OperationRecord } {
	let current = record;
	return {
		get: () => current,
		change: (change) => {
			current = change(current);
		},
		record: () => current,
	};
}

function recordOf(overrides: Partial<OperationRecord> & { files: OperationRecord['files'] }): OperationRecord {
	return {
		id: 'r1',
		kind: 'copy',
		createdAt: 1,
		sourceStorageId: 'a',
		destStorageId: 'b',
		destDir: 'dest',
		name: null,
		overwrite: false,
		...overrides,
	};
}

const file = (name: string, extra: Partial<OperationRecord['files'][number]> = {}): OperationRecord['files'][number] => ({
	id: `id-${name}`,
	action: 'file',
	sourceStorageId: 'a',
	destStorageId: 'b',
	sourcePath: `src/${name}`,
	destPath: `dest/${name}`,
	name,
	size: 10,
	status: 'pending',
	...extra,
});

interface Fake {
	api: TransferApi;
	steps: TransferStepRequest[];
	made: string[];
	removed: string[];
}
function fakeApi(
	options: { existing?: Record<string, EngineEntry['kind']>; tree?: Record<string, EngineEntry[]>; fail?: Record<string, unknown> } = {},
): Fake {
	const steps: TransferStepRequest[] = [];
	const made: string[] = [];
	const removed: string[] = [];
	const existing = { ...options.existing };
	const entry = (path: string, kind: EngineEntry['kind']): EngineEntry => ({ path, name: path.split('/').pop()!, kind });
	const api: TransferApi = {
		stat: async (storageId, path) => (existing[`${storageId}:${path}`] ? entry(path, existing[`${storageId}:${path}`]) : null),
		list: async (_storageId, path) => ({ entries: options.tree?.[path] ?? [], cursor: null }),
		mkdir: async (storageId, path) => {
			made.push(`${storageId}:${path}`);
			existing[`${storageId}:${path}`] = 'directory';
		},
		removeEmptyDirectory: async (_storageId, directory) => {
			removed.push(directory.path);
		},
		step: async (request) => {
			steps.push(request);
			if (options.fail?.[request.source]) throw options.fail[request.source];
			existing[`${request.targetStorageId}:${request.target}`] = 'file';
			return { operationId: 'op', state: 'done', copiedBytes: 10, size: 10, error: null };
		},
	};
	return { api, steps, made, removed };
}

const run = (store: RecordStore, api: TransferApi, extra: { signal?: AbortSignal; indices?: number[] } = {}) => {
	const controller = new AbortController();
	return runRecord({ store, api, signal: extra.signal ?? controller.signal, abort: () => controller.abort(), indices: extra.indices });
};

describe('transfer engine: one file', () => {
	it('follows every signed continuation until the transfer is done', async () => {
		const states = ['continue', 'continue', 'done'];
		const calls: TransferStepRequest[] = [];
		const api = {
			step: async (request: TransferStepRequest) => {
				calls.push(request);
				const state = states[calls.length - 1];
				return {
					operationId: 'op',
					state,
					copiedBytes: 0,
					size: 1,
					error: null,
					...(state === 'continue' ? { cursor: `c${calls.length}` } : {}),
				};
			},
		} as unknown as TransferApi;
		await transferFile(api, 'copy', { storageId: 'a', path: 'x', name: 'x' }, { storageId: 'b', path: 'y' }, false);
		expect(calls).toHaveLength(3);
		expect(calls[1]).toMatchObject({ operationId: 'op', cursor: 'c1' });
		expect(calls[2]).toMatchObject({ cursor: 'c2' });
	});

	it('reports a failed operation as an error carrying its code', async () => {
		const api = {
			step: async () => ({ operationId: 'op', state: 'failed', copiedBytes: 0, size: 1, error: 'PATH_CONFLICT' }),
		} as unknown as TransferApi;
		await expect(
			transferFile(api, 'copy', { storageId: 'a', path: 'x', name: 'x' }, { storageId: 'b', path: 'y' }, false),
		).rejects.toMatchObject({
			code: 'PATH_CONFLICT',
		});
	});

	it('treats a transfer onto the very same path as a no-op, before anything is touched', async () => {
		const step = vi.fn();
		await transferFile(
			{ step } as unknown as TransferApi,
			'move',
			{ storageId: 'a', path: 'x', name: 'x' },
			{ storageId: 'a', path: 'x' },
			true,
		);
		expect(step).not.toHaveBeenCalled();
	});

	it('never aborts a move that is already deleting its source, and stops between requests', async () => {
		const controller = new AbortController();
		const calls: TransferStepRequest[] = [];
		const api = {
			step: async (request: TransferStepRequest) => {
				calls.push(request);
				controller.abort();
				return { operationId: 'op', state: 'continue', cursor: 'c', stage: 'delete' as const, copiedBytes: 1, size: 1, error: null };
			},
		} as unknown as TransferApi;
		await expect(
			transferFile(api, 'move', { storageId: 'a', path: 'x', name: 'x' }, { storageId: 'b', path: 'y' }, false, {
				signal: controller.signal,
			}),
		).rejects.toMatchObject({ name: 'AbortError' });
		expect(calls).toHaveLength(1);
		expect(calls.some((call) => call.abort)).toBe(false);
	});
});

describe('transfer engine: a record', () => {
	it('copies every file and settles the record as done', async () => {
		const store = memoryStore(recordOf({ files: [file('a.txt'), file('b.txt')] }));
		const fake = fakeApi();
		await run(store, fake.api);
		const settled = store.record();
		expect(summarizeRecord(settled).status).toBe('done');
		expect(settled.active).toBe(false);
		expect(fake.steps.map((step) => step.target)).toEqual(['dest/a.txt', 'dest/b.txt']);
	});

	it('records a failure with its code, and a later retry finishes only what was left', async () => {
		const store = memoryStore(recordOf({ files: [file('ok.txt'), file('bad.txt')] }));
		await run(store, fakeApi({ fail: { 'src/bad.txt': Object.assign(new Error('x'), { code: 'STORAGE_UNAVAILABLE', status: 503 }) } }).api);
		expect(store.record().files.map((f) => [f.name, f.status, f.error])).toEqual([
			['ok.txt', 'done', undefined],
			['bad.txt', 'failed', 'STORAGE_UNAVAILABLE'],
		]);
		expect(summarizeRecord(store.record()).status).toBe('partial');
		const retry = fakeApi();
		await run(store, retry.api);
		expect(summarizeRecord(store.record()).status).toBe('done');
		expect(retry.steps.map((step) => step.source)).toEqual(['src/bad.txt']);
	});

	it('retries only the chosen indices', async () => {
		const store = memoryStore(
			recordOf({ files: [file('a', { status: 'failed', error: 'X' }), file('b', { status: 'failed', error: 'X' })] }),
		);
		const fake = fakeApi();
		await run(store, fake.api, { indices: [1] });
		expect(fake.steps.map((step) => step.source)).toEqual(['src/b']);
		expect(store.record().files[0].status).toBe('failed');
	});

	it('never overwrites: an existing destination gets a numbered name', async () => {
		const store = memoryStore(recordOf({ files: [file('a.txt')] }));
		const fake = fakeApi({ existing: { 'b:dest/a.txt': 'file' } });
		await run(store, fake.api);
		expect(fake.steps[0].target).toBe('dest/a_1.txt');
		expect(store.record().files[0].destPath).toBe('dest/a_1.txt');
	});

	it('stops cleanly: what is left is skipped, never failed', async () => {
		const store = memoryStore(recordOf({ files: [file('a'), file('b'), file('c')] }));
		const controller = new AbortController();
		const fake = fakeApi();
		const stepOnce = fake.api.step;
		fake.api.step = async (request) => {
			const view = await stepOnce(request);
			controller.abort();
			return view;
		};
		await run(store, fake.api, { signal: controller.signal });
		expect(store.record().files.map((f) => f.status)).toEqual(['done', 'skipped', 'skipped']);
		expect(store.record().files[1].error).toBe('TRANSFER_STOPPED');
	});

	it('plans a directory, copies its tree and, for a move, removes the emptied directories last', async () => {
		const root = file('docs', { action: 'scan', sourcePath: 'src/docs', destPath: 'dest/docs' });
		const store = memoryStore(recordOf({ kind: 'move', files: [root] }));
		const fake = fakeApi({
			existing: { 'a:src/docs': 'directory', 'a:src/docs/sub': 'directory' },
			tree: {
				'src/docs': [
					{ path: 'src/docs/one.txt', name: 'one.txt', kind: 'file', size: 3 },
					{ path: 'src/docs/sub', name: 'sub', kind: 'directory' },
				],
				'src/docs/sub': [],
			},
		});
		await run(store, fake.api);
		expect(fake.made).toEqual(['b:dest/docs', 'b:dest/docs/sub']);
		expect(fake.steps.map((step) => `${step.kind}:${step.source}`)).toEqual(['move:src/docs/one.txt']);
		expect(fake.removed).toEqual(['src/docs/sub', 'src/docs']);
		expect(summarizeRecord(store.record()).status).toBe('done');
	});

	it('does not remove a source directory while something inside it is unfinished', async () => {
		const root = file('docs', { action: 'scan', sourcePath: 'src/docs', destPath: 'dest/docs' });
		const store = memoryStore(recordOf({ kind: 'move', files: [root] }));
		const fake = fakeApi({
			tree: { 'src/docs': [{ path: 'src/docs/one.txt', name: 'one.txt', kind: 'file', size: 3 }] },
			fail: { 'src/docs/one.txt': Object.assign(new Error('x'), { code: 'STORAGE_UNAVAILABLE', status: 503 }) },
		});
		await run(store, fake.api);
		expect(fake.removed).toEqual([]);
		const failed = store.record().files.filter((f) => f.status === 'failed');
		expect(failed.map((f) => f.error).sort()).toEqual(['DIRECTORY_NOT_EMPTY', 'STORAGE_UNAVAILABLE']);
	});
});

describe('transfer engine: interruption', () => {
	it('settles an abandoned record by failing everything that had not finished, so one retry covers it', () => {
		const record = recordOf({
			active: true,
			files: [
				file('done', { status: 'done' }),
				file('mid', { status: 'running' }),
				file('wait', { status: 'pending' }),
				file('skip', { status: 'skipped' }),
			],
		});
		const settled = interruptRecord(record);
		expect(settled.active).toBe(false);
		expect(settled.files.map((f) => [f.status, f.error])).toEqual([
			['done', undefined],
			['failed', 'TRANSFER_INTERRUPTED'],
			['failed', 'TRANSFER_INTERRUPTED'],
			['skipped', undefined],
		]);
		expect(summarizeRecord(settled).status).toBe('partial');
	});

	it('queueRecord marks only unfinished files as waiting', () => {
		const queued = queueRecord(recordOf({ files: [file('a', { status: 'done' }), file('b', { status: 'failed', error: 'X' })] }));
		expect(queued.active).toBe(true);
		expect(queued.files.map((f) => f.status)).toEqual(['done', 'pending']);
		expect(queued.files[1].error).toBeUndefined();
	});
});

describe('expandDirectory', () => {
	it('keeps nested empty directories and refuses a listing that escapes its parent', async () => {
		const root = { ...file('d', { action: 'scan', sourcePath: 'src/d', destPath: 'dest/d' }), id: 'id-d', action: 'scan' } as const;
		const plan = await expandDirectory(root, 'copy', async (_s, path) => ({
			entries: path === 'src/d' ? [{ path: 'src/d/e', name: 'e', kind: 'directory' }] : [],
			cursor: null,
		}));
		expect(plan.map((item) => `${item.action}:${item.sourcePath}`)).toEqual(['mkdir:src/d', 'mkdir:src/d/e']);
		await expect(
			expandDirectory(root, 'copy', async () => ({ entries: [{ path: 'elsewhere/x', name: 'x', kind: 'file' }], cursor: null })),
		).rejects.toThrow('STORAGE_UNAVAILABLE');
	});
});

describe('rootItems', () => {
	it('renames a lone file but transfers a checked parent only once, without renaming', () => {
		const lone = rootItems([{ path: 'src/a.txt', name: 'a.txt', kind: 'file', size: 3 }], 'a', 'b', 'dest', 'renamed.txt', 'copy');
		expect(lone).toHaveLength(1);
		expect(lone[0]).toMatchObject({ action: 'file', sourcePath: 'src/a.txt', destPath: 'dest/renamed.txt' });

		const tree = rootItems(
			[
				{ path: 'src/docs', name: 'docs', kind: 'directory' },
				{ path: 'src/docs/a.txt', name: 'a.txt', kind: 'file', size: 3 },
			],
			'a',
			'b',
			'dest',
			'renamed.txt',
			'copy',
		);
		expect(tree).toHaveLength(1);
		expect(tree[0]).toMatchObject({ action: 'scan', sourcePath: 'src/docs', destPath: 'dest/docs' });
	});
});
