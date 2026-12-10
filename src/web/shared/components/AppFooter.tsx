import footerHtml from '../footer.html?raw';
import { APP_VERSION, COPYRIGHT_YEAR } from '../app-meta';

// Single-source footer: the markup lives in shared/footer.html (also injected
// into the scriptless landing pages at build time); this component renders that
// same markup with the runtime version constants filled in.
const html = footerHtml.replaceAll('%APP_VERSION%', APP_VERSION).replaceAll('%APP_YEAR%', COPYRIGHT_YEAR);

export function AppFooter() {
	return <div dangerouslySetInnerHTML={{ __html: html }} />;
}
