import type { ReactNode } from 'react';

/**
 * The one page shell of the portal: a white card with an icon + h1 title row and an optional
 * right-aligned action. Files, Providers, Shares, History and Security all render through it.
 */
export function PageCard({ title, icon, action, children }: { title: string; icon: ReactNode; action?: ReactNode; children: ReactNode }) {
	return (
		<section aria-label={title} className="rounded-2xl bg-white p-4 shadow-sm ring-1 ring-gray-200 sm:p-6">
			<div className="mb-4 flex items-center justify-between gap-3">
				<div className="flex items-center gap-2">
					<span className="text-gray-500">{icon}</span>
					<h1 className="text-xl font-semibold text-gray-900">{title}</h1>
				</div>
				{action}
			</div>
			{children}
		</section>
	);
}
