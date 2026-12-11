import type { ReactNode } from 'react';
import { LanguageSwitcher } from '@/components/LanguageSwitcher';
import { useI18n } from '@/i18n/I18nProvider';
import { homeUrlFor } from '@/lib/home';

// The fixed top bar of every page: the project on the left; on the right the language,
// then the page icons. One width everywhere (max-w-6xl), matching every page and dialog.
// The brand logo links to the home page, like the static landing pages do.
export function AppHeader({ children }: { children?: ReactNode }) {
	const { locale } = useI18n();
	return (
		<header className="sticky top-0 z-40 border-b border-gray-200 bg-white/90 backdrop-blur">
			<div className="mx-auto flex h-14 max-w-6xl items-center justify-between gap-2 px-2 sm:gap-3 sm:px-4">
				<a href={homeUrlFor(locale)} aria-label="FileGo" className="flex min-w-0 items-center gap-2 font-semibold text-gray-900">
					<img src="/brand/logo.svg" alt="" width="40" height="40" className="h-8 w-8 shrink-0 sm:h-10 sm:w-10" />
					<span className="hidden truncate text-base min-[420px]:inline">FileGo</span>
				</a>
				<nav className="flex items-center gap-0 sm:gap-1" aria-label="FileGo">
					<LanguageSwitcher />
					{children}
				</nav>
			</div>
		</header>
	);
}
