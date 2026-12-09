/**
 * The object-bucket contract the file manager runs on. The Cloudflare R2 binding satisfies it
 * directly; the S3 adapter (s3.ts) and the Node Local FS store (server/localstore.ts) implement the
 * same shape, so paths, publishing and the copy/move operation engine never see a vendor SDK type.
 * Only the operations FileGo itself performs are included - this is not a general storage API.
 */

export interface StoredObjectHead {
	key: string;
	size: number;
	// Opaque version of this exact object (R2 ETag, S3 ETag, local content version); not a hash promise
	etag: string;
	uploaded: Date;
	httpMetadata?: { contentType?: string };
	customMetadata?: Record<string, string>;
}

export interface StoredObjectBody extends StoredObjectHead {
	body: ReadableStream | null;
	// Set by adapters whose backend answered a range request with a full 200: the caller must not
	// present the body as a partial range it did not return
	rangeIgnored?: boolean;
	json(): Promise<unknown>;
	text(): Promise<string>;
	arrayBuffer(): Promise<ArrayBuffer>;
}

export interface StoredObjectsPage {
	objects: StoredObjectHead[];
	delimitedPrefixes: string[];
	truncated: boolean;
	// Present when truncated (the R2 binding types it as absent on the final page)
	cursor?: string;
}

export interface StoredMultipartUpload {
	uploadId: string;
	uploadPart(partNumber: number, value: ArrayBuffer | Uint8Array | string | ReadableStream): Promise<{ partNumber: number; etag: string }>;
	/** Optional adapter for outgoing requests that need a known length (S3). */
	uploadPartSized?(partNumber: number, body: ReadableStream, size: number): Promise<{ partNumber: number; etag: string }>;
	complete(parts: { partNumber: number; etag: string }[]): Promise<unknown>;
	abort(): Promise<unknown>;
}

export interface ObjectPutOptions {
	/** New user-data writes can omit filesystem sidecars; ignored by object providers. */
	plainData?: boolean;
	/** Known stream size for HTTP adapters; ignored by native bucket bindings. */
	contentLength?: number;
	httpMetadata?: { contentType?: string };
	customMetadata?: Record<string, string>;
	// Conditional create/update: an HTTP conditional header set, or an exact ETag match
	onlyIf?: Headers | { etagMatches: string };
}

export interface ObjectBucket {
	/** Native file-only copy/move, returning false only when unsupported without effect. */
	copyPart?(
		source: string,
		target: string,
		uploadId: string,
		partNumber: number,
		offset: number,
		length: number,
		expectedVersion?: string,
	): Promise<{ partNumber: number; etag: string }>;
	moveDirectory?(source: string, target: string): Promise<boolean>;
	transferObject?(kind: 'copy' | 'move', source: string, target: string, expectedVersion?: string): Promise<boolean>;
	get(key: string, options?: { range?: { offset: number; length?: number } | { suffix: number } }): Promise<StoredObjectBody | null>;
	/**
	 * Optional atomic conditional delete: removes the object only while it is still exactly the
	 * given version, returning whether that exact object was deleted. Providers that cannot do
	 * this atomically (the R2 binding) simply do not implement it; callers then combine a version
	 * check immediately before deletion, without an atomic guarantee.
	 */
	deleteIfVersion?(key: string, etag: string): Promise<boolean>;
	put(
		key: string,
		value: ReadableStream | ArrayBuffer | Uint8Array | string | null,
		options?: ObjectPutOptions,
	): Promise<StoredObjectHead | null>;
	head(key: string): Promise<StoredObjectHead | null>;
	delete(keys: string | string[]): Promise<void>;
	list(options: { prefix?: string; delimiter?: string; cursor?: string; limit?: number }): Promise<StoredObjectsPage>;
	createMultipartUpload(
		key: string,
		options?: { httpMetadata?: { contentType?: string }; createOnly?: boolean; plainData?: boolean },
	): Promise<StoredMultipartUpload>;
	resumeMultipartUpload(key: string, uploadId: string, options?: { createOnly?: boolean }): StoredMultipartUpload;
}
