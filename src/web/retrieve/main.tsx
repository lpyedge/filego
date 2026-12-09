import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@/globals.css';
import { I18nProvider } from '@/i18n/I18nProvider';
import RetrieveApp from './RetrieveApp';

const root = document.getElementById('root');
if (!root) throw new Error('Root element not found');
createRoot(root).render(
	<StrictMode>
		<I18nProvider>
			<RetrieveApp />
		</I18nProvider>
	</StrictMode>,
);
