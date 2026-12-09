import { mkdirSync } from 'node:fs';
import { defineConfig } from 'vitest/config';
import { cloudflareTest } from '@cloudflare/vitest-plugin';

// wrangler.jsonc points assets at ./dist; API tests don't need a frontend build, only the directory
mkdirSync('./dist', { recursive: true });

export default defineConfig({
	plugins: [
		cloudflareTest({
			wrangler: { configPath: './wrangler.jsonc' },
			miniflare: {
				// Test-only extra buckets, bound under names the code does not know in advance (test/r2-extra-buckets.spec.ts)
				r2Buckets: ['EXTRA_PHOTOS', 'EXTRA_VIDEOS'],
				// Default test environment variables - can be overridden in individual tests
				bindings: {
					JWT_SECRET: 'test-jwt-secret-for-vitest-only',
					INSTANCE_ID: 'test-instance',
					BOOTSTRAP_ENABLED: 'true',
					// Optional real-peer S3 contract test (test/s3-integration.spec.ts); empty = skipped
					S3_TEST_ENDPOINT: process.env.S3_TEST_ENDPOINT ?? '',
					S3_TEST_BUCKET: process.env.S3_TEST_BUCKET ?? '',
					S3_TEST_ACCESS_KEY: process.env.S3_TEST_ACCESS_KEY ?? '',
					S3_TEST_SECRET_KEY: process.env.S3_TEST_SECRET_KEY ?? '',
					S3_TEST_REGION: process.env.S3_TEST_REGION ?? '',
				},
			},
		}),
	],
	test: {
		include: ['test/**/*.spec.ts'],
		exclude: ['test/e2e/**', 'node_modules/**'],
		// Sign-in tests hash passwords with 600,000 PBKDF2 rounds many times over; a slow machine needs more than 5 seconds
		testTimeout: 60_000,
	},
});
