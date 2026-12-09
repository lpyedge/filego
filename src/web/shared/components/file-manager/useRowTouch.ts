import { useEffect, useRef, useState } from 'react';
import { ghostAt, hideGhost, showGhost } from './DragGhost';
import { markShareDropOver, shareDropTargetAt } from '@/lib/share-drag';

const HOLD_MS = 300;
const SCROLL_SLOP_PX = 10;

type Phase = 'idle' | 'pressing' | 'dragging';

interface RowTouchOptions {
	enabled: boolean;
	ghost: () => HTMLElement | null;
	// What the ghost stands for, read when the hold completes (the row's entry, or the whole selection)
	describe: () => { kind: 'file' | 'directory'; count: number };
	onDrop: () => void;
}

/**
 * Touch counterpart of the mouse drag on a desktop: press and hold a row, a faint square with the entry's
 * glyph pops up under the finger and follows it; let go over the share bubble to add the entry, anywhere else
 * to cancel. Scrolling still works because moving before the hold completes cancels it. Native listeners are
 * used because holding the page still while dragging needs a non-passive touchmove, and the ghost is moved
 * with a transform directly (no re-render per move) to keep it glued to the finger.
 */
export function useRowTouch({ enabled, ghost, describe, onDrop }: RowTouchOptions) {
	const [row, setRow] = useState<HTMLLIElement | null>(null);
	// True from the moment the hold completes: the source row dims
	const [holding, setHolding] = useState(false);
	const phase = useRef<Phase>('idle');
	const origin = useRef({ x: 0, y: 0 });
	const last = useRef({ x: 0, y: 0 });
	const timer = useRef<number | null>(null);
	const frame = useRef<number | null>(null);
	const hover = useRef<HTMLElement | null>(null);
	const latest = useRef({ enabled, ghost, describe, onDrop });
	latest.current = { enabled, ghost, describe, onDrop };

	useEffect(() => {
		if (!row) return;
		const place = () => {
			frame.current = null;
			const el = latest.current.ghost();
			if (!el) return;
			el.style.transform = ghostAt(last.current.x, last.current.y);
			hover.current = markShareDropOver(shareDropTargetAt(last.current.x, last.current.y), hover.current);
		};
		const settle = (target: HTMLElement | null) => {
			const el = latest.current.ghost();
			if (!el) return;
			// Into the bubble it was dropped on, or simply gone
			const rect = target?.getBoundingClientRect();
			const end = rect
				? ghostAt(rect.left + rect.width / 2, rect.top + rect.height / 2, 0.35)
				: ghostAt(last.current.x, last.current.y, 0.6);
			const fly = el.animate(
				[
					{ transform: el.style.transform, opacity: 1 },
					{ transform: end, opacity: 0 },
				],
				{
					duration: rect ? 220 : 140,
					easing: 'ease-out',
				},
			);
			el.style.opacity = '0';
			fly.onfinish = () => {
				if (phase.current === 'idle') hideGhost(el);
			};
		};
		const reset = () => {
			if (timer.current !== null) window.clearTimeout(timer.current);
			if (frame.current !== null) cancelAnimationFrame(frame.current);
			timer.current = frame.current = null;
			phase.current = 'idle';
			setHolding(false);
			hover.current = markShareDropOver(null, hover.current);
		};
		const arm = () => {
			timer.current = null;
			const el = latest.current.ghost();
			if (!el) return reset();
			phase.current = 'dragging';
			setHolding(true);
			try {
				navigator.vibrate?.(10);
			} catch {
				// vibration is best-effort
			}
			const { kind, count } = latest.current.describe();
			showGhost(el, kind, count, last.current.x, last.current.y);
		};
		const onStart = (event: TouchEvent) => {
			reset();
			if (!latest.current.enabled || event.touches.length !== 1) return;
			const touch = event.touches[0];
			origin.current = last.current = { x: touch.clientX, y: touch.clientY };
			phase.current = 'pressing';
			timer.current = window.setTimeout(arm, HOLD_MS);
		};
		const onMove = (event: TouchEvent) => {
			const touch = event.touches[0];
			if (!touch || phase.current === 'idle') return;
			last.current = { x: touch.clientX, y: touch.clientY };
			if (phase.current === 'pressing') {
				// The finger moved before the hold finished: an ordinary scroll
				if (Math.hypot(touch.clientX - origin.current.x, touch.clientY - origin.current.y) > SCROLL_SLOP_PX) reset();
				return;
			}
			event.preventDefault();
			frame.current ??= requestAnimationFrame(place);
		};
		const onEnd = (event: TouchEvent) => {
			const dragging = phase.current === 'dragging';
			const target = dragging ? shareDropTargetAt(last.current.x, last.current.y) : null;
			reset();
			if (!dragging) return;
			event.preventDefault(); // no click after the hold
			settle(target);
			if (target) latest.current.onDrop();
		};
		const onCancel = () => {
			const dragging = phase.current === 'dragging';
			reset();
			if (dragging) settle(null);
		};
		row.addEventListener('touchstart', onStart, { passive: true });
		row.addEventListener('touchmove', onMove, { passive: false });
		row.addEventListener('touchend', onEnd);
		row.addEventListener('touchcancel', onCancel);
		return () => {
			reset();
			row.removeEventListener('touchstart', onStart);
			row.removeEventListener('touchmove', onMove);
			row.removeEventListener('touchend', onEnd);
			row.removeEventListener('touchcancel', onCancel);
		};
	}, [row]);

	// A touch long press also raises `contextmenu` on some browsers; there is no long-press menu on touch
	// (the row's More button has it), so while a touch is in progress that event is simply swallowed
	const touching = () => phase.current !== 'idle';

	return { ref: setRow, holding, touching };
}
