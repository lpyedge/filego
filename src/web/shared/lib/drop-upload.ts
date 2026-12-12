export interface DroppedFile {
	/** Directory relative to the dropped roots, '' for top-level files. */
	dir: string;
	file: File;
}

export interface DroppedGroup {
	directory: string;
	createDirectory: boolean;
	files: File[];
}

export type DroppedUploadResult = { status: 'success' } | { status: 'failed'; stage: 'mkdir' | 'upload'; error: unknown };

function joinPath(base: string, relative: string): string {
	if (relative === '') return base;
	return base === '' ? relative : `${base}/${relative}`;
}

// Reads one OS drop into bare directory paths plus bare-named files, keeping the folder
// structure: every directory is reported (so empty ones are recreated too), files carry
// only their own name. The caller recreates the tree with mkdirs (see planDroppedUpload).
// Bounded so one giant accidental drop cannot queue thousands of uploads.
export async function collectDroppedTree(items: DataTransferItemList, maxFiles = 100): Promise<{ dirs: string[]; files: DroppedFile[] }> {
	const entries: FileSystemEntry[] = [];
	for (const item of Array.from(items)) {
		const entry = item.webkitGetAsEntry?.();
		if (entry) entries.push(entry);
	}
	const dirs: string[] = [];
	const files: DroppedFile[] = [];
	const walk = async (entry: FileSystemEntry, base: string): Promise<void> => {
		if (files.length >= maxFiles) return;
		if (entry.isFile) {
			const file = await new Promise<File | null>((resolve) => (entry as FileSystemFileEntry).file(resolve, () => resolve(null)));
			if (file) files.push({ dir: base, file });
			return;
		}
		if (entry.isDirectory) {
			const dirBase = base === '' ? entry.name : `${base}/${entry.name}`;
			dirs.push(dirBase);
			const reader = (entry as FileSystemDirectoryEntry).createReader();
			for (;;) {
				const batch: FileSystemEntry[] = await new Promise((resolve) => reader.readEntries(resolve));
				if (batch.length === 0) break;
				for (const child of batch) {
					if (files.length >= maxFiles) return;
					await walk(child, dirBase);
				}
			}
		}
	};
	for (const entry of entries) {
		if (files.length >= maxFiles) break;
		await walk(entry, '');
	}
	return { dirs, files };
}

/** One group per destination, with parents before children and empty folders included. */
export function planDroppedUpload(basePath: string, dirs: string[], files: DroppedFile[]): DroppedGroup[] {
	const groups = new Map<string, DroppedGroup>();
	const add = (relative: string): DroppedGroup => {
		const existing = groups.get(relative);
		if (existing) return existing;
		const split = relative.lastIndexOf('/');
		if (split >= 0) add(relative.slice(0, split));
		const group: DroppedGroup = { directory: joinPath(basePath, relative), createDirectory: relative !== '', files: [] };
		groups.set(relative, group);
		return group;
	};
	for (const dir of dirs) {
		if (dir !== '') add(dir);
	}
	for (const { dir, file } of files) add(dir).files.push(file);
	return [...groups.values()];
}

/** Stop at the first error. An attempted upload can have written files even when it throws. */
export async function runDroppedUpload(
	plan: readonly DroppedGroup[],
	previous: ReadonlyMap<string, DroppedUploadResult>,
	mkdir: (directory: string) => Promise<void>,
	upload: (directory: string, files: File[]) => Promise<void>,
	checkRetry: (group: DroppedGroup) => Promise<boolean>,
	signal?: AbortSignal,
): Promise<Map<string, DroppedUploadResult>> {
	const results = new Map(previous);
	for (const group of plan) {
		if (signal?.aborted) break;
		const { directory, createDirectory, files } = group;
		const prior = previous.get(directory);
		if (prior?.status === 'success') continue;
		if (prior?.status === 'failed' && prior.stage === 'upload' && !(await checkRetry(group))) continue;
		if (signal?.aborted) break;
		let stage: 'mkdir' | 'upload' = 'mkdir';
		try {
			if (createDirectory) await mkdir(directory);
			stage = 'upload';
			if (files.length > 0) await upload(directory, files);
			results.set(directory, { status: 'success' });
		} catch (error) {
			results.set(directory, { status: 'failed', stage, error });
			break;
		}
	}
	return results;
}
