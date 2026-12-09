import type { ReactNode } from 'react';

export type StatusTone = 'blue' | 'green' | 'amber' | 'red' | 'emerald' | 'purple' | 'gray';

const BADGE_TONES: Record<StatusTone, string> = {
	blue: 'bg-blue-100 text-blue-800',
	green: 'bg-green-100 text-green-800',
	amber: 'bg-amber-100 text-amber-800',
	red: 'bg-red-100 text-red-800',
	emerald: 'bg-emerald-100 text-emerald-800',
	purple: 'bg-purple-100 text-purple-800',
	gray: 'bg-gray-100 text-gray-600',
};

// The one status pill for the whole product: operation history, share expiry
// and provider badges pick a tone instead of hand-writing bg/text pairs.
export function StatusBadge({ tone, children, className }: { tone: StatusTone; children: ReactNode; className?: string }) {
	return (
		<span className={`shrink-0 rounded-full px-2 py-0.5 text-xs font-medium ${BADGE_TONES[tone]}${className ? ` ${className}` : ''}`}>
			{children}
		</span>
	);
}

const BAR_TONES: Record<StatusTone, string> = {
	blue: 'bg-blue-500',
	green: 'bg-green-500',
	amber: 'bg-amber-500',
	red: 'bg-red-500',
	emerald: 'bg-emerald-500',
	purple: 'bg-purple-500',
	gray: 'bg-gray-300',
};

// The one progress bar for the whole product: the rounded track + tone fill
// the upload dashboard hand wrote twice, replacing the native <progress>
// elements the history page used. Same shape (h-2, h-1.5 for dense rows),
// with progressbar semantics kept through role + aria values.
export function ProgressBar({
	value,
	max,
	tone = 'blue',
	size = 'md',
	label,
	className,
}: {
	value: number;
	max: number;
	tone?: StatusTone;
	size?: 'md' | 'sm';
	label?: string;
	className?: string;
}) {
	const safeMax = Math.max(1, max);
	const percent = Math.min(100, Math.max(0, (value / safeMax) * 100));
	const height = size === 'sm' ? 'h-1.5' : 'h-2';
	return (
		<div
			className={`w-full overflow-hidden rounded-full bg-gray-200 ${height}${className ? ` ${className}` : ''}`}
			role="progressbar"
			aria-label={label}
			aria-valuenow={Math.round(value)}
			aria-valuemin={0}
			aria-valuemax={safeMax}
		>
			<div className={`${height} rounded-full transition-all duration-300 ${BAR_TONES[tone]}`} style={{ width: `${percent}%` }} />
		</div>
	);
}

// Inline "load more" for expanded subtrees: same look as the list loader,
// denser (py-1 text-xs). The file manager, the retrieval listing and the
// share composer each hand wrote this TreeRow body.
export function InlineLoadMore({ onClick, disabled, children }: { onClick: () => void; disabled?: boolean; children: ReactNode }) {
	return (
		<button
			type="button"
			onClick={onClick}
			disabled={disabled}
			className="w-full rounded-lg border border-gray-300 py-1 text-xs hover:bg-gray-50 disabled:text-gray-400"
		>
			{children}
		</button>
	);
}

// The one loading / empty / load-more trio for list pages: the file manager
// and the shares page rendered it line-for-line identical. Callers compute
// `loading` (spinner with no data yet) and `empty` (their own condition, e.g.
// shares also requires no cursor) and only pass labels + the cursor.
export function ListState({
	loading,
	loadingLabel,
	empty,
	emptyLabel,
	cursor,
	onMore,
	moreLabel,
	loadingMore,
	disabled,
}: {
	loading: boolean;
	loadingLabel: string;
	empty: boolean;
	emptyLabel: string;
	cursor: string | null;
	onMore: (cursor: string) => void;
	moreLabel: string;
	loadingMore: boolean;
	disabled?: boolean;
}) {
	return (
		<>
			{loading && <p className="text-sm text-gray-600">{loadingLabel}</p>}
			{!loading && empty && <p className="py-6 text-center text-sm text-gray-500">{emptyLabel}</p>}
			{cursor && (
				<button
					type="button"
					onClick={() => onMore(cursor)}
					disabled={disabled || loadingMore}
					className="mt-4 w-full rounded-lg border border-gray-300 py-2 text-sm hover:bg-gray-50 disabled:text-gray-400"
				>
					{loadingMore ? loadingLabel : moreLabel}
				</button>
			)}
		</>
	);
}
