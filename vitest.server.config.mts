import { defineConfig } from 'vitest/config';

// Node-runtime tests (server/): plain Node environment, no Workers pool
export default defineConfig({
	test: {
		include: ['server/**/*.spec.ts'],
		environment: 'node',
	},
});
