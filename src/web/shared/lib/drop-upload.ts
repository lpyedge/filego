// Planning dropped folder uploads into My Files.
//
// The managed-files publish engine accepts one target directory per session and refuses
// file names that carry a path, so a dropped folder cannot ride a single session. The
// plan below recreates the folder structure with explicit mkdirs (shallow first, so every
// parent exists before anything lands in it) and groups files by the directory they land
// in; the caller then runs one ordinary upload session per group. Explicitly dropped
// empty folders still get their mkdir even though they contribute no files.
export interface DroppedFile {
	/** Directory relative to the dropped roots, '' for top-level files. */
	dir: string;
	/** Bare file name, never containing '/'. */
	name: string;
}

export interface DroppedPlan {
	/** Directories to create under the drop target, shallow first, de-duplicated. */
	mkdirs: string[];
	/** Files to upload, grouped by their full destination directory, in input order. */
	groups: Array<{ directory: string; files: string[] }>;
}

function joinPath(base: string, relative: string): string {
	if (relative === '') return base;
	return base === '' ? relative : `${base}/${relative}`;
}

// Reads one OS drop into bare directory paths plus bare-named files, keeping the folder
// structure: every directory is reported (so empty ones are recreated too), files carry
// only their own name. The caller recreates the tree with mkdirs (see planDroppedUpload).
// Bounded so one giant accidental drop cannot queue thousands of uploads.
export async function collectDroppedTree(
	items: DataTransferItemList,
	maxFiles = 100,
): Promise<{ dirs: string[]; files: Array<{ dir: string; file: File }> }> {
	const entries: FileSystemEntry[] = [];
	for (const item of Array.from(items)) {
		const entry = item.webkitGetAsEntry?.();
		if (entry) entries.push(entry);
	}
	const dirs: string[] = [];
	const files: Array<{ dir: string; file: File }> = [];
	const walk = async (entry: FileSystemEntry, base: string): Promise<void> => {
		if (files.length >= maxFiles) return;
		if (entry.isFile) {
			const file = await new Promise<File | null>((resolve) => (entry as FileSystemFileEntry).file(resolve, () => resolve(null)));
			if (file) files.push({ dir: base, file: new File([file], file.name, { type: file.type }) });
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

export function planDroppedUpload(basePath: string, dirs: string[], files: DroppedFile[]): DroppedPlan {
	const mkdirs: string[] = [];
	const seen = new Set<string>();
	const addChain = (relativeDir: string): void => {
		if (relativeDir === '') return;
		let prefix = '';
		for (const segment of relativeDir.split('/')) {
			prefix = prefix === '' ? segment : `${prefix}/${segment}`;
			const full = joinPath(basePath, prefix);
			if (!seen.has(full)) {
				seen.add(full);
				mkdirs.push(full);
			}
		}
	};
	for (const dir of dirs) addChain(dir);
	const groups = new Map<string, string[]>();
	for (const file of files) {
		addChain(file.dir);
		const directory = joinPath(basePath, file.dir);
		const names = groups.get(directory);
		if (names) names.push(file.name);
		else groups.set(directory, [file.name]);
	}
	return { mkdirs, groups: [...groups.entries()].map(([directory, files]) => ({ directory, files })) };
}
