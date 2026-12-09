import { useEffect, useRef, type ReactNode } from 'react';
import { Dialog } from '@/components/Dialog';

interface ConfirmDialogProps {
	title: string;
	message: ReactNode;
	confirmLabel: string;
	cancelLabel: string;
	// Red confirm button for destructive actions
	danger?: boolean;
	busy?: boolean;
	onConfirm: () => void;
	onCancel: () => void;
}

/**
 * The product's one confirmation dialog. It is used when a menu item is destructive or when the
 * consequences need reading. The safe action (Cancel) takes focus first, and the backdrop never closes it.
 */
export function ConfirmDialog({
	title,
	message,
	confirmLabel,
	cancelLabel,
	danger = false,
	busy = false,
	onConfirm,
	onCancel,
}: ConfirmDialogProps) {
	const cancelRef = useRef<HTMLButtonElement>(null);

	useEffect(() => {
		cancelRef.current?.focus();
	}, []);

	return (
		<Dialog title={title} size="sm" onClose={onCancel}>
			<div className="space-y-4">
				<div className="text-sm leading-relaxed text-gray-700">{message}</div>
				<div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
					<button
						ref={cancelRef}
						type="button"
						disabled={busy}
						onClick={onCancel}
						className="inline-flex min-h-11 items-center justify-center rounded-lg border border-gray-300 px-4 text-sm font-medium text-gray-700 hover:bg-gray-50 focus-visible:outline-2 focus-visible:outline-blue-500 disabled:opacity-50"
					>
						{cancelLabel}
					</button>
					<button
						type="button"
						disabled={busy}
						onClick={onConfirm}
						className={`inline-flex min-h-11 items-center justify-center rounded-lg px-4 text-sm font-medium text-white focus-visible:outline-2 focus-visible:outline-offset-2 disabled:opacity-50 ${
							danger
								? 'bg-red-600 hover:bg-red-700 focus-visible:outline-red-700'
								: 'bg-blue-600 hover:bg-blue-700 focus-visible:outline-blue-700'
						}`}
					>
						{confirmLabel}
					</button>
				</div>
			</div>
		</Dialog>
	);
}
