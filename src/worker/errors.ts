// An error with a status, a stable code and a message that is safe to show to the client.
// Extra headers (such as Retry-After) are sent with the error response.
export class ApiError extends Error {
	constructor(
		readonly status: number,
		readonly code: string,
		message: string,
		readonly headers: Record<string, string> = {},
	) {
		super(message);
	}
}

/**
 * Filesystem permission errors only exist on the Node runtime, where the OS user can be
 * denied a mount the owner configured (for example a Docker bind mount owned by root).
 * They arrive here as raw errnos and would otherwise surface as a generic 500, so turn
 * them into a 403 with an actionable code at every boundary that reports failures.
 */
export function rewriteFsError(error: unknown): unknown {
	const code = (error as { code?: unknown } | null)?.code;
	if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') {
		return new ApiError(403, 'STORAGE_NO_WRITE_PERMISSION', 'The server cannot write to this storage');
	}
	return error;
}

/** The stable code to record and report for a failure, whatever runtime raised it. */
export function errorCodeOf(error: unknown): string {
	if (error instanceof ApiError) return error.code;
	const mapped = rewriteFsError(error);
	if (mapped instanceof ApiError) return mapped.code;
	return 'INTERNAL_ERROR';
}
