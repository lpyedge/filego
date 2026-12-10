/**
 * Upload limits. Enforced by the Worker; the frontend mirrors them only to give early feedback.
 * Changing a number here changes what is accepted; keep docs/API.md in step.
 */
const MiB = 1024 * 1024;
const GiB = 1024 * MiB;

export const LIMITS = {
	// Ordinary JSON API requests; the multipart completion list can contain 10,000 ETags.
	maxJsonRequestBytes: 256 * 1024,
	maxMultipartCompleteJsonBytes: 4 * MiB,
	// Files per upload session (regular and multipart together)
	maxFilesPerSession: 100,
	// Total bytes per upload session, counting stored files and reservations of uploads in progress
	maxSessionBytes: 200 * GiB,
	// One "download all" zip bundle: streamed, but a runaway bundle would outlive the request
	maxBundleBytes: 1 * GiB,
	// A regular (non-multipart) file; larger files must use multipart upload
	maxSmallFileBytes: 20 * MiB,
	// Total body of one regular upload request (files and text items together)
	maxUploadRequestBytes: 64 * MiB,
	// One text item, in UTF-8 bytes. Also the ceiling for opening a text file in the
	// web preview/editor and for one version-guarded text save (PUT /api/admin/files/content):
	// beyond it the file is download-only. A single PUT must stay an order of magnitude
	// below proxy and Worker request ceilings, and a multi-megabyte document is already
	// past what the browser editor handles smoothly. Keep the frontend's
	// TEXT_VIEW_LIMIT_BYTES in step with this number.
	maxTextBytes: 5 * MiB,
	// File name, in UTF-8 bytes
	maxFilenameBytes: 255,
	// One multipart part
	maxPartBytes: 20 * MiB,
	// One multipart file: every part but the last is maxPartBytes, so this is what the part limit can hold (about 195 GiB)
	maxMultipartFileBytes: 20 * MiB * 10000,
	// Parts per multipart upload (R2 limit)
	maxPartsPerUpload: 10000,
	// --- Managed files (My Files) ---
	// One logical path, in UTF-8 bytes, and the number of segments in it
	maxPathBytes: 1024,
	maxPathSegments: 32,
	// Entries returned by one directory listing page
	maxListEntries: 200,
	// Files and directories one recursive delete or one batch request may touch
	maxRecursiveEntries: 1000,
	maxBatchOperations: 50,
} as const;

export const utf8ByteLength = (value: string): number => new TextEncoder().encode(value).byteLength;

/**
 * The largest single part of a multipart file: the per-part ceiling, and never more than the
 * declared file itself. Part sizes are otherwise the client's choice (only the completed
 * total is verified against the declaration), so no fixed chunk size is assumed here.
 */
export function multipartPartLimit(fileSize: number): number {
	return Math.max(0, Math.min(LIMITS.maxPartBytes, fileSize));
}
