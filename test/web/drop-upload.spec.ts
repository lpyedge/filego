import { describe, it, expect } from 'vitest';
import { collectDroppedTree, planDroppedUpload } from '../../src/web/shared/lib/drop-upload';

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
		expect(planDroppedUpload('', [], [{ dir: '', name: 'a.txt' }])).toEqual({
			mkdirs: [],
			groups: [{ directory: '', files: ['a.txt'] }],
		});
	});

	it('creates nested parents shallow-first and groups files per directory', () => {
		const plan = planDroppedUpload(
			'docs',
			['guide/sub', 'guide'],
			[
				{ dir: 'guide/sub', name: 'deep.txt' },
				{ dir: '', name: 'root.txt' },
				{ dir: 'guide', name: 'mid.txt' },
			],
		);
		expect(plan.mkdirs).toEqual(['docs/guide', 'docs/guide/sub']);
		expect(plan.groups).toEqual([
			{ directory: 'docs/guide/sub', files: ['deep.txt'] },
			{ directory: 'docs', files: ['root.txt'] },
			{ directory: 'docs/guide', files: ['mid.txt'] },
		]);
	});

	it('creates explicitly dropped empty folders even without files', () => {
		const plan = planDroppedUpload('', ['empty', 'outer/inner'], []);
		expect(plan.mkdirs).toEqual(['empty', 'outer', 'outer/inner']);
		expect(plan.groups).toEqual([]);
	});

	it('de-duplicates overlapping directories', () => {
		const plan = planDroppedUpload('target', ['a', 'a/b'], [{ dir: 'a/b', name: 'x.txt' }]);
		expect(plan.mkdirs).toEqual(['target/a', 'target/a/b']);
		expect(plan.groups).toEqual([{ directory: 'target/a/b', files: ['x.txt'] }]);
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
		const plan = planDroppedUpload(
			'docs',
			tree.dirs,
			tree.files.map(({ dir, file }) => ({ dir, name: file.name })),
		);
		expect(plan.mkdirs).toEqual(['docs/photos', 'docs/empty']);
	});

	it('falls back to nothing when no entry resolves', async () => {
		const tree = await collectDroppedTree(itemsOf([]));
		expect(tree).toEqual({ dirs: [], files: [] });
	});
});
