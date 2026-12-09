// Multipart sizing. These numbers mirror the Worker's limits (src/worker/limits.ts); a test keeps them equal.
// Every part has the same size, so the largest file that can be finished is PART_BYTES * MAX_PARTS.
const MiB = 1024 * 1024;

export const PART_BYTES = 20 * MiB;
export const MAX_PARTS = 10000;
export const MAX_MULTIPART_FILE_BYTES = PART_BYTES * MAX_PARTS;

/** How a file is split, or null when it would need more parts than R2 allows. */
export function planParts(size: number): { partBytes: number; totalParts: number } | null {
	const totalParts = Math.ceil(size / PART_BYTES);
	return totalParts > MAX_PARTS ? null : { partBytes: PART_BYTES, totalParts };
}

/** Keep the final publish request bounded. A large file has its own session;
 * at most four small files share a session (important for remote WebDAV/S3).
 * Grouping preserves input order, and completed groups are not rolled back.
 */
export function managedUploadBatches<T extends { size: number }>(files: readonly T[]): T[][] {
	const batches: T[][] = [];
	let small: T[] = [];
	for (const file of files) {
		if (file.size > PART_BYTES) {
			if (small.length) batches.push(small);
			small = [];
			batches.push([file]);
		} else {
			small.push(file);
			if (small.length === 4) {
				batches.push(small);
				small = [];
			}
		}
	}
	if (small.length) batches.push(small);
	return batches;
}
