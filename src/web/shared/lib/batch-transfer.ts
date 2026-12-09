import type { FileEntry } from './files-api';

export type TransferAction = 'scan' | 'mkdir' | 'file' | 'rmdir' | 'directory';
export type TransferKind = 'copy' | 'move';
export interface TransferItem {
	id: string;
	action: TransferAction;
	sourceStorageId: string;
	sourcePath: string;
	name: string;
	destStorageId: string;
	destPath: string;
	version?: string;
	size?: number;
	prepared?: boolean;
}
export const joinPath = (parent: string, name: string) => (parent ? `${parent}/${name}` : name);
export const parentPath = (path: string) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');
const childOf = (path: string, root: string) => path.startsWith(`${root}/`);
const MAX_ITEMS = 10000;
const makeId = () => crypto.randomUUID();

export function rootItems(
	entries: FileEntry[],
	sourceStorageId: string,
	destStorageId: string,
	destDir: string,
	name: string | null,
	kind: TransferKind,
	nativeDirectoryMove = false,
): TransferItem[] {
	// When a parent and its expanded child are both checked, transfer the tree only once.
	const roots = entries.filter((entry) => !entries.some((other) => other.kind === 'directory' && childOf(entry.path, other.path)));
	return roots.map((entry) => ({
		id: makeId(),
		action:
			entry.kind === 'file' ? 'file' : kind === 'move' && sourceStorageId === destStorageId && nativeDirectoryMove ? 'directory' : 'scan',
		sourceStorageId,
		sourcePath: entry.path,
		name: entry.name,
		destStorageId,
		destPath: joinPath(destDir, roots.length === 1 && entries.length === 1 && name !== null ? name : entry.name),
		version: entry.version,
		size: entry.size,
	}));
}

/** Enumerate a root completely before mutating it. Keep every directory, including nested empty ones. */
export async function expandDirectory(
	root: TransferItem,
	kind: TransferKind,
	list: (storageId: string, path: string, cursor?: string) => Promise<{ entries: FileEntry[]; cursor: string | null }>,
	signal?: AbortSignal,
): Promise<TransferItem[]> {
	const result: TransferItem[] = [];
	const visited = new Set<string>();
	function add(action: TransferAction, path: string, name: string, version?: string, size?: number) {
		if (result.length >= MAX_ITEMS) throw new Error('DIRECTORY_TOO_LARGE');
		result.push({
			...root,
			id: makeId(),
			action,
			sourcePath: path,
			destPath: `${root.destPath}${path.slice(root.sourcePath.length)}`,
			name,
			version,
			size,
			prepared: false,
		});
	}
	async function walk(path: string, name: string): Promise<void> {
		if (signal?.aborted) throw new DOMException('Transfer stopped', 'AbortError');
		if (visited.has(path)) throw new Error('STORAGE_UNAVAILABLE');
		visited.add(path);
		add('mkdir', path, name);
		const cursors = new Set<string>();
		let cursor: string | undefined;
		do {
			if (signal?.aborted) throw new DOMException('Transfer stopped', 'AbortError');
			const page = await list(root.sourceStorageId, path, cursor);
			for (const entry of page.entries) {
				if (!childOf(entry.path, path) || parentPath(entry.path) !== path || entry.name !== entry.path.split('/').pop())
					throw new Error('STORAGE_UNAVAILABLE');
				if (entry.kind === 'directory') await walk(entry.path, entry.name);
				else {
					if (visited.has(entry.path)) throw new Error('STORAGE_UNAVAILABLE');
					visited.add(entry.path);
					add('file', entry.path, entry.name, entry.version, entry.size);
				}
			}
			if (page.cursor && cursors.has(page.cursor)) throw new Error('INVALID_CURSOR');
			if (page.cursor) cursors.add(page.cursor);
			cursor = page.cursor ?? undefined;
		} while (cursor);
		// Never recursively delete a directory after moving a snapshot: new/unmoved files stay safe.
		if (kind === 'move') add('rmdir', path, name);
	}
	await walk(root.sourcePath, root.name);
	return result;
}

export function renamedPath(path: string, index: number, directory = false): string {
	const name = path.split('/').pop()!;
	const dot = directory ? -1 : name.lastIndexOf('.');
	const stem = dot > 0 ? name.slice(0, dot) : name;
	const suffix = dot > 0 ? name.slice(dot) : '';
	return joinPath(parentPath(path), `${stem}_${index}${suffix}`);
}
