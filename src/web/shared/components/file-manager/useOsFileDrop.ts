import { useRef, useState } from 'react';
import type React from 'react';
import { collectDroppedTree } from '@/lib/drop-upload';

type DroppedTree = Awaited<ReturnType<typeof collectDroppedTree>>;

// Only real OS file drags arm the dropzone: internal row drags (the share composer
// payload) never carry Files, so manager-to-composer drags keep working untouched.
const hasOsFiles = (event: React.DragEvent) => Array.from(event.dataTransfer.types ?? []).includes('Files');

/** Drop target for files dragged in from the OS. `enabled` gates every event; `onDropTree` receives what was dropped. */
export function useOsFileDrop(enabled: boolean, onDropTree: (dropped: DroppedTree) => Promise<void>) {
	const [isDragOver, setIsDragOver] = useState(false);
	// Nested dragenter/dragleave events while an OS drag hovers the file area
	const dragDepthRef = useRef(0);

	const onDragEnter = (event: React.DragEvent) => {
		if (!enabled || !hasOsFiles(event)) return;
		event.preventDefault();
		dragDepthRef.current += 1;
		setIsDragOver(true);
	};

	const onDragOver = (event: React.DragEvent) => {
		if (!enabled || !hasOsFiles(event)) return;
		// Required on every move, or the browser refuses the drop
		event.preventDefault();
	};

	const onDragLeave = () => {
		if (dragDepthRef.current === 0) return;
		dragDepthRef.current -= 1;
		if (dragDepthRef.current === 0) setIsDragOver(false);
	};

	const onDrop = async (event: React.DragEvent) => {
		dragDepthRef.current = 0;
		setIsDragOver(false);
		if (!enabled || !hasOsFiles(event)) return;
		event.preventDefault();
		const traversed = await collectDroppedTree(event.dataTransfer.items);
		await onDropTree(
			traversed.files.length > 0 || traversed.dirs.length > 0
				? traversed
				: { dirs: [], files: Array.from(event.dataTransfer.files).map((file) => ({ dir: '', file })) },
		);
	};

	return { isDragOver, onDragEnter, onDragOver, onDragLeave, onDrop };
}
