/**
 * Copies text to the clipboard. Resolves false when the browser has no usable clipboard (for example
 * an insecure origin, where `navigator.clipboard` is undefined) or the write was refused, so callers
 * only show "copied" when it really happened instead of throwing inside a click handler.
 */
export async function copyText(text: string): Promise<boolean> {
	try {
		if (!navigator.clipboard?.writeText) return false;
		await navigator.clipboard.writeText(text);
		return true;
	} catch {
		return false;
	}
}
