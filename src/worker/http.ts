import { ApiError } from './errors';
import { LIMITS } from './limits';
import { SessionError } from './session';

export function json(data: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(data), {
		status,
		headers: { 'Content-Type': 'application/json', ...extraHeaders },
	});
}

// One-way hash for logs: shows which session id was involved without storing the id itself
function hashSessionId(sessionId: string): string {
	let hash = 0x811c9dc5;
	for (let i = 0; i < sessionId.length; i++) {
		hash ^= sessionId.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193);
	}
	return (hash >>> 0).toString(16).padStart(8, '0');
}

// Maps session state errors to stable API codes; internal details are never returned
// `context.sessionId` is optional (existing callers omit it): when present only its hash is logged
export function sessionErrorToApi(error: SessionError, context?: { sessionId?: string }): ApiError {
	switch (error.code) {
		case 'NOT_FOUND':
		case 'NOT_OPEN':
			return new ApiError(404, 'SESSION_NOT_FOUND', 'Session not found or already completed');
		case 'QUOTA_FILES':
			return new ApiError(413, 'TOO_MANY_FILES', 'This upload session has reached its file limit');
		case 'QUOTA_BYTES':
			return new ApiError(413, 'SESSION_QUOTA_EXCEEDED', 'This upload session has reached its size limit');
		case 'CORRUPT_RECORD':
			console.error(`Corrupt session record (session ${context?.sessionId ? hashSessionId(context.sessionId) : 'unknown'})`);
			return new ApiError(500, 'INTERNAL_ERROR', 'Internal Server Error');
		default:
			return new ApiError(409, 'CONFLICT', 'Session state changed, try again');
	}
}

export function errorResponse(error: ApiError): Response {
	return json({ error: error.message, code: error.code }, error.status, error.headers);
}

// Every API response: never cached, never sniffed, no referrer
export function withApiHeaders(response: Response): Response {
	const headers = new Headers(response.headers);
	headers.set('Cache-Control', 'no-store');
	headers.set('X-Content-Type-Options', 'nosniff');
	headers.set('Referrer-Policy', 'no-referrer');
	return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

export async function readJson<T>(request: Request, maxBytes: number = LIMITS.maxJsonRequestBytes): Promise<T> {
	declaredLength(request, maxBytes);
	let value: unknown;
	try {
		const bytes = await readBoundedBytes(request, maxBytes);
		value = JSON.parse(new TextDecoder().decode(bytes));
	} catch (error) {
		if (error instanceof ApiError) throw error;
		throw new ApiError(400, 'INVALID_REQUEST', 'Invalid JSON body');
	}
	// Every endpoint reads named fields, so anything but an object (null, an array, a number) is a bad request
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		throw new ApiError(400, 'INVALID_REQUEST', 'Invalid JSON body');
	}
	return value as T;
}

/**
 * Reads a multipart body with an upper bound on the bytes actually received, whether or not the client
 * declared a Content-Length. Past the limit the stream is cut and the request is refused with 413.
 */
export async function readBoundedFormData(request: Request, maxBytes: number): Promise<FormData> {
	if (request.body === null) {
		throw new ApiError(400, 'INVALID_REQUEST', 'Request body is required');
	}
	// Read by hand instead of piping through a TransformStream: an error inside a pipe leaves a rejected pipe
	// promise that nothing awaits, which the runtime reports as an unhandled rejection
	const reader = request.body.getReader();
	let received = 0;
	let exceeded = false;
	const limited = new ReadableStream<Uint8Array>({
		async pull(controller) {
			const { done, value } = await reader.read();
			if (done) {
				controller.close();
				return;
			}
			received += value.byteLength;
			if (received > maxBytes) {
				// End the body here instead of erroring it: an errored stream leaves a rejection nothing awaits.
				// The cut-off body is refused below, whether or not it still parses.
				exceeded = true;
				await reader.cancel().catch(() => undefined);
				controller.close();
				return;
			}
			controller.enqueue(value);
		},
		cancel: (reason) => reader.cancel(reason),
	});
	const bounded = new Response(limited, {
		headers: { 'Content-Type': request.headers.get('Content-Type') ?? '' },
	});
	let formData: FormData | null = null;
	try {
		formData = await bounded.formData();
	} catch {
		// Handled below: a body that was cut off at the limit fails to parse, and that is a 413, not a 400
	}
	if (exceeded) {
		throw new ApiError(413, 'PAYLOAD_TOO_LARGE', 'Request body is larger than the limit');
	}
	if (!formData) {
		throw new ApiError(400, 'INVALID_REQUEST', 'Invalid multipart body');
	}
	return formData;
}

/**
 * Reads a request body into memory, but never more than `maxBytes`: the stream is cancelled as soon as the
 * limit is passed, so a body with no (or a false) Content-Length cannot make the Worker hold an unbounded amount.
 */
export async function readBoundedBytes(request: Request, maxBytes: number): Promise<ArrayBuffer> {
	if (request.body === null) {
		return new ArrayBuffer(0);
	}
	// With a declared length the buffer is allocated once and filled in place, so the peak is one copy, not two
	const declared = Number(request.headers.get('Content-Length'));
	let target = Number.isInteger(declared) && declared > 0 && declared <= maxBytes ? new Uint8Array(declared) : null;
	const chunks: Uint8Array[] = [];
	const reader = request.body.getReader();
	let received = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (received + value.byteLength > maxBytes) {
				await reader.cancel().catch(() => undefined);
				throw new ApiError(413, 'PAYLOAD_TOO_LARGE', 'Request body is larger than the limit');
			}
			if (target && received + value.byteLength <= target.byteLength) {
				target.set(value, received);
			} else {
				// The body is longer than it declared: keep what was filled so far and collect the rest
				if (target) {
					chunks.push(target.subarray(0, received));
					target = null;
				}
				chunks.push(value);
			}
			received += value.byteLength;
		}
	} finally {
		reader.releaseLock();
	}
	if (target) {
		return received === target.byteLength ? target.buffer : target.slice(0, received).buffer;
	}
	const bytes = new Uint8Array(received);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return bytes.buffer;
}

// Declared Content-Length of a request. Missing is allowed (the body is checked after reading), too large is refused.
export function declaredLength(request: Request, max: number): number {
	const header = request.headers.get('Content-Length');
	if (header === null) {
		return 0;
	}
	const bytes = Number(header);
	if (!Number.isInteger(bytes) || bytes < 0) {
		throw new ApiError(400, 'INVALID_REQUEST', 'Invalid Content-Length');
	}
	if (bytes > max) {
		throw new ApiError(413, 'PAYLOAD_TOO_LARGE', 'Request body is larger than the limit');
	}
	return bytes;
}
