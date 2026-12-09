import type { Ref } from 'react';
import { FileIcon, FolderIcon } from '@/components/Icons';

// The faint rounded square that follows a dragged entry, for the mouse and for touch alike: the entry's own
// glyph (file or folder) and, for a selection, how many it stands for. One instance lives in the file manager;
// the mouse hands it to setDragImage, touch moves it by hand. Hidden until used.
export function DragGhost({ ref }: { ref: Ref<HTMLDivElement> }) {
	return (
		<div
			ref={ref}
			aria-hidden="true"
			style={{ opacity: 0, transform: 'translate3d(-200px,-200px,0)' }}
			className="pointer-events-none fixed left-0 top-0 z-[80] h-14 w-14 will-change-transform"
		>
			<div className="relative flex h-full w-full items-center justify-center rounded-2xl border-2 border-dashed border-blue-300 bg-blue-100/70 text-blue-700/80">
				<FolderIcon data-ghost-icon="directory" width={28} height={28} />
				<FileIcon data-ghost-icon="file" width={28} height={28} />
				<span
					data-ghost-count=""
					className="absolute -right-1.5 -top-1.5 hidden h-5 min-w-5 items-center justify-center rounded-full bg-blue-600/80 px-1 text-[11px] font-semibold leading-none text-white"
				/>
			</div>
		</div>
	);
}

export const GHOST_SIZE = 56;
const OFFSCREEN = 'translate3d(-200px,-200px,0)';

// Centered on the pointer or fingertip
export function ghostAt(x: number, y: number, scale = 1): string {
	return `translate3d(${x - GHOST_SIZE / 2}px,${y - GHOST_SIZE / 2}px,0)${scale === 1 ? '' : ` scale(${scale})`}`;
}

// The hold completed: the ghost pops up under the pointer
export function showGhost(ghost: HTMLElement, kind: 'file' | 'directory', count: number, x: number, y: number): void {
	configureGhost(ghost, kind, count);
	ghost.style.opacity = '1';
	ghost.style.transform = ghostAt(x, y);
	ghost.animate(
		[
			{ transform: ghostAt(x, y, 0.5), opacity: 0 },
			{ transform: ghostAt(x, y, 1.08), opacity: 1, offset: 0.7 },
			{ transform: ghostAt(x, y), opacity: 1 },
		],
		{ duration: 180, easing: 'ease-out' },
	);
}

export function hideGhost(ghost: HTMLElement): void {
	ghost.style.opacity = '0';
	ghost.style.transform = OFFSCREEN;
}

// Shows the glyph of the dragged entry; a count above one adds a badge
export function configureGhost(ghost: HTMLElement, kind: 'file' | 'directory', count: number): void {
	for (const icon of ghost.querySelectorAll<SVGElement>('[data-ghost-icon]')) {
		icon.style.display = icon.dataset.ghostIcon === kind ? '' : 'none';
	}
	const badge = ghost.querySelector<HTMLElement>('[data-ghost-count]');
	if (badge) {
		badge.textContent = String(count);
		badge.style.display = count > 1 ? 'flex' : 'none';
	}
}
