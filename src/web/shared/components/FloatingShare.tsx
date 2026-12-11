import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { IconButton } from '@/components/IconButton';
import { ChevronDownIcon, ShareIcon } from '@/components/Icons';
import { SHARE_DROP_ATTR, hasShareEntries, parseShareEntries, type ShareDragItem } from '@/lib/share-drag';
import { useI18n } from '@/i18n/I18nProvider';

const BUBBLE_W = 48;
const BUBBLE_H = 48;
const MARGIN = 12;
const KEY_STEP = 15;
const DRAG_SLOP = 6;
const STORAGE_KEY = 'filego.shareBubble';

interface Point {
	x: number;
	y: number;
}

function clamp({ x, y }: Point): Point {
	return {
		x: Math.min(Math.max(MARGIN, x), Math.max(MARGIN, window.innerWidth - BUBBLE_W - MARGIN)),
		y: Math.min(Math.max(MARGIN, y), Math.max(MARGIN, window.innerHeight - BUBBLE_H - MARGIN)),
	};
}

function initialPosition(): Point {
	try {
		const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null') as Partial<Point> | null;
		if (saved && typeof saved.x === 'number' && typeof saved.y === 'number') return clamp({ x: saved.x, y: saved.y });
	} catch {
		// A blocked or corrupt store just means the default spot
	}
	return clamp({ x: window.innerWidth, y: window.innerHeight - 160 });
}

interface FloatingShareProps {
	title: string;
	// Entries already waiting in the share: shown as the bubble's badge
	count: number;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	// My Files entries dropped on the bubble or the open panel (HTML5 drag; touch uses ShareDragChip)
	onEntries: (storageId: string, items: ShareDragItem[]) => void;
	children: ReactNode;
}

/**
 * The share composer on a small screen: a bubble that floats above every page, can be dragged anywhere
 * (and snaps to the nearest side), takes My Files entries dropped on it, and opens into a panel with the
 * full composer. Tapping the bubble opens it; the panel's header button shrinks it back.
 */
export function FloatingShare({ title, count, open, onOpenChange, onEntries, children }: FloatingShareProps) {
	const { t } = useI18n();
	const [position, setPosition] = useState<Point>(initialPosition);
	const [dragging, setDragging] = useState(false);
	const [over, setOver] = useState(false);
	const [announce, setAnnounce] = useState('');
	const origin = useRef<{ pointer: Point; offset: Point; moved: boolean } | null>(null);
	const suppressClick = useRef(false);
	const bubbleRef = useRef<HTMLButtonElement>(null);
	const wasOpen = useRef(open);
	const previousCount = useRef(count);
	// A short pulse when an entry lands in the share while the bubble is collapsed
	useEffect(() => {
		if (count > previousCount.current) {
			bubbleRef.current?.animate([{ scale: '1' }, { scale: '1.18' }, { scale: '1' }], { duration: 260, easing: 'ease-out' });
		}
		previousCount.current = count;
	}, [count]);

	const persist = useCallback((next: Point) => {
		try {
			localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
		} catch {
			// best effort
		}
	}, []);

	// Keep the bubble reachable after rotation or a keyboard-driven viewport change
	useEffect(() => {
		const onResize = () => setPosition((current) => clamp(current));
		window.addEventListener('resize', onResize);
		return () => window.removeEventListener('resize', onResize);
	}, []);

	// Collapsing hands focus back to the bubble the user opened it from
	useLayoutEffect(() => {
		if (wasOpen.current && !open) bubbleRef.current?.focus();
		wasOpen.current = open;
	}, [open]);

	const onPointerDown = (event: PointerEvent<HTMLButtonElement>) => {
		if (event.button !== 0) return;
		origin.current = {
			pointer: { x: event.clientX, y: event.clientY },
			offset: { x: event.clientX - position.x, y: event.clientY - position.y },
			moved: false,
		};
		event.currentTarget.setPointerCapture(event.pointerId);
	};

	const onPointerMove = (event: PointerEvent<HTMLButtonElement>) => {
		const start = origin.current;
		if (!start || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
		if (!start.moved && Math.hypot(event.clientX - start.pointer.x, event.clientY - start.pointer.y) < DRAG_SLOP) return;
		start.moved = true;
		setDragging(true);
		setPosition(clamp({ x: event.clientX - start.offset.x, y: event.clientY - start.offset.y }));
	};

	const finishDrag = () => {
		const start = origin.current;
		origin.current = null;
		if (!start?.moved) return;
		// The click that follows a drag must not toggle the panel
		suppressClick.current = true;
		window.setTimeout(() => (suppressClick.current = false), 0);
		setDragging(false);
		setPosition((current) => {
			const snapped = clamp({ x: current.x + BUBBLE_W / 2 < window.innerWidth / 2 ? 0 : window.innerWidth, y: current.y });
			persist(snapped);
			return snapped;
		});
	};

	const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
		const step: Record<string, Point> = {
			ArrowLeft: { x: -KEY_STEP, y: 0 },
			ArrowRight: { x: KEY_STEP, y: 0 },
			ArrowUp: { x: 0, y: -KEY_STEP },
			ArrowDown: { x: 0, y: KEY_STEP },
		};
		const delta = step[event.key];
		if (!delta) return;
		event.preventDefault();
		const next = clamp({ x: position.x + delta.x, y: position.y + delta.y });
		setPosition(next);
		persist(next);
		setAnnounce(t('share.bubbleMoved'));
		window.setTimeout(() => setAnnounce(''), 1000);
	};

	const dropProps = {
		[SHARE_DROP_ATTR]: '',
		onDragOver: (event: React.DragEvent) => {
			if (!hasShareEntries(event.dataTransfer)) return;
			event.preventDefault();
			setOver(true);
		},
		onDragLeave: () => setOver(false),
		onDrop: (event: React.DragEvent) => {
			setOver(false);
			const dropped = parseShareEntries(event.dataTransfer);
			if (!dropped) return;
			event.preventDefault();
			onEntries(dropped.storageId, dropped.items);
		},
	};

	return (
		<>
			<p role="status" className="sr-only">
				{announce}
			</p>
			{open ? (
				<section
					aria-label={title}
					{...dropProps}
					// Covers the page below the sticky header (h-14 + 1px border), so the header stays in view
					className={`fixed inset-x-0 bottom-0 top-[calc(3.5rem+1px)] z-40 flex flex-col overflow-hidden bg-white pb-[env(safe-area-inset-bottom)] ${
						over ? 'ring-2 ring-inset ring-blue-500' : ''
					} data-[share-over=true]:ring-2 data-[share-over=true]:ring-inset data-[share-over=true]:ring-blue-500`}
				>
					<div className="flex shrink-0 items-center justify-between gap-2 border-b border-gray-100 py-1.5 pl-4 pr-2">
						<h2 className="text-base font-semibold text-gray-900">{title}</h2>
						<IconButton label={t('share.collapse')} onClick={() => onOpenChange(false)} align="right">
							<ChevronDownIcon />
						</IconButton>
					</div>
					<div className="overflow-y-auto overscroll-contain p-4">{children}</div>
				</section>
			) : (
				<button
					ref={bubbleRef}
					type="button"
					{...dropProps}
					aria-label={t('share.expand', { count })}
					title={t('share.expand', { count })}
					aria-expanded={false}
					onPointerDown={onPointerDown}
					onPointerMove={onPointerMove}
					onPointerUp={finishDrag}
					onPointerCancel={finishDrag}
					onKeyDown={onKeyDown}
					onClick={() => {
						if (!suppressClick.current) onOpenChange(true);
					}}
					style={{ left: position.x, top: position.y, width: BUBBLE_W, height: BUBBLE_H }}
					className={`fixed z-40 flex touch-none select-none flex-col items-center justify-center rounded-xl border-2 border-dashed border-blue-400 bg-white/95 text-blue-700 shadow-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 ${
						dragging ? 'cursor-grabbing' : 'cursor-grab transition-[left] duration-200 ease-out'
					} data-[share-over=true]:border-solid data-[share-over=true]:bg-blue-50 ${over ? 'border-solid bg-blue-50' : ''}`}
				>
					<ShareIcon width={20} height={20} />
					<span aria-hidden="true" className="text-[9px] leading-3">
						{t('share.bubbleLabel')}
					</span>
					{count > 0 && (
						<span className="absolute -right-1.5 -top-1.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-blue-600 px-1 text-[10px] font-semibold leading-none text-white">
							{count}
						</span>
					)}
				</button>
			)}
		</>
	);
}
