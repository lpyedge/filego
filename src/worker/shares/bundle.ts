/**
 * Streaming zip bundling for "download all": one attachment holding every currently
 * downloadable file of a share, with the manifest's display names (relative names keep
 * their folders). Entries are stored, not deflated, and sizes/CRCs travel in data
 * descriptors, so the response streams with constant memory no matter how large the
 * share is. Filenames are UTF-8 (flag bit 11); duplicate names are disambiguated.
 */

const LOCAL_HEADER = 0x04034b50;
const CENTRAL_HEADER = 0x02014b50;
const END_RECORD = 0x06054b50;
const DATA_DESCRIPTOR = 0x08074b50;

const CRC_TABLE = (() => {
	const table = new Uint32Array(256);
	for (let value = 0; value < 256; value++) {
		let entry = value;
		for (let bit = 0; bit < 8; bit++) entry = entry & 1 ? 0xedb88320 ^ (entry >>> 1) : entry >>> 1;
		table[value] = entry >>> 0;
	}
	return table;
})();

export function crc32Update(previous: number, chunk: Uint8Array): number {
	let crc = (previous ^ 0xffffffff) >>> 0;
	for (let index = 0; index < chunk.length; index++) crc = CRC_TABLE[(crc ^ chunk[index]) & 0xff] ^ (crc >>> 8);
	return (crc ^ 0xffffffff) >>> 0;
}

export interface BundleFile {
	name: string;
	size: number;
	body: ReadableStream<Uint8Array> | null;
	open?: () => Promise<ReadableStream<Uint8Array>>;
}

function u16(value: number): Uint8Array {
	const view = new DataView(new ArrayBuffer(2));
	view.setUint16(0, value, true);
	return new Uint8Array(view.buffer);
}

function u32(value: number): Uint8Array {
	const view = new DataView(new ArrayBuffer(4));
	view.setUint32(0, value >>> 0, true);
	return new Uint8Array(view.buffer);
}

function uniqueNames(names: string[]): string[] {
	const seen = new Set<string>();
	return names.map((name) => {
		if (!seen.has(name)) {
			seen.add(name);
			return name;
		}
		const dot = name.lastIndexOf('.');
		const stem = dot > 0 ? name.slice(0, dot) : name;
		const suffix = dot > 0 ? name.slice(dot) : '';
		let counter = 2;
		while (seen.has(`${stem} (${counter})${suffix}`)) counter++;
		const unique = `${stem} (${counter})${suffix}`;
		seen.add(unique);
		return unique;
	});
}

/** Streams a complete zip archive for the given files. The caller guarantees sizes. */
export function zipStream(files: BundleFile[]): { body: ReadableStream<Uint8Array>; fileCount: number } {
	const names = uniqueNames(files.map((file) => file.name));
	let offset = 0;
	const central: { record: Uint8Array }[] = [];

	let activeReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
	let cancelled = false;
	const chunks = (async function* () {
		const count = (chunk: Uint8Array) => {
			offset += chunk.byteLength;
			return chunk;
		};
		try {
			for (let index = 0; index < files.length; index++) {
				if (cancelled) return;
				const file = files[index];
				const body = file.body ?? (await file.open?.());
				if (!body) throw new Error('missing body');
				const reader = body.getReader();
				activeReader = reader;
				const name = new TextEncoder().encode(names[index]);
				const localHeaderOffset = offset;
				let crc = 0;
				let size = 0;
				try {
					if (cancelled) return;
					// Local header: UTF-8 + data descriptor, method stored.
					yield count(
						new Uint8Array([
							...u32(LOCAL_HEADER),
							...u16(20),
							...u16(0x0808),
							...u16(0),
							...u16(0),
							...u16(0),
							...u32(0),
							...u32(0),
							...u32(0),
							...u16(name.length),
							...u16(0),
						]),
					);
					yield count(name);
					while (!cancelled) {
						const { done, value } = await reader.read();
						if (done) break;
						if (value) {
							crc = crc32Update(crc, value);
							size += value.byteLength;
							yield count(value);
						}
					}
				} finally {
					await reader.cancel().catch(() => undefined);
					reader.releaseLock();
					activeReader = undefined;
				}
				if (cancelled) return;
				if (size !== file.size) throw new Error('size changed while bundling');
				yield count(new Uint8Array([...u32(DATA_DESCRIPTOR), ...u32(crc), ...u32(size), ...u32(size)]));
				const header = new Uint8Array([
					...u32(CENTRAL_HEADER),
					...u16(20),
					...u16(20),
					...u16(0x0808),
					...u16(0),
					...u16(0),
					...u16(0),
					...u32(crc),
					...u32(size),
					...u32(size),
					...u16(name.length),
					...u16(0),
					...u16(0),
					...u16(0),
					...u16(0),
					...u32(0),
					...u32(localHeaderOffset),
				]);
				const record = new Uint8Array(header.length + name.length);
				record.set(header);
				record.set(name, header.length);
				central.push({ record });
			}
			const centralStart = offset;
			let centralSize = 0;
			for (const { record } of central) {
				yield count(record);
				centralSize += record.byteLength;
			}
			yield count(
				new Uint8Array([
					...u32(END_RECORD),
					...u16(0),
					...u16(0),
					...u16(files.length),
					...u16(files.length),
					...u32(centralSize),
					...u32(centralStart),
					...u16(0),
				]),
			);
		} finally {
			// Existing callers may have supplied already-open streams.
			for (const file of files) if (file.body && !file.body.locked) await file.body.cancel().catch(() => undefined);
		}
	})();
	const stream = new ReadableStream<Uint8Array>({
		async pull(controller) {
			const next = await chunks.next();
			if (cancelled) return;
			if (next.done) controller.close();
			else controller.enqueue(next.value);
		},
		async cancel() {
			cancelled = true;
			await activeReader?.cancel().catch(() => undefined);
			await chunks.return(undefined);
		},
	});
	return { body: stream, fileCount: files.length };
}
