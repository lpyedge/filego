import { useEffect, useRef } from 'react';
import { useI18n } from '@/i18n/I18nProvider';
import { AlertIcon, CheckCircleIcon, CloseIcon } from '@/components/Icons';

// One floating notification for the whole product: operation results surface where the
// user is looking instead of wherever the page happens to render them. Errors stay
// until closed; successes clear themselves. Always above dialogs and menus.
export function Toast({
	kind,
	text,
	onClose,
	position = 'bottom',
}: {
	kind: 'ok' | 'error';
	text: string;
	onClose: () => void;
	position?: 'top' | 'bottom';
}) {
	const { t } = useI18n();
	const closeRef = useRef(onClose);
	closeRef.current = onClose;
	useEffect(() => {
		if (kind !== 'ok') return;
		const timer = window.setTimeout(() => closeRef.current(), 6000);
		return () => window.clearTimeout(timer);
	}, [kind, text]);
	return (
		<div
			className={`pointer-events-none fixed inset-x-0 top-20 z-[70] flex justify-center px-4 ${
				// Below the sticky header (h-14), centered: one consistent spot that page
				// content and menus can never cover, on every page.
				position === 'top' ? '' : 'bottom-6 top-auto'
			}`}
		>
			<div
				role={kind === 'error' ? 'alert' : 'status'}
				className={`pointer-events-auto flex w-full max-w-md items-start gap-2 rounded-xl px-4 py-3 text-sm text-white shadow-xl ring-1 ${
					kind === 'error' ? 'bg-red-700 ring-red-800' : 'bg-gray-900 ring-gray-950'
				}`}
			>
				{kind === 'error' ? (
					<AlertIcon width={16} height={16} className="mt-0.5 shrink-0" />
				) : (
					<CheckCircleIcon width={16} height={16} className="mt-0.5 shrink-0" />
				)}
				<p className="min-w-0 flex-1 break-words">{text}</p>
				<button
					type="button"
					onClick={onClose}
					aria-label={t('common.close')}
					title={t('common.close')}
					className="relative z-10 shrink-0 rounded p-0.5 text-white/80 hover:bg-white/10 hover:text-white"
				>
					<CloseIcon width={16} height={16} />
				</button>
			</div>
		</div>
	);
}
