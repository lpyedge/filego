import { CheckCircleIcon, ClockIcon, SkipIcon, SpinnerIcon, XCircleIcon } from '@/components/Icons';
import type { OperationFileStatus } from '@/lib/operation-records';

export const TRANSFER_STATUS_VISUAL = {
	running: { Icon: SpinnerIcon, text: 'text-blue-600', chip: 'bg-blue-50 text-blue-800', border: 'border-blue-500' },
	pending: { Icon: ClockIcon, text: 'text-gray-500', chip: 'bg-gray-100 text-gray-700', border: 'border-gray-500' },
	failed: { Icon: XCircleIcon, text: 'text-red-600', chip: 'bg-red-50 text-red-800', border: 'border-red-500' },
	skipped: { Icon: SkipIcon, text: 'text-amber-600', chip: 'bg-amber-50 text-amber-800', border: 'border-amber-500' },
	done: { Icon: CheckCircleIcon, text: 'text-green-600', chip: 'bg-green-50 text-green-800', border: 'border-green-500' },
} satisfies Record<OperationFileStatus, { Icon: typeof CheckCircleIcon; text: string; chip: string; border: string }>;

export function TransferStatusGlyph({ status, size = 18 }: { status: OperationFileStatus; size?: number }) {
	const { Icon, text } = TRANSFER_STATUS_VISUAL[status];
	return (
		<Icon aria-hidden="true" width={size} height={size} className={`shrink-0 ${text}${status === 'running' ? ' animate-spin' : ''}`} />
	);
}

export function RunningTransferBadge({ label }: { label: string }) {
	return (
		<span
			role="status"
			aria-label={label}
			className="pointer-events-none absolute right-0 top-0 flex h-4 w-4 items-center justify-center rounded-full bg-blue-600 text-white"
		>
			<SpinnerIcon aria-hidden="true" width={11} height={11} strokeWidth={3} className="animate-spin" />
		</span>
	);
}
