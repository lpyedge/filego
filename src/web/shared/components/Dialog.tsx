import { useEffect, useRef, type ReactNode } from 'react';
import { IconButton } from '@/components/IconButton';
import { CloseIcon } from '@/components/Icons';
import { useI18n } from '@/i18n/I18nProvider';

const FOCUSABLE =
	'button:not([disabled]), select:not([disabled]), a[href], input:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

// Only the topmost dialog answers Escape and traps Tab, so a confirmation opened from a dialog
// closes alone and leaves the dialog underneath intact.
const dialogStack: symbol[] = [];

interface DialogProps {
	title: string;
	icon?: ReactNode;
	children: ReactNode;
	onClose: () => void;
	// 'sm' for a one-field prompt or a confirmation; everything else uses the shared page width
	size?: 'sm' | 'page';
	// Extra controls in the title bar, left of the close button
	actions?: ReactNode;
}

// The shared modal, one width everywhere (max-w-6xl) like every page. Keyboard: focus moves into it, Tab stays inside, Escape closes it, and focus returns to where it was
export function Dialog({ title, icon, children, onClose, actions, size = 'page' }: DialogProps) {
	const { t } = useI18n();
	const dialogRef = useRef<HTMLDivElement>(null);
	const layerRef = useRef(Symbol('dialog'));

	useEffect(() => {
		const layer = layerRef.current;
		dialogStack.push(layer);
		return () => {
			const index = dialogStack.lastIndexOf(layer);
			if (index >= 0) dialogStack.splice(index, 1);
		};
	}, []);

	useEffect(() => {
		const previous = document.activeElement as HTMLElement | null;
		// Focus lands on the dialog itself: Tab then reaches its first control, and no tooltip opens on its own
		dialogRef.current?.focus();
		return () => previous?.focus?.();
	}, []);

	useEffect(() => {
		const onKey = (event: KeyboardEvent) => {
			if (dialogStack[dialogStack.length - 1] !== layerRef.current) return;
			// A control inside (an editor's search panel) that used the key keeps it
			if (event.defaultPrevented) return;
			if (event.key === 'Escape') {
				onClose();
				return;
			}
			if (event.key !== 'Tab' || !dialogRef.current) return;
			const items = [...dialogRef.current.querySelectorAll<HTMLElement>(FOCUSABLE)];
			if (items.length === 0) return;
			const first = items[0];
			const last = items[items.length - 1];
			if (event.shiftKey && document.activeElement === first) {
				event.preventDefault();
				last.focus();
			} else if (!event.shiftKey && document.activeElement === last) {
				event.preventDefault();
				first.focus();
			}
		};
		document.addEventListener('keydown', onKey);
		return () => document.removeEventListener('keydown', onKey);
	}, [onClose]);

	return (
		<div className="fixed inset-0 z-50 overflow-y-auto bg-black/40 p-4" role="dialog" aria-modal="true" aria-label={title}>
			<div className="flex min-h-full items-center justify-center">
				<div
					ref={dialogRef}
					tabIndex={-1}
					className={`flex max-h-[calc(100dvh-2rem)] w-full ${size === 'sm' ? 'max-w-md' : 'max-w-6xl'} flex-col overflow-hidden rounded-2xl bg-white shadow-xl outline-none sm:max-h-[calc(100dvh-4rem)]`}
				>
					<div className="flex shrink-0 items-center justify-between gap-3 border-b border-gray-100 px-4 py-3 sm:px-5">
						<h2 className="flex items-center gap-2 text-base font-semibold text-gray-900">
							{icon && <span className="text-gray-500">{icon}</span>}
							{title}
						</h2>
						<div className="flex items-center gap-1">
							{actions}
							<IconButton label={t('common.close')} onClick={onClose} align="right">
								<CloseIcon />
							</IconButton>
						</div>
					</div>
					<div className="modal-body overflow-y-auto overscroll-contain px-4 py-4 [scrollbar-gutter:stable] sm:px-5 sm:py-5">
						{children}
					</div>
				</div>
			</div>
		</div>
	);
}
