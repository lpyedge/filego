import { describe, it, expect } from 'vitest';
import { collectDroppedTree, planDroppedUpload, runDroppedUpload } from '../../src/web/shared/lib/drop-upload';

function fileEntry(name: string, content = 'x'): unknown {
	return {
		isFile: true,
		isDirectory: false,
		file: (ok: (file: File) => void) => ok(new File([content], name, { type: 'text/plain' })),
	};
}

function dirEntry(name: string, children: unknown[] = []): unknown {
	let done = false;
	return {
		isFile: false,
		isDirectory: true,
		name,
		createReader: () => ({
			readEntries: (ok: (batch: unknown[]) => void) => {
				if (done) ok([]);
				else {
					done = true;
					ok(children);
				}
			},
		}),
	};
}

function itemsOf(entries: unknown[]): DataTransferItemList {
	return entries.map((entry) => ({ kind: 'file', type: '', webkitGetAsEntry: () => entry })) as unknown as DataTransferItemList;
}

describe('planDroppedUpload', () => {
	it('uploads top-level files with no mkdirs', () => {
		const file = new File(['data'], 'a.txt');
		expect(planDroppedUpload('', [], [{ dir: '', file }])).toEqual([{ directory: '', createDirectory: false, files: [file] }]);
	});

	it('creates nested parents shallow-first and groups files per directory', () => {
		const deep = new File([], 'deep.txt');
		const root = new File([], 'root.txt');
		const mid = new File([], 'mid.txt');
		const plan = planDroppedUpload(
			'docs',
			['guide/sub', 'guide'],
			[
				{ dir: 'guide/sub', file: deep },
				{ dir: '', file: root },
				{ dir: 'guide', file: mid },
			],
		);
		expect(plan).toEqual([
			{ directory: 'docs/guide', createDirectory: true, files: [mid] },
			{ directory: 'docs/guide/sub', createDirectory: true, files: [deep] },
			{ directory: 'docs', createDirectory: false, files: [root] },
		]);
	});

	it('creates explicitly dropped empty folders even without files', () => {
		const plan = planDroppedUpload('', ['empty', 'outer/inner'], []);
		expect(plan).toEqual(['empty', 'outer', 'outer/inner'].map((directory) => ({ directory, createDirectory: true, files: [] })));
	});

	it('de-duplicates overlapping directories', () => {
		const file = new File([], 'x.txt');
		const plan = planDroppedUpload('target', ['a', 'a/b'], [{ dir: 'a/b', file }]);
		expect(plan).toEqual([
			{ directory: 'target/a', createDirectory: true, files: [] },
			{ directory: 'target/a/b', createDirectory: true, files: [file] },
		]);
	});
});

describe('runDroppedUpload', () => {
	it.each([true, false])('retries a failed upload only when its targets are confirmed absent: %s', async (canRetry) => {
		const plan = planDroppedUpload(
			'',
			[],
			['first', 'second', 'third'].map((dir) => ({ dir, file: new File([], 'test.txt') })),
		);
		const requests: string[] = [];
		const mkdir = async () => {};
		const first = await runDroppedUpload(
			plan,
			new Map(),
			mkdir,
			async (directory) => {
				requests.push(directory);
				if (directory === 'second') throw new Error('Response lost');
			},
			async () => true,
		);
		expect(requests).toEqual(['first', 'second']);
		expect(first.get('first')).toEqual({ status: 'success' });
		expect(first.get('second')).toMatchObject({ status: 'failed', stage: 'upload' });
		expect(first.has('third')).toBe(false);
		const retry = await runDroppedUpload(
			plan,
			first,
			mkdir,
			async (directory) => {
				requests.push(directory);
			},
			async () => canRetry,
		);
		expect(requests).toEqual(canRetry ? ['first', 'second', 'second', 'third'] : ['first', 'second', 'third']);
		expect(retry.get('second')?.status).toBe(canRetry ? 'success' : 'failed');
		expect(retry.get('third')?.status).toBe('success');
	});
});

describe('collectDroppedTree', () => {
	it('keeps folder structure with bare names and reports empty folders', async () => {
		const tree = await collectDroppedTree(
			itemsOf([dirEntry('photos', [fileEntry('a.txt', 'aaa')]), dirEntry('empty'), fileEntry('top.txt', 'ttt')]),
		);
		expect(tree.dirs).toEqual(['photos', 'empty']);
		expect(tree.files.map(({ dir, file }) => `${dir}|${file.name}`)).toEqual(['photos|a.txt', '|top.txt']);
		const contents = await Promise.all(tree.files.map(({ file }) => file.text()));
		expect(contents).toEqual(['aaa', 'ttt']);
		const plan = planDroppedUpload('docs', tree.dirs, tree.files);
		expect(plan.filter(({ createDirectory }) => createDirectory).map(({ directory }) => directory)).toEqual(['docs/photos', 'docs/empty']);
	});

	it('falls back to nothing when no entry resolves', async () => {
		const tree = await collectDroppedTree(itemsOf([]));
		expect(tree).toEqual({ dirs: [], files: [] });
	});
});
