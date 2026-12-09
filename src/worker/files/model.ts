import type { ObjectBucket } from '../objectstore';

/** A resolved data storage: the bucket holding user files plus its root prefix (ending in `/`). */
export interface DataStore {
	bucket: ObjectBucket;
	root: string;
}

export type FileKind = 'file' | 'directory';

export interface FileEntry {
	path: string;
	name: string;
	kind: FileKind;
	size?: number;
	modifiedAt?: string;
	mimeType?: string;
	// Opaque version of this exact object (its ETag); not a content hash
	version?: string;
}

export interface StorageCapabilities {
	writable: boolean;
	rangeRead: boolean;
	multipartUpload: boolean;
	resumableUpload: boolean;
	nativeMove: boolean;
	nativeDirectoryMove?: boolean;
	nativeCopy: boolean;
	safeCreate: boolean;
	conditionalWrite: boolean;
	versionBoundRead: boolean;
	// The provider can delete an object atomically only while it is still an exact version
	// (deleteIfVersion on the bucket). Other providers check the version before deletion;
	// external and concurrent writers are not locked.
	conditionalDelete: boolean;
	recursiveOperations: boolean;
	maxSingleUploadBytes: number;
	maxFileBytes: number;
}

// --- Range ---
export type RangeResult = { kind: 'full' } | { kind: 'range'; offset: number; length: number } | { kind: 'unsatisfiable' };

export interface FilePage {
	entries: FileEntry[];
	cursor: string | null;
}

export interface FileRead {
	body: ReadableStream | null;
	size: number;
	version?: string; // Some remote providers omit ETag on GET.
	mimeType?: string;
	range?: { offset: number; length: number };
}

export interface DeleteResult {
	path: string;
	kind: FileKind;
	removed: number;
}

/** Runtime composition: Workers omit this context, Node explicitly supplies its backing. */
export interface RuntimeServices {
	kind: 'node' | 'worker';
	builtinCapabilities: StorageCapabilities;
	builtinNamespace?: string;
	builtinBucket?: ObjectBucket;
	local?: {
		open(root: string): ObjectBucket;
		canonicalRoot(root: string): string | null;
		rejection?(root: string): string | null;
		overlaps(a: string, b: string): boolean;
	};
}

export interface FileDriver {
	list(path: string, cursor?: string, limit?: number): Promise<FilePage>;
	stat(path: string): Promise<FileEntry | null>;
	read(path: string, range: RangeResult): Promise<FileRead | null>;
	head(path: string): Promise<FileEntry | null>;
	mkdir(path: string): Promise<void>;
	removeFile(path: string, expectedVersion?: string): Promise<void>;
	removeTree(path: string, keys: string[]): Promise<void>;
	listTreeKeys(path: string): Promise<string[]>;
	writeNew(path: string, body: ReadableStream | null, contentType?: string, size?: number): Promise<{ size: number }>;
	/** Optional staged replacement. A failed write must not pre-delete the destination. */
	replaceFile?(path: string, body: ReadableStream | null, contentType: string | undefined, size: number): Promise<void>;
	moveDirectory?(source: string, target: string): Promise<boolean>;
	copyMove(kind: 'copy' | 'move', source: string, target: string, expectedVersion?: string): Promise<void>;
}

export interface WebDavDriverConfig {
	endpoint: string;
	root: string;
	username?: string;
	password?: string;
	token?: string;
	/** Optional remote display label. */
	remote?: string;
}
