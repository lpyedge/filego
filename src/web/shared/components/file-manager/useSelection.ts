import { useCallback, useMemo, useRef, useState } from 'react';
import type { FileEntry } from '@/lib/files-api';

/** Row selection over the flat render order, with the anchor that shift-range selection extends from. */
export function useSelection(flatEntries: FileEntry[]) {
	const [selected, setSelected] = useState<string[]>([]);
	const anchorRef = useRef<number | null>(null);

	const selectedSet = useMemo(() => new Set(selected), [selected]);
	const selectedEntries = useMemo(() => flatEntries.filter((entry) => selectedSet.has(entry.path)), [flatEntries, selectedSet]);
	const allVisibleSelected = flatEntries.length > 0 && flatEntries.every((entry) => selectedSet.has(entry.path));
	const someVisibleSelected = flatEntries.some((entry) => selectedSet.has(entry.path));

	const clear = useCallback(() => {
		setSelected([]);
		anchorRef.current = null;
	}, []);

	const selectOnly = (entryPath: string, index: number) => {
		setSelected([entryPath]);
		anchorRef.current = index;
	};

	const togglePath = (entryPath: string, index: number) => {
		setSelected((current) => {
			const next = new Set(current);
			if (next.has(entryPath)) next.delete(entryPath);
			else next.add(entryPath);
			return [...next];
		});
		anchorRef.current = index;
	};

	const selectRangeTo = (index: number) => {
		const anchor = anchorRef.current ?? 0;
		const [from, to] = anchor < index ? [anchor, index] : [index, anchor];
		setSelected(flatEntries.slice(from, to + 1).map((entry) => entry.path));
	};

	const selectAllVisible = () => {
		setSelected(flatEntries.map((entry) => entry.path));
		anchorRef.current = flatEntries.length > 0 ? flatEntries.length - 1 : null;
	};

	return {
		selectedSet,
		selectedEntries,
		allVisibleSelected,
		someVisibleSelected,
		setSelected,
		clear,
		selectOnly,
		togglePath,
		selectRangeTo,
		selectAllVisible,
	};
}
