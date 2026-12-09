import { ApiError } from '../errors';
import { utf8ByteLength, LIMITS } from '../limits';
import type { DataStore } from './model';

// --- Logical paths ---

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

export function validateSegment(segment: string): void {
	if (
		segment.length === 0 ||
		segment === '.' ||
		segment === '..' ||
		segment.includes('/') ||
		segment.includes('\\') ||
		CONTROL.test(segment) ||
		utf8ByteLength(segment) > LIMITS.maxFilenameBytes
	) {
		throw new ApiError(400, 'INVALID_PATH', 'Invalid file name');
	}
	// Names the Local FS store reserves for its own bookkeeping (sidecars, directory markers,
	// multipart staging, temp files). Rejecting them on every provider keeps one file set
	// portable across storages and makes the local store's internal files unreachable as data.
	if (segment === '.pcmeta-dir' || segment === '.pcmultipart' || segment.endsWith('.pcmeta') || segment.startsWith('.pctmp-')) {
		throw new ApiError(400, 'INVALID_PATH', 'This file name is reserved');
	}
}

/**
 * Validates a storage-relative logical path and returns it unchanged (no silent rewriting: case and
 * Unicode are preserved exactly, so two different names can never be folded onto one file).
 * The root is the empty string. Absolute paths, empty segments and dot segments are refused.
 */
export function validatePath(path: unknown, options: { allowRoot?: boolean } = {}): string {
	if (typeof path !== 'string') {
		throw new ApiError(400, 'INVALID_PATH', 'Invalid path');
	}
	if (path === '') {
		if (options.allowRoot) return '';
		throw new ApiError(400, 'INVALID_PATH', 'Invalid path');
	}
	if (utf8ByteLength(path) > LIMITS.maxPathBytes || CONTROL.test(path) || path.includes('\\')) {
		throw new ApiError(400, 'INVALID_PATH', 'Invalid path');
	}
	const segments = path.split('/');
	if (segments.length > LIMITS.maxPathSegments) {
		throw new ApiError(400, 'INVALID_PATH', 'Path is too deep');
	}
	for (const segment of segments) {
		validateSegment(segment);
	}
	return path;
}

export function joinPath(directory: string, name: string): string {
	validateSegment(name);
	const path = directory === '' ? name : `${directory}/${name}`;
	// The joined path must satisfy the same limits as any other path: a deep directory plus a
	// name can exceed the byte/segment ceilings even when each part is valid on its own
	validatePath(path);
	return path;
}

export function fileObjectKey(store: DataStore, path: string): string {
	return `${store.root}${path}`;
}

export function directoryMarkerKey(store: DataStore, path: string): string {
	return `${store.root}${path}/`;
}
