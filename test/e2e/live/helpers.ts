import { expect, type APIRequestContext, type Page } from '@playwright/test';
import { readFileSync, existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { summarizeRecord, type OperationRecord } from '../../../src/shared/transfer-engine';

/** Test instance credentials are supplied by the isolated runner. */
export function livePassword(): string {
	const fromEnv = process.env.LIVE_PASSWORD;
	if (fromEnv) return fromEnv;
	const fromFile = process.env.LIVE_PASSWORD_FILE;
	if (fromFile && existsSync(fromFile)) return readFileSync(fromFile, 'utf8').trim();
	throw new Error('Set LIVE_PASSWORD (or LIVE_PASSWORD_FILE) to the live instance owner password');
}

export interface LiveHeaders {
	Cookie: string;
	'X-FileGo-CSRF': string;
	Origin: string;
	'Content-Type': string;
}

const API_SESSION_FILE = path.join(process.env.FILEGO_LIVE_DIR ?? '.temp/live-unconfigured', 'api-session.json');
export const REVIEW_ID = 'e2e-review';

function baseOrigin(): string {
	if (!process.env.LIVE_URL || !process.env.FILEGO_LIVE_DIR) throw new Error('Run live tests through the isolated Docker runner');
	return process.env.LIVE_URL;
}

/** One cached API session per suite run (logins are rate-limited): retry once on 401. */
let cached: Record<string, string> | null = null;

async function freshLogin(request: APIRequestContext): Promise<Record<string, string>> {
	await request.get('/api/auth/methods');
	const login = await request.post('/api/auth/login/password', {
		headers: { Origin: baseOrigin() },
		data: { password: livePassword() },
	});
	if (!login.ok()) throw new Error(`live API login failed: ${login.status()}`);
	const cookie = (login.headers()['set-cookie'] ?? '').split(';')[0];
	const { csrfToken } = (await login.json()) as { csrfToken: string };
	return {
		Origin: baseOrigin(),
		Cookie: cookie,
		'X-FileGo-CSRF': csrfToken,
		'Content-Type': 'application/json',
	};
}

/** API session for setup/teardown (same owner, no UI round-trip). */
export async function apiHeaders(request: APIRequestContext): Promise<Record<string, string>> {
	if (cached) {
		const probe = await request.get('/api/admin/storages', { headers: cached });
		if (probe.status() !== 401) return cached;
	}
	if (existsSync(API_SESSION_FILE) && !cached) {
		try {
			const saved = JSON.parse(readFileSync(API_SESSION_FILE, 'utf8')) as Record<string, string>;
			const probe = await request.get('/api/admin/storages', { headers: saved });
			if (probe.status() !== 401) {
				cached = saved;
				return cached;
			}
		} catch {
			/* fall through to fresh login */
		}
	}
	cached = await freshLogin(request);
	try {
		writeFileSync(API_SESSION_FILE, JSON.stringify(cached));
	} catch {
		/* scratch file is best-effort */
	}
	return cached;
}

/** Best-effort delete of a provider (missing is fine). */
export async function deleteProviderQuiet(request: APIRequestContext, headers: Record<string, string>, id: string): Promise<void> {
	await request.delete(`/api/admin/storages/${id}`, { headers });
}

/** First browsable server root (the deployment's mount allowlist). */
export async function firstServerRoot(request: APIRequestContext, headers: Record<string, string>): Promise<string> {
	const roots = (await request.get('/api/admin/storages/local-tree', { headers }).then((r) => r.json())) as {
		entries: { path: string }[];
	};
	if (!roots.entries.length) throw new Error('no browsable server roots on this instance');
	return roots.entries[0].path;
}

/** Creates an empty directory under a server root via the picker API. */
export async function mkdirServerDir(
	request: APIRequestContext,
	headers: Record<string, string>,
	parent: string,
	name: string,
): Promise<string> {
	const created = await request.post('/api/admin/storages/local-tree', { headers, data: { parent, name } });
	if (created.status() === 409) return `${parent}/${name}`.replace(/\/\//g, '/');
	if (created.status() !== 200) throw new Error(`Creating test directory failed (${created.status()}): ${await created.text()}`);
	return ((await created.json()) as { path: string }).path;
}

/** Opens a provider from the locations view when several mounts exist. */
export async function openProvider(page: Page, name: string): Promise<void> {
	if ((await page.getByTestId('myfiles-dropzone').count()) > 0) return;
	await page.getByRole('button', { name, exact: true }).click();
	await expect(page.getByTestId('myfiles-dropzone')).toBeVisible();
}

/** Reloads to the locations view, then opens the provider. Use after any
 * in-app navigation so the starting point is deterministic. */
export async function gotoProvider(page: Page, name: string): Promise<void> {
	await page.goto('/portal/?lang=en');
	await expect(page.getByTestId('myfiles-dropzone').or(page.getByRole('button', { name, exact: true }))).toBeVisible();
	await openProvider(page, name);
}

/**
 * A copy/move runs in the browser on Workers ("Copied." / "Moved.") and on the server on Node/Docker
 * ("Started on the server in the background"). Accept either announcement, then wait until the server
 * holds no active batch, so the next step can rely on the result being on disk.
 */
export async function expectTransferSettled(
	page: Page,
	request: APIRequestContext,
	headers: Record<string, string>,
	done: 'Copied.' | 'Moved.',
): Promise<void> {
	await expect(page.getByText(done).or(page.getByText(/Started on the server in the background/))).toBeVisible();
	await expectNoActiveTransfer(request, headers);
}

/** Waits until the server holds no active copy/move batch. */
export async function expectNoActiveTransfer(request: APIRequestContext, headers: Record<string, string>): Promise<void> {
	await expect
		.poll(
			async () => {
				const body = (await (await request.get('/api/admin/transfers', { headers })).json()) as { records: Array<{ active: boolean }> };
				return body.records.some((record) => record.active);
			},
			{ timeout: 30000 },
		)
		.toBe(false);
}

/** Reuse the review mount when present; filtered tests can also create it themselves. */
export async function ensureReviewProvider(request: APIRequestContext, headers: Record<string, string>): Promise<void> {
	const response = await request.get('/api/admin/storages', { headers });
	expect(response.ok(), `list providers answered ${response.status()}`).toBe(true);
	const { storages } = (await response.json()) as { storages: Array<{ id: string }> };
	if (storages.some((storage) => storage.id === REVIEW_ID)) return;

	const root = await firstServerRoot(request, headers);
	const directory = await mkdirServerDir(request, headers, root, REVIEW_ID);
	const created = await request.post('/api/admin/storages', {
		headers,
		data: { id: REVIEW_ID, name: REVIEW_ID, type: 'local', root: directory, readOnly: false },
	});
	expect(created.status(), `create ${REVIEW_ID} provider`).toBe(201);
}

export async function ensureDirectory(
	request: APIRequestContext,
	headers: Record<string, string>,
	storageId: string,
	path: string,
): Promise<void> {
	const response = await request.post('/api/admin/files/mkdir', { headers, data: { storageId, path } });
	expect([200, 409], `mkdir ${storageId}:${path} answered ${response.status()}`).toContain(response.status());
}

export async function deleteFixture(
	request: APIRequestContext,
	headers: Record<string, string>,
	storageId: string,
	path: string,
): Promise<void> {
	const response = await request.post('/api/admin/files/delete', { headers, data: { storageId, path, recursive: true } });
	expect([200, 404], `delete ${storageId}:${path} answered ${response.status()}`).toContain(response.status());
}

/** Uploads one small text file into a managed provider through the ordinary upload session. */
export async function uploadText(
	request: APIRequestContext,
	headers: Record<string, string>,
	storageId: string,
	directory: string,
	name: string,
	text: string,
): Promise<void> {
	const started = await request.post('/api/upload-sessions', { headers, data: { target: { kind: 'files', storageId, directory } } });
	const target = `${storageId}:${directory}/${name}`;
	expect(started.ok(), `start upload of ${target} answered ${started.status()}`).toBe(true);
	const { sessionId, uploadToken } = (await started.json()) as { sessionId: string; uploadToken: string };
	const uploaded = await request.post(`/api/upload-sessions/${sessionId}/files`, {
		headers: { Authorization: `Bearer ${uploadToken}` },
		multipart: { files: { name, mimeType: 'text/plain', buffer: Buffer.from(text) } },
	});
	expect(uploaded.ok(), `upload of ${target} answered ${uploaded.status()}`).toBe(true);
	const { uploadedFiles } = (await uploaded.json()) as { uploadedFiles: Array<{ fileId: string }> };
	const completed = await request.post(`/api/upload-sessions/${sessionId}/complete`, {
		headers: { Authorization: `Bearer ${uploadToken}`, 'Content-Type': 'application/json' },
		data: { fileIds: uploadedFiles.map((file) => file.fileId) },
	});
	expect(completed.ok(), `complete upload of ${target} answered ${completed.status()}`).toBe(true);
}

/** Seed a completed transfer using the live Docker instance's server runner. */
export async function seedCopyHistory(request: APIRequestContext, headers: Record<string, string>, destDir: string): Promise<void> {
	await ensureReviewProvider(request, headers);
	await ensureDirectory(request, headers, REVIEW_ID, destDir);
	const name = `${destDir}.txt`;
	await deleteFixture(request, headers, REVIEW_ID, name);
	await deleteFixture(request, headers, REVIEW_ID, `${destDir}/${name}`);
	await uploadText(request, headers, REVIEW_ID, '', name, 'copy history fixture');

	const created = await request.post('/api/admin/transfers', {
		headers,
		data: {
			kind: 'copy',
			sourceStorageId: REVIEW_ID,
			destStorageId: REVIEW_ID,
			destDir,
			overwrite: false,
			files: [{ sourceStorageId: REVIEW_ID, destStorageId: REVIEW_ID, sourcePath: name, destPath: `${destDir}/${name}`, name }],
		},
	});
	expect(created.status(), `create copy to ${destDir}`).toBe(201);
	const { record } = (await created.json()) as { record: OperationRecord };
	const queued = await request.post(`/api/admin/transfers/${record.id}/run`, { headers, data: {} });
	expect(queued.status(), `run copy to ${destDir}`).toBe(202);

	await expect
		.poll(
			async () => {
				const response = await request.get('/api/admin/transfers', { headers });
				expect(response.ok(), `list transfers answered ${response.status()}`).toBe(true);
				const { records } = (await response.json()) as { records: OperationRecord[] };
				const copy = records.find(({ id }) => id === record.id);
				return copy && summarizeRecord(copy).status;
			},
			{ timeout: 30_000 },
		)
		.toBe('done');
}

/**
 * What the suite assumes of an instance: the "Local" `r2` provider holding Docs/seed-a.txt and seed-b.txt.
 * A fresh instance starts with none of it, so create what is missing; existing data is never touched.
 */
export async function ensureLiveFixtures(request: APIRequestContext, headers: Record<string, string>): Promise<void> {
	const listed = (await (await request.get('/api/admin/storages', { headers })).json()) as { storages: Array<{ id: string }> };
	if (!listed.storages.some((storage) => storage.id === 'r2')) {
		const created = await request.post('/api/admin/storages', {
			headers,
			data: { id: 'r2', name: 'Local', type: 'r2', root: 'files/', readOnly: false },
		});
		expect(created.status()).toBe(201);
	}
	const docs = (await (await request.get('/api/admin/files?storageId=r2&path=Docs', { headers })).json()) as {
		entries?: Array<{ path: string }>;
	};
	const have = new Set((docs.entries ?? []).map((entry) => entry.path));
	await ensureDirectory(request, headers, 'r2', 'Docs');
	if (!have.has('Docs/seed-a.txt')) await uploadText(request, headers, 'r2', 'Docs', 'seed-a.txt', 'hello myfiles\n');
	if (!have.has('Docs/seed-b.txt')) await uploadText(request, headers, 'r2', 'Docs', 'seed-b.txt', 'second file\n');
}
