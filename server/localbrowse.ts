import { promises as fsp, realpathSync } from 'node:fs';
import path from 'node:path';
import { ApiError } from '../src/worker/errors';
import { validateSegment } from '../src/worker/files/paths';
import type { ServerDirListing } from '../src/worker/types';

const MAX_BROWSE_ENTRIES = 500;

/** Resolves a path through its deepest existing ancestor, so symlinks are honoured. */
export function canonicalPath(input: string): string {
	let current = path.resolve(input);
	const rest: string[] = [];
	for (;;) {
		try {
			const real = realpathSync(current);
			return rest.length === 0 ? real : path.join(real, ...rest.reverse());
		} catch {
			const parent = path.dirname(current);
			if (parent === current) return path.resolve(input);
			rest.push(path.basename(current));
			current = parent;
		}
	}
}
// The provider form's clickable directory tree. Read-only metadata (names only, never
// contents), Owner-authenticated through the worker route; the control-plane state
// directory stays out of reach, exactly like the mount validator requires.
export async function browseServerDir(input: string | undefined, canonicalStateDir: string): Promise<ServerDirListing> {
	if (input === undefined) {
		if (process.platform === 'win32') {
			const drives: Array<{ name: string; path: string }> = [];
			for (let code = 65; code <= 90; code++) {
				const root = `${String.fromCharCode(code)}:\\`;
				try {
					await fsp.access(root);
					drives.push({ name: root, path: root });
				} catch {
					// Missing or unreadable drive: not offered.
				}
			}
			return { path: '', parent: null, entries: drives, truncated: false };
		}
		return { path: '', parent: null, entries: [{ name: '/', path: '/' }], truncated: false };
	}
	if (!path.isAbsolute(input)) {
		throw new ApiError(400, 'INVALID_REQUEST', 'An absolute server path is required');
	}
	const resolved = canonicalPath(input);
	const relative = path.relative(canonicalStateDir, resolved);
	const insideState = relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
	if (insideState) {
		throw new ApiError(403, 'FORBIDDEN', 'The control-plane state directory cannot be browsed');
	}
	const stat = await fsp.stat(resolved).catch(() => null);
	if (!stat) throw new ApiError(404, 'FILE_NOT_FOUND', 'Directory not found');
	if (!stat.isDirectory()) throw new ApiError(400, 'INVALID_REQUEST', 'Not a directory');
	let dirents;
	try {
		dirents = await fsp.readdir(resolved, { withFileTypes: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === 'EACCES' || (error as NodeJS.ErrnoException)?.code === 'EPERM') {
			throw new ApiError(403, 'FORBIDDEN', 'This directory cannot be listed');
		}
		throw error;
	}
	const directories = dirents
		.filter((entry) => entry.isDirectory())
		.map((entry) => entry.name)
		.sort((a, b) => a.localeCompare(b));
	return {
		path: resolved,
		parent: path.dirname(resolved) === resolved ? null : path.dirname(resolved),
		entries: directories.slice(0, MAX_BROWSE_ENTRIES).map((name) => ({ name, path: path.join(resolved, name) })),
		truncated: directories.length > MAX_BROWSE_ENTRIES,
	};
}

/**
 * Creates one subdirectory for the picker so an empty folder can be bound without
 * touching a terminal. Same jail as browsing: the parent must be absolute, must
 * exist as a directory, and must stay outside the control-plane state directory.
 */
export async function mkdirServerDir(canonicalStateDir: string, parent: unknown, name: unknown): Promise<{ path: string }> {
	if (typeof parent !== 'string' || !path.isAbsolute(parent)) {
		throw new ApiError(400, 'INVALID_REQUEST', 'An absolute server path is required');
	}
	if (typeof name !== 'string' || name === '') {
		throw new ApiError(400, 'INVALID_REQUEST', 'A directory name is required');
	}
	for (const segment of name.split('/')) validateSegment(segment);
	const resolved = canonicalPath(parent);
	const relative = path.relative(canonicalStateDir, resolved);
	if (relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`))) {
		throw new ApiError(403, 'FORBIDDEN', 'The control-plane state directory is read-only here');
	}
	const stat = await fsp.stat(resolved).catch(() => null);
	if (!stat || !stat.isDirectory()) throw new ApiError(404, 'FILE_NOT_FOUND', 'Directory not found');
	const created = path.join(resolved, name);
	try {
		await fsp.mkdir(created);
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') {
			throw new ApiError(409, 'PATH_CONFLICT', 'A file or folder with that name already exists');
		}
		throw error;
	}
	return { path: created };
}
