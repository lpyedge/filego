#!/usr/bin/env node
// Captures the screenshots used by the READMEs from the real app: the built Worker and its static assets,
// running locally with an isolated, throw-away R2 state and random secrets. Nothing here touches Cloudflare.
//
//   npm run build && npm run screenshots
//
// Output: docs/screenshots/{portal,share-records,security-settings,retrieve}-<lang>.png (desktop)
//         and {portal,retrieve}-<lang>-mobile.png (375px), <lang> = zh-Hant | ja | en.
//         Review every image before committing it.
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { chromium, expect, request as playwrightRequest } from '@playwright/test';

const PORT = Number(process.env.SCREENSHOT_PORT ?? 8791);
const BASE = `http://localhost:${PORT}`;
const OUT = 'docs/screenshots';
const PASSWORD = randomBytes(18).toString('base64url'); // the owner password for this run only

// The labels the page shows come from its own translation files, so a wording change cannot leave this script behind
const messages = (lang) => JSON.parse(readFileSync(`src/web/shared/i18n/locales/${lang}.json`, 'utf8'));
const LANGS = [
	{ lang: 'zh-Hant', locale: 'zh-TW' },
	{ lang: 'ja', locale: 'ja-JP' },
	{ lang: 'en', locale: 'en-US' },
	// SCREENSHOT_LANGS=ja,en captures only those languages. Each run uses a fresh
	// throw-away state, so one language's demo files never leak into another's shots.
]
	.filter((entry) => !process.env.SCREENSHOT_LANGS || process.env.SCREENSHOT_LANGS.split(',').includes(entry.lang))
	.map((entry) => {
		const m = messages(entry.lang);
		return {
			...entry,
			password: m['auth.password'],
			signIn: m['auth.passwordSubmit'],
			securityTitle: m['security.title'],
			addText: m['text.toggle'],
		};
	});

const SAMPLE_TEXT = {
	'zh-Hant': '週五會議的連結與議程在這裡。',
	ja: '金曜日の会議のリンクと議題はこちらです。',
	en: 'The link and agenda for Friday’s meeting are here.',
};

// My Files demo data, so the portal shows a real folder and file in each language
const MYFILES = {
	'zh-Hant': { folder: '計劃', file: '記事.txt', content: '週五會議記錄\n- 訂會議室\n- 寄議程' },
	ja: { folder: '計画', file: 'メモ.txt', content: '金曜会議メモ\n- 会議室を予約\n- 議題を送付' },
	en: { folder: 'plans', file: 'note.txt', content: 'Friday meeting notes\n- book room\n- send agenda' },
};

// Starts the Worker on a fresh throw-away state, runs the callback, then stops the
// Worker and removes the state. Desktop and mobile captures each get their own
// state, so demo files created in one never leak into the other.
async function withServer(run) {
	const state = mkdtempSync(join(tmpdir(), 'filego-shots-'));
	const seed = join(state, 'owner-password.txt');
	mkdirSync(state, { recursive: true });
	writeFileSync(seed, PASSWORD, { mode: 0o600 });
	execFileSync(
		'npx',
		['wrangler', 'r2', 'object', 'put', 'filego/auth/initial-owner-password.txt', '--local', '--persist-to', state, '--file', seed],
		{ stdio: 'ignore' },
	);
	rmSync(seed, { force: true });

	const server = spawn(
		'npx',
		[
			'wrangler',
			'dev',
			'--port',
			String(PORT),
			'--persist-to',
			state,
			'--var',
			'BOOTSTRAP_ENABLED:true',
			'--var',
			'SETUP_ARMED:yes',
			'--var',
			`JWT_SECRET:${randomBytes(48).toString('base64')}`,
		],
		// Its own process group, so the whole tree (wrangler, workerd) can be stopped at the end
		{ stdio: ['ignore', 'pipe', 'pipe'], detached: true },
	);
	server.stdout.resume();
	server.stderr.resume();
	try {
		await waitForServer();
		await run();
	} finally {
		try {
			process.kill(-server.pid, 'SIGKILL');
		} catch {
			// already gone
		}
		// Give wrangler and workerd a moment to exit before the temporary state is removed
		await new Promise((resolve) => setTimeout(resolve, 1500));
		rmSync(state, { recursive: true, force: true });
	}
}

async function waitForServer() {
	for (let attempt = 0; attempt < 120; attempt++) {
		try {
			if ((await fetch(`${BASE}/api/auth/methods`)).ok) return;
		} catch {
			// not up yet
		}
		await new Promise((resolve) => setTimeout(resolve, 1000));
	}
	throw new Error('The local Worker did not start');
}

// A share holding a text and a small file, made through the API the same way the upload page does
async function createDemoShare(api, ownerHeaders, lang) {
	const session = await (await api.post('/api/upload-sessions', { headers: ownerHeaders, data: {} })).json();
	const headers = { Authorization: `Bearer ${session.uploadToken}` };
	const upload = (multipart) => api.post(`/api/upload-sessions/${session.sessionId}/files`, { headers, multipart }).then((r) => r.json());
	const text = await upload({ textItems: JSON.stringify({ content: SAMPLE_TEXT[lang], filename: 'note.txt' }) });
	const file = await upload({ files: { name: 'quarterly-report.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4 demo') } });
	const fileIds = [...text.uploadedFiles, ...file.uploadedFiles].map((f) => f.fileId);
	const done = await (
		await api.post(`/api/upload-sessions/${session.sessionId}/complete`, { headers, data: { fileIds, validityDays: 7 } })
	).json();
	return done.retrievalCode;
}

const STORAGE = 'r2';

// The registry starts empty, so the demo mounts one R2 prefix, then puts a folder and a text file in My Files
async function seedMyFiles(api, headers, lang) {
	const post = async (path, data) => {
		const response = await api.post(path, { headers, data });
		if (!response.ok()) throw new Error(`${path} failed with ${response.status()}`);
		return response;
	};
	await post('/api/admin/storages', { id: STORAGE, name: 'R2', type: 'r2', root: 'mounts/r2/', readOnly: false });
	await post('/api/admin/files/mkdir', { storageId: STORAGE, path: MYFILES[lang].folder });
	const session = await (await post('/api/upload-sessions', { target: { kind: 'files', storageId: STORAGE, directory: '' } })).json();
	const auth = { Authorization: `Bearer ${session.uploadToken}` };
	const upload = await api.post(`/api/upload-sessions/${session.sessionId}/files`, {
		headers: auth,
		multipart: { files: { name: MYFILES[lang].file, mimeType: 'text/plain', buffer: Buffer.from(MYFILES[lang].content) } },
	});
	const [{ fileId }] = (await upload.json()).uploadedFiles;
	await api.post(`/api/upload-sessions/${session.sessionId}/complete`, { headers: auth, data: { fileIds: [fileId] } });
}

// HTML5 drags cannot be made with the mouse alone: dispatch the drag with a real DataTransfer inside the page
function dropIntoShare(page, entry) {
	return page.evaluate(
		({ storageId, item }) => {
			const row = document.querySelector(`[data-entry-row="${CSS.escape(item.path)}"]`);
			const zone = document.querySelector('[data-testid="share-dropzone"]');
			if (!row || !zone) throw new Error('the file row or the share window is missing');
			const dt = new DataTransfer();
			dt.setData('application/x-filego-entries', JSON.stringify({ storageId, paths: [item] }));
			row.dispatchEvent(new DragEvent('dragstart', { dataTransfer: dt, bubbles: true, cancelable: true }));
			zone.dispatchEvent(new DragEvent('dragover', { dataTransfer: dt, bubbles: true, cancelable: true }));
			zone.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
		},
		{ storageId: STORAGE, item: entry },
	);
}

let browser;
try {
	mkdirSync(OUT, { recursive: true });
	browser = await chromium.launch(process.env.PLAYWRIGHT_CHROMIUM_PATH ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH } : {});

	const captureGroup = async (run) => {
		await withServer(async () => {
			const api = await playwrightRequest.newContext({ baseURL: BASE, extraHTTPHeaders: { 'CF-Connecting-IP': '198.51.100.10' } });
			try {
				// The first status check claims the owner with the password that was seeded above
				const status = await api.get('/api/auth/methods');
				if (!status.ok()) throw new Error(`Owner setup failed with ${status.status()}`);
				await run(api);
			} finally {
				await api.dispose();
			}
		});
	};

	let address = 20;
	for (const L of LANGS) {
		// URLs and ?lang= use the short code; image names keep the full language tag the docs test expects
		const urlLang = L.lang === 'zh-Hant' ? 'zh' : L.lang;
		const demo = MYFILES[L.lang];
		const open = async (viewport) => {
			const context = await browser.newContext({
				locale: L.locale,
				viewport,
				extraHTTPHeaders: { 'CF-Connecting-IP': `198.51.100.${address++}` },
			});
			return { context, page: await context.newPage() };
		};
		// Each page gets the height that shows what it is about, rather than whatever the window happened to be
		const shot = async (page, name, height) => {
			if (height) await page.setViewportSize({ width: page.viewportSize().width, height });
			await page.screenshot({ path: `${OUT}/${name}.png` });
		};
		const loginOwner = async (api) => {
			const login = await api.post('/api/auth/login/password', { headers: { Origin: BASE }, data: { password: PASSWORD } });
			const cookie = (login.headers()['set-cookie'] ?? '').split(';')[0];
			const { csrfToken } = await login.json();
			return { Origin: BASE, Cookie: cookie, 'X-FileGo-CSRF': csrfToken };
		};
		const signIn = async (page) => {
			await page.goto(`${BASE}/portal/?lang=${urlLang}`);
			await page.getByLabel(L.password, { exact: true }).fill(PASSWORD);
			await page.getByRole('button', { name: L.signIn }).click();
		};
		// Opens the demo folder's parent: the file list on the left, the share window on the right
		const openFiles = async (page) => {
			await page.goto(`${BASE}/portal/files/${STORAGE}?lang=${urlLang}`);
			await page.locator(`[data-entry-row="${demo.file}"]`).waitFor();
		};
		const writeText = async (page) => {
			await page.getByRole('switch', { name: L.addText }).click();
			await page.locator('textarea').first().fill(SAMPLE_TEXT[L.lang]);
			// Let the switch's on-transition settle before the capture: a screenshot can freeze it mid-flight
			await page.waitForTimeout(400);
		};

		// One throw-away state per language: demo files and three shares, then the desktop and the phone shots
		await captureGroup(async (api) => {
			const headers = await loginOwner(api);
			await seedMyFiles(api, headers, L.lang);
			const code = await createDemoShare(api, headers, L.lang);
			// More than one row in the share list
			await createDemoShare(api, headers, L.lang);
			await createDemoShare(api, headers, L.lang);

			const desktop = await open({ width: 1180, height: 760 });
			const { page } = desktop;
			await signIn(page);
			await openFiles(page);
			await dropIntoShare(page, { path: demo.file, name: demo.file, kind: 'file' });
			await writeText(page);
			await shot(page, `portal-${L.lang}`, 760);

			await page.goto(`${BASE}/portal/shares?lang=${urlLang}`);
			await page.getByTestId('share-row').nth(2).waitFor();
			await page.mouse.move(12, 12);
			await shot(page, `share-records-${L.lang}`, 560);

			await page.goto(`${BASE}/portal/security?lang=${urlLang}`);
			await page.getByRole('heading', { name: L.securityTitle }).waitFor();
			await shot(page, `security-settings-${L.lang}`, 1040);
			await desktop.context.close();

			const wide = await open({ width: 1180, height: 760 });
			await wide.page.goto(`${BASE}/retrieve/?lang=${urlLang}#${code}`);
			await wide.page.getByText('quarterly-report.pdf').waitFor();
			await wide.page.getByText(SAMPLE_TEXT[L.lang]).waitFor();
			await shot(wide.page, `retrieve-${L.lang}`, 820);
			await wide.context.close();

			const phone = await open({ width: 375, height: 667 });
			await phone.page.goto(`${BASE}/retrieve/?lang=${urlLang}#${code}`);
			await phone.page.getByText('quarterly-report.pdf').waitFor();
			await phone.page.getByText(SAMPLE_TEXT[L.lang]).waitFor();
			await shot(phone.page, `retrieve-${L.lang}-mobile`);
			await signIn(phone.page);
			await openFiles(phone.page);
			await shot(phone.page, `portal-${L.lang}-mobile`);
			await phone.context.close();
		});
		console.log(`captured ${L.lang}`);
	}
} finally {
	await browser?.close().catch(() => undefined);
}
