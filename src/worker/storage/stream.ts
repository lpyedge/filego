/**
 * Send a known-length body without buffering it. Workerd ignores a manually set
 * Content-Length on arbitrary streams: FixedLengthStream both supplies the length
 * and rejects short/overlong bodies. The Node caller provides Content-Length itself.
 * The pipe and the consumer must run together to preserve backpressure.
 */
export async function sendSizedStream<T>(
	body: ReadableStream<Uint8Array>,
	size: number,
	send: (stream: ReadableStream<Uint8Array>) => Promise<T>,
): Promise<T> {
	let transferred = 0;
	const stream =
		typeof FixedLengthStream === 'function'
			? new FixedLengthStream(size)
			: new TransformStream<Uint8Array, Uint8Array>({
					transform(chunk, controller) {
						transferred += chunk.byteLength;
						if (transferred > size) throw new Error('Body exceeds declared length');
						controller.enqueue(chunk);
					},
					flush() {
						if (transferred !== size) throw new Error('Body does not match declared length');
					},
				});
	const abort = new AbortController();
	const piping = body.pipeTo(stream.writable, { signal: AbortSignal.any([abort.signal, AbortSignal.timeout(30 * 60_000)]) });
	try {
		// Resolve only after both the write and length verification have succeeded.
		const [result] = await Promise.all([Promise.resolve().then(() => send(stream.readable)), piping]);
		return result;
	} catch (error) {
		abort.abort();
		if (!stream.readable.locked) void stream.readable.cancel().catch(() => undefined);
		throw error;
	}
}
