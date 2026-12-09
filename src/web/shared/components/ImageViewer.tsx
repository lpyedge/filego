import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { Button } from '@/components/ui';
import { useI18n } from '@/i18n/I18nProvider';
import { clampZoom as clamp, distance, wheelFactor } from '@/lib/view-zoom';

interface ImageViewerProps {
	src: string;
	name: string;
	/** step to the neighbouring image; absent when there is none in that direction */
	onPrevious?: () => void;
	onNext?: () => void;
}

// The point of the image that must stay under the pointer while zooming: a fraction of the frame plus the pointer's
// offset inside the scroll box.
interface Anchor {
	fx: number;
	fy: number;
	px: number;
	py: number;
}

// Fit/actual-size/zoom/rotate for one image. The wheel (or a trackpad pinch) zooms around the pointer, dragging pans,
// two fingers pinch, double-click toggles fit and 100%. The focused box also takes + - 0 1 r, and the arrow keys step
// to the neighbouring image whenever the picture is not wider than the box (otherwise they scroll it).
export function ImageViewer({ src, name, onPrevious, onNext }: ImageViewerProps) {
	const { t } = useI18n();
	const box = useRef<HTMLDivElement>(null);
	const frame = useRef<HTMLDivElement>(null);
	const drag = useRef<{ x: number; y: number; left: number; top: number } | null>(null);
	const pointers = useRef(new Map<number, { x: number; y: number }>());
	const pinch = useRef<{ start: number; zoom: number } | null>(null);
	const anchor = useRef<Anchor | null>(null);
	// touch gesture bookkeeping: whether a second finger joined, and the last tap for double-tap detection
	const touched = useRef({ multi: false, lastTap: 0, tapX: 0, tapY: 0 });
	const latest = useRef({ zoom: 1, fit: 1 });
	const [natural, setNatural] = useState<{ width: number; height: number } | null>(null);
	const [zoom, setZoom] = useState(1);
	const [turns, setTurns] = useState(0);
	const [failed, setFailed] = useState(false);

	const sideways = turns % 2 !== 0;
	const fitZoom = useCallback((size: { width: number; height: number }, quarter: boolean) => {
		const available = box.current;
		if (!available) return 1;
		const width = quarter ? size.height : size.width;
		const height = quarter ? size.width : size.height;
		return Math.min(1, (available.clientWidth - 2) / width, (available.clientHeight - 2) / height);
	}, []);
	const fitValue = natural ? fitZoom(natural, sideways) : 1;
	latest.current = { zoom, fit: fitValue };

	// Zoom to `next`, keeping the image point under (clientX, clientY) — or the box centre — where it is.
	const zoomTo = useCallback((next: number, clientX?: number, clientY?: number) => {
		const area = box.current;
		const image = frame.current;
		if (area && image) {
			const areaRect = area.getBoundingClientRect();
			const rect = image.getBoundingClientRect();
			const px = (clientX ?? areaRect.left + area.clientWidth / 2) - areaRect.left;
			const py = (clientY ?? areaRect.top + area.clientHeight / 2) - areaRect.top;
			anchor.current = {
				fx: rect.width ? (areaRect.left + px - rect.left) / rect.width : 0.5,
				fy: rect.height ? (areaRect.top + py - rect.top) / rect.height : 0.5,
				px,
				py,
			};
		}
		setZoom(clamp(next));
	}, []);

	// After the frame resized, scroll so the anchored point is back under the pointer.
	useLayoutEffect(() => {
		const point = anchor.current;
		const area = box.current;
		const image = frame.current;
		anchor.current = null;
		if (!point || !area || !image) return;
		const areaRect = area.getBoundingClientRect();
		const rect = image.getBoundingClientRect();
		area.scrollLeft += rect.left + point.fx * rect.width - (areaRect.left + point.px);
		area.scrollTop += rect.top + point.fy * rect.height - (areaRect.top + point.py);
	}, [zoom]);

	// the keyboard shortcuts act on the box, so it takes focus as the viewer opens
	// (a frame later, after the dialog has placed its own initial focus)
	useEffect(() => {
		const frameId = requestAnimationFrame(() => box.current?.focus());
		return () => cancelAnimationFrame(frameId);
	}, []);

	// React registers wheel listeners as passive, which cannot cancel the page scroll, so this one is attached by hand.
	useEffect(() => {
		const area = box.current;
		if (!area) return;
		const onWheel = (event: WheelEvent) => {
			event.preventDefault();
			zoomTo(latest.current.zoom * wheelFactor(event.deltaY, event.deltaMode, event.ctrlKey), event.clientX, event.clientY);
		};
		area.addEventListener('wheel', onWheel, { passive: false });
		return () => area.removeEventListener('wheel', onWheel);
	}, [zoomTo, failed]);

	const fit = () => natural && setZoom(fitValue);
	const rotate = () => setTurns((value) => value + 1);
	const lastToggle = useRef(0);
	const toggleFit = (event: { clientX: number; clientY: number }) => {
		// a touch double-tap raises both our tap detector and the browser's dblclick: act once
		const now = performance.now();
		if (now - lastToggle.current < 300) return;
		lastToggle.current = now;
		const atFit = Math.abs(latest.current.zoom - latest.current.fit) < 0.01;
		zoomTo(atFit ? 1 : latest.current.fit, event.clientX, event.clientY);
	};

	const onKeyDown = (event: KeyboardEvent) => {
		const area = box.current;
		const roomy = area ? area.scrollWidth > area.clientWidth + 1 : false;
		if (event.key === '+' || event.key === '=') zoomTo(zoom * 1.25);
		else if (event.key === '-') zoomTo(zoom / 1.25);
		else if (event.key === '0') fit();
		else if (event.key === '1') zoomTo(1);
		else if (event.key.toLowerCase() === 'r') rotate();
		else if (event.key === 'ArrowLeft' && !roomy && onPrevious) onPrevious();
		else if (event.key === 'ArrowRight' && !roomy && onNext) onNext();
		else return;
		event.preventDefault();
	};

	const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
		if (!box.current || (event.pointerType === 'mouse' && event.button !== 0)) return;
		pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
		try {
			box.current.setPointerCapture(event.pointerId);
		} catch {
			// the pointer already ended; the gesture still works from move events that reach the box
		}
		if (pointers.current.size > 1) touched.current.multi = true;
		else touched.current.multi = false;
		if (pointers.current.size === 2) {
			const [a, b] = [...pointers.current.values()];
			pinch.current = { start: distance(a, b), zoom };
			drag.current = null;
		} else {
			drag.current = { x: event.clientX, y: event.clientY, left: box.current.scrollLeft, top: box.current.scrollTop };
		}
	};
	const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
		if (pointers.current.has(event.pointerId)) pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
		if (pinch.current && pointers.current.size === 2) {
			const [a, b] = [...pointers.current.values()];
			if (pinch.current.start > 0) zoomTo(pinch.current.zoom * (distance(a, b) / pinch.current.start), (a.x + b.x) / 2, (a.y + b.y) / 2);
			return;
		}
		if (!drag.current || !box.current) return;
		box.current.scrollLeft = drag.current.left - (event.clientX - drag.current.x);
		box.current.scrollTop = drag.current.top - (event.clientY - drag.current.y);
	};
	const onPointerEnd = (event: PointerEvent<HTMLDivElement>) => {
		const start = drag.current;
		const single = event.type === 'pointerup' && event.pointerType === 'touch' && pointers.current.size === 1 && !touched.current.multi;
		if (single && start) {
			const dx = event.clientX - start.x;
			const dy = event.clientY - start.y;
			const area = box.current;
			if (Math.abs(dx) < 10 && Math.abs(dy) < 10) {
				// two quick taps in one place toggle fit and 100%, as double-click does for a mouse
				const now = event.timeStamp;
				const tap = touched.current;
				if (now - tap.lastTap < 350 && Math.hypot(event.clientX - tap.tapX, event.clientY - tap.tapY) < 30) {
					tap.lastTap = 0;
					toggleFit(event);
				} else {
					Object.assign(tap, { lastTap: now, tapX: event.clientX, tapY: event.clientY });
				}
			} else if (area && area.scrollWidth <= area.clientWidth + 1 && Math.abs(dx) > 60 && Math.abs(dx) > 2 * Math.abs(dy)) {
				// a horizontal swipe on a picture that fits the width steps to the neighbour
				if (dx > 0) onPrevious?.();
				else onNext?.();
			}
		}
		pointers.current.delete(event.pointerId);
		pinch.current = null;
		// a finger left over after a pinch continues as a pan from where it is now
		const rest = [...pointers.current.values()][0];
		drag.current = rest && box.current ? { x: rest.x, y: rest.y, left: box.current.scrollLeft, top: box.current.scrollTop } : null;
	};

	const width = natural ? natural.width * zoom : 0;
	const height = natural ? natural.height * zoom : 0;
	// the rotated image occupies swapped dimensions, so the scroll area follows the visible shape
	const frameWidth = sideways ? height : width;
	const frameHeight = sideways ? width : height;

	return (
		<div>
			<div className="mb-2 flex flex-wrap items-center gap-2">
				<Button size="sm" ariaLabel={t('myfiles.zoomOut')} title={`${t('myfiles.zoomOut')} (-)`} onClick={() => zoomTo(zoom / 1.25)}>
					−
				</Button>
				<Button size="sm" ariaLabel={t('myfiles.zoomIn')} title={`${t('myfiles.zoomIn')} (+)`} onClick={() => zoomTo(zoom * 1.25)}>
					+
				</Button>
				<Button size="sm" title={`${t('myfiles.zoomFit')} (0)`} onClick={fit}>
					{t('myfiles.zoomFit')}
				</Button>
				<Button size="sm" title={`${t('myfiles.zoomActual')} (1)`} onClick={() => zoomTo(1)}>
					{t('myfiles.zoomActual')}
				</Button>
				<Button size="sm" title={`${t('myfiles.rotate')} (R)`} onClick={rotate}>
					{t('myfiles.rotate')}
				</Button>
				{natural && (
					<span className="ml-auto text-xs tabular-nums text-gray-500" aria-live="polite">
						{t('myfiles.imageInfo', { width: natural.width, height: natural.height, zoom: Math.round(zoom * 100) })}
					</span>
				)}
			</div>
			<div
				ref={box}
				tabIndex={0}
				role="group"
				aria-label={name}
				onKeyDown={onKeyDown}
				onPointerDown={onPointerDown}
				onPointerMove={onPointerMove}
				onPointerUp={onPointerEnd}
				onPointerCancel={onPointerEnd}
				onDoubleClick={toggleFit}
				className="flex h-[min(60dvh,36rem)] cursor-grab touch-none overflow-auto rounded-md border border-gray-200 bg-[repeating-conic-gradient(#f3f4f6_0%_25%,#fff_0%_50%)] bg-[length:16px_16px] focus-visible:outline-2 focus-visible:outline-blue-500 active:cursor-grabbing"
			>
				{failed ? (
					<p className="p-4 text-sm text-red-700" role="alert">
						{name}
					</p>
				) : (
					<div
						ref={frame}
						className="relative m-auto shrink-0"
						style={{ width: natural ? frameWidth : undefined, height: natural ? frameHeight : undefined }}
					>
						<img
							src={src}
							alt={name}
							draggable={false}
							onLoad={(event) => {
								const image = event.currentTarget;
								const size = { width: image.naturalWidth, height: image.naturalHeight };
								setNatural(size);
								setZoom(fitZoom(size, false));
							}}
							onError={() => setFailed(true)}
							className="absolute left-1/2 top-1/2 max-w-none select-none"
							style={{
								width: natural ? width : undefined,
								height: natural ? height : undefined,
								transform: `translate(-50%, -50%) rotate(${turns * 90}deg)`,
							}}
						/>
					</div>
				)}
			</div>
		</div>
	);
}
