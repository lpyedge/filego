import path from 'node:path';
import { statSync } from 'node:fs';
import { promises as fsp } from 'node:fs';
import { canonicalPath } from './localbrowse';
import { validateSegment } from '../src/worker/files/paths';
import { ApiError } from '../src/worker/errors';
import type { ServerDirListing } from '../src/worker/types';

function contains(parent: string, child: string): boolean {
	const rel = path.relative(parent, child);
	return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`));
}
export function pathsOverlap(a: string, b: string): boolean {
	const left = canonicalPath(a),
		right = canonicalPath(b);
	return contains(left, right) || contains(right, left);
}
const PROTECTED_REASON =
	'This directory is FileGo system data, or contains it (accounts, secrets, certificates, shares). It can never be used as a Local provider; choose another directory.';
const OUTSIDE_REASON =
	'This directory is not under an allowed mount root. Map or mount it under one (default /mnt, or mountRoots in config.json).';

/** Explicit deployment allowlist. Canonical checks are repeated at use, not just form submission. */
export function localMountPolicy(allowed: string[], protectedPaths: string[]) {
	/** Why `input` cannot be a Local provider root, or null when it can. */
	function rejection(input: string): string | null {
		if (!path.isAbsolute(input)) return 'The path must be absolute.';
		try {
			const canonical = canonicalPath(input);
			if (protectedPaths.some((base) => pathsOverlap(base, canonical))) return PROTECTED_REASON;
			if (!allowed.some((base) => path.isAbsolute(base) && contains(canonicalPath(base), canonical))) return OUTSIDE_REASON;
			if (!statSync(canonical).isDirectory()) return 'The path is not a directory.';
			return null;
		} catch {
			return 'The directory does not exist or cannot be read.';
		}
	}
	function root(input: string): string | null {
		return rejection(input) === null ? canonicalPath(input) : null;
	}
	function requireRoot(input: string): string {
		const reason = rejection(input);
		if (reason) throw new ApiError(403, 'FORBIDDEN', reason);
		return canonicalPath(input);
	}
	return {
		canonicalRoot: root,
		rejection,
		overlaps: pathsOverlap,
		async browse(input?: string): Promise<ServerDirListing> {
			if (input === undefined) {
				const roots = [...new Set(allowed.map(root).filter((value): value is string => value !== null))];
				return { path: '', parent: null, entries: roots.map((value) => ({ name: value, path: value })), truncated: false };
			}
			const resolved = requireRoot(input);
			const dirs = (await fsp.readdir(resolved, { withFileTypes: true }))
				.filter((entry) => entry.isDirectory())
				.map((entry) => ({ name: entry.name, path: path.join(resolved, entry.name) }))
				.filter((entry) => root(entry.path) !== null)
				.sort((a, b) => a.name.localeCompare(b.name));
			const parent = path.dirname(resolved);
			return {
				path: resolved,
				parent: parent !== resolved && root(parent) ? parent : null,
				entries: dirs.slice(0, 500),
				truncated: dirs.length > 500,
			};
		},
		async mkdir(parent: string, name: string): Promise<{ path: string }> {
			validateSegment(name);
			const resolved = requireRoot(parent);
			const target = path.join(resolved, name);
			if (protectedPaths.some((base) => pathsOverlap(base, target))) throw new ApiError(403, 'FORBIDDEN', PROTECTED_REASON);
			try {
				await fsp.mkdir(target);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new ApiError(409, 'PATH_CONFLICT', 'Directory exists');
				throw error;
			}
			return { path: requireRoot(target) };
		},
	};
}
