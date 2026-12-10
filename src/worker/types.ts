import type { RuntimeServices } from './files/model';
import type { RcloneBackend } from './rclone/transport';
import type { TransferRunner } from './transfers/store';
// Chest manifest stored in R2 at codes/{CODE}
export interface ReferenceLocation {
	rootId: string;
	path: string;
}

export interface ChestFile {
	/** Managed-files session only: already written directly to this logical path. */
	publishedPath?: string;
	/** Directory roots and live folder children; omitted for ordinary uploaded files. */
	kind?: 'file' | 'directory';
	/** Response-only locator, relative to an explicitly shared directory. */
	reference?: ReferenceLocation;
	fileId: string;
	filename: string;
	size: number;
	/** Display metadata from the live stat, like size. Omitted for ordinary uploaded files. */
	modifiedAt?: string | null;
	mimeType: string;
	isText: boolean;
	fileExtension: string | null;
	// Only present (as false) on a dead reference of a mixed chest: the managed file the
	// share pointed at was moved, deleted or its storage identity changed. Absent means available.
	alive?: boolean;
	// Set on retrieve responses only (never stored): true marks a typed note, which the
	// retrieval page previews in its own section. A text file from disk is a file, not a
	// note, even when its MIME type is text/* — it renders in the file tree with no preview.
	note?: boolean;
}

/** A file or directory root. Size is creation-time display metadata only. */
export interface LiveReferenceEntry {
	kind?: 'file' | 'directory';
	fileId: string;
	path: string;
	size: number;
	/** Owning provider. Always set on write; readers fall back to the
	 * share-level storageId for manifests written before multi-provider shares. */
	storageId?: string;
}

/** Share-owned uploads and live path references may coexist. Directory references are resolved on demand. */
export type ChestSource =
	| { kind: 'share-owned' }
	| {
			kind: 'reference';
			/** Legacy default: every entry carried this storage. Entries now name
			 * their own storage; this stays as the fallback for old manifests. */
			storageId: string;
			entries: LiveReferenceEntry[];
	  };

export interface ChestManifest {
	version: 1;
	sessionId: string;
	// Upload session start (upload JWT iat); locates the session's pending marker
	createdAt: number;
	expiresAt: number | null;
	// Owner-given label for the share records list and the retrieval page. Absent on older shares.
	title?: string;
	files: ChestFile[];
	source?: ChestSource;
}

// API Request/Response types
export interface CreateChestResponse {
	sessionId: string;
	uploadToken: string;
	expiresIn: number;
}

export interface UploadFileResponse {
	uploadedFiles: Array<{
		fileId: string;
		filename: string;
		isText: boolean;
	}>;
}

// Multipart upload types
export interface CreateMultipartUploadRequest {
	filename: string;
	mimeType: string;
	fileSize: number;
}

export interface CreateMultipartUploadResponse {
	fileId: string;
	uploadId: string;
}

export interface UploadPartResponse {
	etag: string;
	partNumber: number;
}

export interface CompleteMultipartUploadRequest {
	parts: Array<{
		partNumber: number;
		etag: string;
	}>;
}

export interface CompleteMultipartUploadResponse {
	fileId: string;
	filename: string;
}

export interface CompleteUploadRequest {
	fileIds: string[];
	validityDays: number; // 1, 3, 7, 14, 30, 90, or -1 for permanent
	// Owner-given label for the share. Trimmed server-side; empty means untitled.
	title?: unknown;
	// Managed file/directory paths to attach as live references (nothing is copied).
	// Combined with fileIds into one share; may be the only content.
	referencePaths?: Array<{ storageId?: unknown; path?: unknown; name?: unknown }>;
}

export interface CompleteUploadResponse {
	retrievalCode: string;
	expiryDate: string | null;
}

export interface RetrieveChestResponse {
	cursor?: string | null;
	files: ChestFile[];
	chestToken: string;
	expiryDate: string | null;
	title: string | null;
}

// JWT Payload types
export interface UploadJWTPayload {
	sessionId: string;
	type: 'upload';
	// sha256 of the Owner session that started this upload (never the cookie itself). Absent on tokens issued
	// before this claim existed; those are refused where the Owner's session is checked.
	osh?: string;
	iat: number;
	exp: number;
}

export interface ChestJWTPayload {
	sessionId: string;
	code: string;
	type: 'chest';
	iat: number;
	exp: number;
}

export interface DownloadJWTPayload {
	reference?: ReferenceLocation;
	sessionId: string;
	code: string;
	fileId: string;
	type: 'download';
	iat: number;
	exp: number;
}

export interface MultipartJWTPayload {
	sessionId: string;
	fileId: string;
	uploadId: string;
	filename: string;
	mimeType: string;
	fileSize: number;
	type: 'multipart';
	// Same claim as on the upload token
	osh?: string;
	iat: number;
	exp: number;
}

// Cloudflare rate limiting binding (ratelimits in wrangler.jsonc)
export interface RateLimitBinding {
	limit(options: { key: string }): Promise<{ success: boolean }>;
}

// Cloudflare Env type
export interface Env {
	/** Runtime-only dependencies, absent on Workers. Never accepted from HTTP. */
	RUNTIME_SERVICES?: RuntimeServices;
	RCLONE_BACKEND?: RcloneBackend;
	/** Server-side copy / move execution; Node only. Without it the browser drives transfers. */
	TRANSFER_RUNNER?: TransferRunner;
	AUTH_LIMITER?: RateLimitBinding;
	RETRIEVE_LIMITER?: RateLimitBinding;
	// One limit for all clients together (see enforceGlobalRateLimit)
	RETRIEVE_GLOBAL_LIMITER?: RateLimitBinding;
	// Initial setup controls (see auth/bootstrap.ts).
	BOOTSTRAP_ENABLED?: string;
	// Armed by the deployer after the bucket is proven private (see auth/bootstrap.ts)
	SETUP_ARMED?: string;
	ASSETS: Fetcher;
	R2_STORAGE: R2Bucket;
	// User-data bucket (My Files trees and share/staging content). Unset means the
	// single-bucket layout: everything lives in R2_STORAGE. On the Node runtime it
	// defaults to a directory next to the control-plane state directory; on Workers
	// it is an optional second binding.
	R2_FILES?: R2Bucket;
	// Lists directories of the server's own filesystem for the local-provider path
	// picker. Only the Node runtime provides it; on Workers the picker endpoint
	// answers 501 and the form falls back to manual input.
	SERVER_DIR_BROWSER?: (path: string | undefined) => Promise<ServerDirListing>;
	/** Creates one subdirectory for the picker; same jail and runtime limits as browsing. */
	SERVER_DIR_MKDIR?: (parent: string, name: string) => Promise<{ path: string }>;
	JWT_SECRET: string;
	JWT_SECRET_PREVIOUS?: string;
	// Optional: an explicit id that keeps this installation's rate limit counters apart from others in the same
	// Cloudflare account. Normally unset: an id is created once in the bucket.
	INSTANCE_ID?: string;
	// Optional: the one hostname passkeys are bound to (for example pocket.example.com)
	PASSKEY_RP_ID?: string;
}

/** One page of the server's own directory tree for the local-provider path picker. */
export interface ServerDirListing {
	/** The canonical absolute path that was listed. */
	path: string;
	/** The parent directory, or null at a filesystem root. */
	parent: string | null;
	entries: Array<{ name: string; path: string }>;
	/** True when the directory held more subdirectories than returned. */
	truncated: boolean;
}
