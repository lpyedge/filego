export const ROW_BYTES = 16;

/** One hex dump row: offset, 16 bytes in two groups of eight, printable ASCII */
export function hexRow(bytes: Uint8Array, offset: number): string {
	const cells: string[] = [];
	let ascii = '';
	for (let i = 0; i < ROW_BYTES; i++) {
		if (i === 8) cells.push('');
		if (i < bytes.length) {
			cells.push(bytes[i].toString(16).padStart(2, '0'));
			ascii += bytes[i] >= 0x20 && bytes[i] < 0x7f ? String.fromCharCode(bytes[i]) : '.';
		} else {
			cells.push('  ');
		}
	}
	return `${offset.toString(16).padStart(8, '0')}  ${cells.join(' ')}  |${ascii}|`;
}

export function parseOffset(text: string): number | null {
	const value = text.trim();
	if (/^0x[0-9a-f]+$/i.test(value)) return parseInt(value.slice(2), 16);
	if (/^\d+$/.test(value)) return parseInt(value, 10);
	return null;
}
