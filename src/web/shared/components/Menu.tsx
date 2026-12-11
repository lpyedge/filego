import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { IconButton } from '@/components/IconButton';
import { MoreIcon } from '@/components/Icons';
import { Button } from '@/components/ui';
import { useCompact } from '@/hooks/useCompact';

export interface MenuItem {
	id: string;
	label: string;
	icon?: ReactNode;
	// A file download is a real link so the browser's own download handling applies
	href?: string;
	download?: string;
	danger?: boolean;
	disabled?: boolean;
	onSelect?: () => void;
}

interface MenuProps {
	// The accessible name of the menu itself
	label: string;
	items: MenuItem[];
	// Viewport coordinates where the menu opens (the pointer for right-click/long-press,
	// the trigger's bottom-left corner for a "more" button)
	position: { x: number; y: number };
	onClose: () => void;
	// Where focus returns after the menu closes, normally the control that opened it
	returnFocus?: HTMLElement | null;
}

const MENU_WIDTH = 224; // 14rem
const VIEWPORT_MARGIN = 8;

function itemClass(item: MenuItem): string {
	const base =
		'flex min-h-11 w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-sm transition-colors focus-visible:outline-2 focus-visible:outline-blue-500';
	if (item.disabled) return `${base} cursor-not-allowed text-gray-400`;
	if (item.danger) return `${base} text-red-700 hover:bg-red-50`;
	return `${base} text-gray-700 hover:bg-gray-100`;
}

/**
 * The one action menu for the product. A mouse or keyboard opens it as a panel next to its trigger;
 * a small screen opens the same items as a bottom sheet. Escape, Tab and an outside pointer press close
 * only this layer, and focus returns to the control that opened it.
 */
export function Menu({ label, items, position, onClose, returnFocus = null }: MenuProps) {
	const compact = useCompact();
	const menuRef = useRef<HTMLDivElement>(null);
	const returnFocusRef = useRef(returnFocus);
	const [placement, setPlacement] = useState(position);

	useLayoutEffect(() => {
		if (compact) return;
		const element = menuRef.current;
		if (!element) return;
		const rect = element.getBoundingClientRect();
		let left = position.x;
		let top = position.y;
		if (left + rect.width > window.innerWidth - VIEWPORT_MARGIN) {
			left = Math.max(VIEWPORT_MARGIN, window.innerWidth - rect.width - VIEWPORT_MARGIN);
		}
		if (top + rect.height > window.innerHeight - VIEWPORT_MARGIN) {
			top = Math.max(VIEWPORT_MARGIN, position.y - rect.height - 8);
		}
		setPlacement({ x: Math.max(VIEWPORT_MARGIN, left), y: Math.max(VIEWPORT_MARGIN, top) });
	}, [compact, position.x, position.y, items.length]);

	useEffect(() => {
		const first = menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"])');
		first?.focus();
	}, []);

	useEffect(
		() => () => {
			const element = returnFocusRef.current;
			if (element?.isConnected && typeof element.focus === 'function') element.focus();
		},
		[],
	);

	// Escape belongs to the top layer only: stop it before the surrounding dialog hears it.
	useEffect(() => {
		const onKeyDown = (event: globalThis.KeyboardEvent) => {
			if (event.key !== 'Escape') return;
			event.preventDefault();
			event.stopPropagation();
			onClose();
		};
		document.addEventListener('keydown', onKeyDown, true);
		return () => document.removeEventListener('keydown', onKeyDown, true);
	}, [onClose]);

	useEffect(() => {
		const onPointerDown = (event: PointerEvent) => {
			if (menuRef.current && !menuRef.current.contains(event.target as Node)) onClose();
		};
		document.addEventListener('pointerdown', onPointerDown, true);
		return () => document.removeEventListener('pointerdown', onPointerDown, true);
	}, [onClose]);

	const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		if (event.key === 'Tab') {
			event.preventDefault();
			onClose();
			return;
		}
		const entries = [...(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"])') ?? [])];
		if (entries.length === 0) return;
		const index = entries.indexOf(document.activeElement as HTMLElement);
		let next: number | null = null;
		if (event.key === 'ArrowDown') next = (index + 1) % entries.length;
		else if (event.key === 'ArrowUp') next = (index - 1 + entries.length) % entries.length;
		else if (event.key === 'Home') next = 0;
		else if (event.key === 'End') next = entries.length - 1;
		if (next !== null) {
			event.preventDefault();
			entries[next]?.focus();
		}
	};

	const menu = (
		<div
			ref={menuRef}
			role="menu"
			aria-label={label}
			onKeyDown={onKeyDown}
			style={compact ? undefined : { left: placement.x, top: placement.y }}
			className={
				compact
					? 'absolute inset-x-0 bottom-0 max-h-[70dvh] overflow-y-auto rounded-t-2xl bg-white p-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] shadow-xl'
					: 'fixed min-w-[14rem] max-w-[calc(100vw-1rem)] overflow-y-auto rounded-xl border border-gray-200 bg-white p-1 shadow-xl'
			}
		>
			{compact && <div aria-hidden="true" className="mx-auto mb-2 mt-1 h-1 w-10 rounded-full bg-gray-300" />}
			<p className={compact ? 'px-3 pb-1 text-xs font-medium text-gray-500' : 'px-3 pb-1 pt-1 text-xs font-medium text-gray-500'}>
				{label}
			</p>
			{items.map((item) =>
				item.href !== undefined ? (
					<a
						key={item.id}
						role="menuitem"
						href={item.href}
						download={item.download}
						aria-disabled={item.disabled || undefined}
						className={itemClass(item)}
						onClick={() => {
							if (!item.disabled) onClose();
						}}
					>
						{item.icon && <span className="shrink-0 text-gray-500">{item.icon}</span>}
						<span className="min-w-0 truncate">{item.label}</span>
					</a>
				) : (
					<button
						key={item.id}
						type="button"
						role="menuitem"
						disabled={item.disabled}
						aria-disabled={item.disabled || undefined}
						className={itemClass(item)}
						onClick={() => {
							onClose();
							item.onSelect?.();
						}}
					>
						{item.icon && <span className="shrink-0 text-gray-500">{item.icon}</span>}
						<span className="min-w-0 truncate">{item.label}</span>
					</button>
				),
			)}
		</div>
	);

	return createPortal(
		<div
			className={`fixed inset-0 z-[60] ${compact ? 'bg-black/30' : ''}`}
			onPointerDown={(event) => {
				if (event.target === event.currentTarget) onClose();
			}}
		>
			{menu}
		</div>,
		document.body,
	);
}

// The single "more" entry point: vertical three dots, the same everywhere
export function MoreButton({
	label,
	onClick,
	disabled,
	className,
	align = 'center',
}: {
	label: string;
	onClick: () => void;
	disabled?: boolean;
	className?: string;
	align?: 'center' | 'right';
}) {
	return (
		<IconButton label={label} onClick={onClick} disabled={disabled} className={className} align={align}>
			<MoreIcon />
		</IconButton>
	);
}

// A button that opens a Menu under itself: the one "choose an action" control (New, Add…).
export function MenuButton({
	label,
	menuLabel,
	triggerLabel,
	items,
	variant = 'primary',
	disabled,
}: {
	label: ReactNode;
	menuLabel: string;
	triggerLabel?: string;
	items: MenuItem[];
	variant?: 'primary' | 'secondary';
	disabled?: boolean;
}) {
	const [open, setOpen] = useState<{ x: number; y: number; from: HTMLElement | null } | null>(null);
	return (
		<>
			<Button
				variant={variant}
				ariaLabel={triggerLabel}
				disabled={disabled}
				ariaHasPopup="menu"
				ariaExpanded={open !== null}
				onClick={() => {
					const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
					const rect = trigger?.getBoundingClientRect();
					setOpen({
						x: rect ? Math.min(rect.left, window.innerWidth - MENU_WIDTH - VIEWPORT_MARGIN) : window.innerWidth / 2,
						y: rect ? rect.bottom + 4 : window.innerHeight / 2,
						from: trigger,
					});
				}}
			>
				{label}
			</Button>
			{open && <Menu label={menuLabel} items={items} position={open} returnFocus={open.from} onClose={() => setOpen(null)} />}
		</>
	);
}

export { MENU_WIDTH };
