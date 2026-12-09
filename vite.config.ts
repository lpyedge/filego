import { resolve } from 'node:path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const webRoot = resolve(__dirname, 'src/web');

export default defineConfig({
	root: webRoot,
	publicDir: resolve(__dirname, 'public'),
	plugins: [react(), tailwindcss()],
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
