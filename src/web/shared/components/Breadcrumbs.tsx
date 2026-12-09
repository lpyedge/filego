import type { ReactNode } from 'react';

export interface Crumb {
	key: string;
	label: ReactNode;
	onPress: () => void;
	/** The active location renders semibold blue instead of an underlined link. */
	current?: boolean;
	disabled?: boolean;
	title?: string;
	ariaLabel?: string;
}

// The one breadcrumb bar for the whole product: "/" separators in grey,
// the active crumb in semibold blue, the rest as blue underlined links.
// The home/root button differs per place (text vs. icon), so it is a slot;
// the file manager and the move/copy destination tree only differ in what
// each crumb does (plain navigation vs. navigation plus tree reveal).
export function Breadcrumbs({
	label,
	home,
	items,
	className,
	truncate = false,
}: {
	label: string;
	/** Home/root button rendered by the caller (text or icon). */
	home: ReactNode;
	items: Crumb[];
	className?: string;
	/** Truncating crumbs for narrow picker dialogs; the page bar keeps full labels. */
	truncate?: boolean;
}) {
	return (
		<nav aria-label={label} className={className ?? 'flex min-w-0 flex-wrap items-center gap-1 text-sm'}>
			{home}
			{items.map((item) => (
				<span key={item.key} className={`flex items-center gap-1${truncate ? ' min-w-0' : ''}`}>
					<span className="text-gray-300">/</span>
					<button
						type="button"
						disabled={item.disabled}
						onClick={item.onPress}
						title={item.title}
						aria-label={item.ariaLabel}
						className={`${truncate ? 'min-w-0 truncate ' : ''}${item.current ? 'font-semibold text-blue-700' : 'text-blue-700 hover:underline'}`}
					>
						{item.label}
					</button>
				</span>
			))}
		</nav>
	);
}

// "a/b/c" path helper shared by every breadcrumb: the crumb link for segment
// index i points at segments[0..i].
export function crumbPath(segments: string[], index: number): string {
	return segments.slice(0, index + 1).join('/');
}
