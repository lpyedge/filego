// The contract between My Files (drag source) and the share composer (drop target).
// Desktop drags carry the entries in a DataTransfer payload. Touch has no HTML5 drag, so a long-pressed row
// (useRowTouch) is dragged by hand and hit-tested against elements marked with SHARE_DROP_ATTR.
export const SHARE_ENTRIES_MIME = 'application/x-filego-entries';
export const SHARE_DROP_ATTR = 'data-share-drop';
export const SHARE_DROP_OVER_ATTR = 'data-share-over';

export interface ShareDragItem {
	path: string;
	name: string;
	kind: 'file' | 'directory';
}

export function hasShareEntries(transfer: DataTransfer): boolean {
	return Array.from(transfer.types ?? []).includes(SHARE_ENTRIES_MIME);
}

export function parseShareEntries(transfer: DataTransfer): { storageId: string; items: ShareDragItem[] } | null {
	const raw = transfer.getData(SHARE_ENTRIES_MIME);
	if (!raw) return null;
	try {
		const parsed = JSON.parse(raw) as { storageId?: unknown; paths?: unknown };
		if (typeof parsed.storageId !== 'string' || !Array.isArray(parsed.paths)) return null;
		const items = parsed.paths.filter(
			(item): item is ShareDragItem =>
				typeof item === 'object' &&
				item !== null &&
				typeof (item as { path?: unknown }).path === 'string' &&
				typeof (item as { name?: unknown }).name === 'string' &&
				((item as { kind?: unknown }).kind === 'file' || (item as { kind?: unknown }).kind === 'directory'),
		);
		return items.length > 0 ? { storageId: parsed.storageId, items } : null;
	} catch {
		// A foreign drag payload is not ours
		return null;
	}
}

export function shareDropTargetAt(x: number, y: number): HTMLElement | null {
	return document.elementFromPoint(x, y)?.closest<HTMLElement>(`[${SHARE_DROP_ATTR}]`) ?? null;
}

// Highlights the drop target under a touch drag (styled by the target through the data attribute)
export function markShareDropOver(target: HTMLElement | null, previous: HTMLElement | null): HTMLElement | null {
	if (previous !== target) {
		previous?.removeAttribute(SHARE_DROP_OVER_ATTR);
		target?.setAttribute(SHARE_DROP_OVER_ATTR, 'true');
	}
	return target;
}
