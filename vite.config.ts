import { resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const webRoot = resolve(__dirname, 'src/web');

// The single application version, from package.json. React pages read it via
// `__APP_VERSION__` (see src/web/shared/app-meta.ts); the static landing
// pages (no application script by design) get `%APP_VERSION%`/`%APP_YEAR%`
// tokens replaced at build time.
const APP_VERSION = (JSON.parse(readFileSync(resolve(__dirname, 'package.json'), 'utf8')) as { version: string }).version;
const APP_YEAR = String(new Date().getFullYear());

// Single-source footer (src/web/shared/footer.html): the scriptless landing pages
// get it injected at a <!--app-footer--> placeholder, while the React apps render
// the same file via AppFooter (?raw import). No per-page footer copies.
const FOOTER_HTML = readFileSync(resolve(webRoot, 'shared/footer.html'), 'utf8');
const renderFooter = () => FOOTER_HTML.replaceAll('%APP_VERSION%', APP_VERSION).replaceAll('%APP_YEAR%', APP_YEAR);

const appVersionHtml: Plugin = {
	name: 'app-version',
	transformIndexHtml(html) {
		return html.replaceAll('<!--app-footer-->', () => renderFooter());
	},
};

export default defineConfig({
	root: webRoot,
	publicDir: resolve(__dirname, 'public'),
	plugins: [react(), tailwindcss(), appVersionHtml],
	define: {
		__APP_VERSION__: JSON.stringify(APP_VERSION),
	},
	resolve: {
		alias: {
			'@': resolve(webRoot, 'shared'),
		},
	},
	server: {
		// `npm run dev` serves the frontend; API calls go to `npm run dev:worker`
		proxy: {
			'/api': 'http://localhost:8787',
		},
	},
	build: {
		outDir: resolve(__dirname, 'dist', 'app'),
		emptyOutDir: true,
		target: 'es2020',
		rollupOptions: {
			input: {
				home: resolve(webRoot, 'index.html'),
				portal: resolve(webRoot, 'portal/index.html'),
				retrieve: resolve(webRoot, 'retrieve/index.html'),
				zh: resolve(webRoot, 'zh/index.html'),
				ja: resolve(webRoot, 'ja/index.html'),
				'zh-retrieve': resolve(webRoot, 'retrieve/zh/index.html'),
				'ja-retrieve': resolve(webRoot, 'retrieve/ja/index.html'),
			},
		},
	},
});
