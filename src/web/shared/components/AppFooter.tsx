import { APP_VERSION, COPYRIGHT_YEAR, GITHUB_URL } from '../app-meta';

// One shared footer for the home landing pages (static HTML variant) and the
// retrieval pages. Language-independent text on purpose: version, link and
// copyright need no translation, so no locale keys are required.
export function AppFooter() {
	return (
		<footer className="border-t border-gray-200 py-4 text-center text-xs text-gray-500">
			FileGo v{APP_VERSION} ·{' '}
			<a href={GITHUB_URL} target="_blank" rel="noreferrer" className="underline hover:text-gray-700">
				GitHub
			</a>{' '}
			· © {COPYRIGHT_YEAR} FileGo
		</footer>
	);
}
