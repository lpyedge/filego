import { deflateSync } from 'node:zlib';
import { test, expect, APIRequestContext, Page } from '@playwright/test';
import { OWNER_PASSWORD, ensureE2EProvider, randomClientIp, useClientAddress, ownerHeaders, ensureFilesView, revealEntry } from './owner';

test.use({ locale: 'en-US' });

async function signIn(page: Page, request: APIRequestContext) {
	await useClientAddress(page, randomClientIp());
	await request.get('/api/auth/methods');
	await page.goto('/portal/?lang=en');
	await page.getByLabel('Password', { exact: true }).fill(OWNER_PASSWORD);
	await page.getByRole('button', { name: 'Sign in with password' }).click();
	await expect(page.getByRole('heading', { name: 'My Files', level: 1 })).toBeVisible();
	await ensureFilesView(page);
}

async function seedManagedFile(
	request: APIRequestContext,
	clientIp: string,
	storageId: string,
	path: string,
	content: string | Buffer,
	mimeType = 'text/plain',
): Promise<void> {
	const headers = await ownerHeaders(request, clientIp);
	const session = await (
		await request.post('/api/upload-sessions', { headers, data: { target: { kind: 'files', storageId, directory: '' } } })
	).json();
	const upload = await request.post(`/api/upload-sessions/${session.sessionId}/files`, {
		headers: { Authorization: `Bearer ${session.uploadToken}`, 'CF-Connecting-IP': clientIp },
		multipart: { files: { name: path, mimeType, buffer: Buffer.from(content) } },
	});
	expect(upload.status()).toBe(200);
	const fileId = ((await upload.json()) as any).uploadedFiles[0].fileId;
	const done = await request.post(`/api/upload-sessions/${session.sessionId}/complete`, {
		headers: { Authorization: `Bearer ${session.uploadToken}`, 'CF-Connecting-IP': clientIp },
		data: { fileIds: [fileId] },
	});
	expect(done.status()).toBe(200);
}

test('a text preview copies, edits and saves with its version', async ({ page, request }) => {
	const clientIp = randomClientIp();
	const name = `edit-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}.txt`;
	await useClientAddress(page, clientIp);
	await request.get('/api/auth/methods');
	const storageId = await ensureE2EProvider(request, await ownerHeaders(request, clientIp));
	await seedManagedFile(request, clientIp, storageId, name, 'original content');
	await signIn(page, request);

	// Open the preview from the file row
	await revealEntry(page, name);
	await page.locator(`[data-entry-row="${name}"]`).dblclick();
	const dialog = page.getByRole('dialog', { name });
	await expect(dialog).toBeVisible();
	await expect(dialog.getByText('original content')).toBeVisible();

	// Edit and save inside the modal
	await dialog.getByRole('button', { name: 'Edit' }).click();
	await dialog.locator('.cm-content').click();
	await page.keyboard.press('ControlOrMeta+A');
	await page.keyboard.type('edited via e2e');
	await dialog.getByRole('button', { name: 'Save' }).click();
	await expect(page.getByText('Saved.')).toBeVisible();

	// The save is confirmed and the modal can close
	await page.keyboard.press('Escape');
	await expect(dialog).toBeHidden();

	// Reopening shows the saved text: the write persisted
	await page.locator(`[data-entry-row="${name}"]`).dblclick();
	const reopened = page.getByRole('dialog', { name });
	await expect(reopened).toBeVisible();
	await expect(reopened.getByText('edited via e2e')).toBeVisible();
});

async function openPreview(page: Page, name: string) {
	await revealEntry(page, name);
	await page.locator(`[data-entry-row="${name}"]`).dblclick();
	const dialog = page.getByRole('dialog', { name });
	await expect(dialog).toBeVisible();
	return dialog;
}

test('a GBK file is read as GBK and saved back as GBK with its line endings', async ({ page, request }) => {
	const clientIp = randomClientIp();
	const name = `gbk-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}.py`;
	await useClientAddress(page, clientIp);
	await request.get('/api/auth/methods');
	const headers = await ownerHeaders(request, clientIp);
	const storageId = await ensureE2EProvider(request, headers);
	// "# 你好世界" and a second Chinese line, CRLF, in GBK
	const gbk = Buffer.from('2320c4e3bac3cac0bde7' + '0d0a' + '7072696e742822c4e3bac3cac0bde72229' + '0d0a', 'hex');
	await seedManagedFile(request, clientIp, storageId, name, gbk, 'application/octet-stream');
	await signIn(page, request);

	const dialog = await openPreview(page, name);
	await expect(dialog.locator('.cm-content')).toContainText('你好世界');
	await expect(dialog.getByLabel('Encoding')).toHaveValue('gb18030');

	await dialog.getByRole('button', { name: 'Edit' }).click();
	await dialog.locator('.cm-content').click();
	await page.keyboard.press('ControlOrMeta+End');
	await page.keyboard.type('# 完');
	await dialog.getByRole('button', { name: 'Save' }).click();
	await expect(page.getByText('Saved.')).toBeVisible();

	const saved = await request.get(`/api/admin/files/content?storageId=${encodeURIComponent(storageId)}&path=${encodeURIComponent(name)}`, {
		headers,
	});
	expect(saved.status()).toBe(200);
	// Same GBK bytes and CRLF as before, plus "# 完" (cdea) appended; nothing re-encoded as UTF-8
	expect((await saved.body()).toString('hex')).toBe(gbk.toString('hex') + '2320cdea');
});

test('a binary file opens as a hex dump and an unnamed text file opens as text', async ({ page, request }) => {
	const clientIp = randomClientIp();
	const stamp = `${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`;
	await useClientAddress(page, clientIp);
	await request.get('/api/auth/methods');
	const storageId = await ensureE2EProvider(request, await ownerHeaders(request, clientIp));
	await seedManagedFile(
		request,
		clientIp,
		storageId,
		`blob-${stamp}.bin`,
		Buffer.from([0x00, 0x01, 0x02, 0x41, 0x42, 0xff]),
		'application/octet-stream',
	);
	await seedManagedFile(request, clientIp, storageId, `notes-${stamp}.unknownext`, 'plain words', 'application/octet-stream');
	await signIn(page, request);

	const hex = await openPreview(page, `blob-${stamp}.bin`);
	await expect(hex.locator('pre')).toHaveText(/00000000 +00 01 02 41 42 ff +\|\.\.\.AB\.\|/);
	await page.keyboard.press('Escape');

	const text = await openPreview(page, `notes-${stamp}.unknownext`);
	await expect(text.getByText('plain words')).toBeVisible();
	await expect(text.getByRole('button', { name: 'Edit' })).toBeVisible();
});

test('closing an edited preview asks before discarding the draft', async ({ page, request }) => {
	const clientIp = randomClientIp();
	const name = `draft-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}.yaml`;
	await useClientAddress(page, clientIp);
	await request.get('/api/auth/methods');
	const storageId = await ensureE2EProvider(request, await ownerHeaders(request, clientIp));
	await seedManagedFile(request, clientIp, storageId, name, 'key: value\n');
	await signIn(page, request);

	const dialog = await openPreview(page, name);
	await dialog.getByRole('button', { name: 'Edit' }).click();
	await dialog.locator('.cm-content').click();
	await page.keyboard.type('x');
	await page.keyboard.press('Escape');
	const confirm = page.getByRole('dialog', { name: 'Discard changes?' });
	await expect(confirm).toBeVisible();
	await confirm.getByRole('button', { name: 'Cancel' }).click();
	await expect(dialog).toBeVisible();
	await page.keyboard.press('Escape');
	await page.getByRole('dialog', { name: 'Discard changes?' }).getByRole('button', { name: 'Discard' }).click();
	await expect(dialog).toBeHidden();
});

test('encoding and line ending convert on save without editing a character; a misread encoding is read-only', async ({ page, request }) => {
	const clientIp = randomClientIp();
	const name = `convert-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}.py`;
	await useClientAddress(page, clientIp);
	await request.get('/api/auth/methods');
	const headers = await ownerHeaders(request, clientIp);
	const storageId = await ensureE2EProvider(request, headers);
	const gbk = Buffer.from('2320c4e3bac3cac0bde7' + '0d0a' + '7072696e742822c4e3bac3cac0bde72229' + '0d0a', 'hex');
	await seedManagedFile(request, clientIp, storageId, name, gbk, 'application/octet-stream');
	await signIn(page, request);

	// Reading it as UTF-8 cannot work: the bytes are not valid there, so nothing may be edited or saved
	const misread = await openPreview(page, name);
	await misread.getByLabel('Encoding').selectOption('utf-8');
	await expect(misread.getByText(/not valid in this encoding/)).toBeVisible();
	await expect(misread.getByRole('button', { name: 'Edit' })).toHaveCount(0);
	await misread.getByLabel('Encoding').selectOption('gb18030');
	await expect(misread.locator('.cm-content')).toContainText('你好世界');

	// Editing: switching the target encoding and line ending keeps the text and enables Save
	await misread.getByRole('button', { name: 'Edit' }).click();
	await expect(misread.getByRole('button', { name: 'Save' })).toBeDisabled();
	await misread.getByLabel('Encoding').selectOption('utf-8');
	await misread.getByLabel('Line ending').selectOption('lf');
	await expect(misread.locator('.cm-content')).toContainText('你好世界');
	await misread.getByRole('button', { name: 'Save' }).click();
	await expect(page.getByText('Saved.')).toBeVisible();

	const saved = await request.get(`/api/admin/files/content?storageId=${encodeURIComponent(storageId)}&path=${encodeURIComponent(name)}`, {
		headers,
	});
	expect((await saved.body()).toString('utf8')).toBe('# 你好世界\nprint("你好世界")\n');
});

// A flat-colour PNG of the given size, built in place so the test needs no fixture file
function solidPng(width: number, height: number, rgb: [number, number, number]): Buffer {
	const crcTable = Array.from({ length: 256 }, (_, n) => {
		let c = n;
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		return c >>> 0;
	});
	const crc = (buf: Buffer) => {
		let c = 0xffffffff;
		for (const byte of buf) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
		return (c ^ 0xffffffff) >>> 0;
	};
	const chunk = (type: string, data: Buffer) => {
		const body = Buffer.concat([Buffer.from(type), data]);
		const head = Buffer.alloc(4);
		head.writeUInt32BE(data.length);
		const tail = Buffer.alloc(4);
		tail.writeUInt32BE(crc(body));
		return Buffer.concat([head, body, tail]);
	};
	const header = Buffer.alloc(13);
	header.writeUInt32BE(width, 0);
	header.writeUInt32BE(height, 4);
	header[8] = 8;
	header[9] = 2;
	const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: width }, () => rgb).flat())]);
	const raw = Buffer.concat(Array.from({ length: height }, () => row));
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk('IHDR', header),
		chunk('IDAT', deflateSync(raw)),
		chunk('IEND', Buffer.alloc(0)),
	]);
}

test('an image zooms with the wheel around the pointer, toggles on double-click and steps between neighbours', async ({
	page,
	request,
}) => {
	const clientIp = randomClientIp();
	const stamp = `${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`;
	await useClientAddress(page, clientIp);
	await request.get('/api/auth/methods');
	const storageId = await ensureE2EProvider(request, await ownerHeaders(request, clientIp));
	await seedManagedFile(request, clientIp, storageId, `0img-${stamp}-a.png`, solidPng(1600, 1000, [200, 40, 40]), 'image/png');
	await seedManagedFile(request, clientIp, storageId, `0img-${stamp}-b.png`, solidPng(300, 200, [40, 40, 200]), 'image/png');
	await signIn(page, request);

	const dialog = await openPreview(page, `0img-${stamp}-a.png`);
	const info = dialog.getByText(/1600 × 1000 px/);
	await expect(info).toBeVisible();
	const fitted = Number((await info.textContent())!.match(/(\d+)%/)![1]);
	expect(fitted).toBeLessThan(100);

	// wheel up over the picture zooms in, wheel down zooms back out
	const area = dialog.getByRole('group', { name: `0img-${stamp}-a.png` });
	const box = (await area.boundingBox())!;
	await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
	await page.mouse.wheel(0, -300);
	await expect.poll(async () => Number((await info.textContent())!.match(/(\d+)%/)![1])).toBeGreaterThan(fitted);
	await page.mouse.wheel(0, 300);
	await expect.poll(async () => Number((await info.textContent())!.match(/(\d+)%/)![1])).toBeLessThanOrEqual(fitted + 1);

	// double-click jumps to 100% and back to the fitted size
	await area.dblclick();
	await expect(info).toContainText('100%');
	await page.waitForTimeout(400); // the viewer ignores a second toggle inside 300 ms
	await area.dblclick();
	await expect(info).not.toContainText('100%');

	// the neighbours of the same kind are one step away
	await expect(dialog.getByText(/^\d+ \/ \d+$/)).toBeVisible();
	await dialog.getByRole('button', { name: 'Next' }).click();
	await expect(page.getByRole('dialog').getByText(/300 × 200 px/)).toBeVisible();
	await page.keyboard.press('ArrowLeft');
	await expect(page.getByRole('dialog').getByText(/1600 × 1000 px/)).toBeVisible();
});

// Touch input is synthesised as pointer events (two pointer ids make a pinch), which is what a phone's browser delivers
async function touch(page: Page, label: string, type: 'pointerdown' | 'pointermove' | 'pointerup', id: number, x: number, y: number) {
	await page.getByRole('group', { name: label }).evaluate(
		(node, args) => {
			(node as any).dispatchEvent(
				new (globalThis as any).PointerEvent(args.type, {
					pointerId: args.id,
					pointerType: 'touch',
					isPrimary: args.id === 1,
					clientX: args.x,
					clientY: args.y,
					bubbles: true,
					cancelable: true,
				}),
			);
		},
		{ type, id, x, y },
	);
}

test('on touch an image pinches to zoom, double-taps to toggle and swipes to the neighbour', async ({ page, request }) => {
	const clientIp = randomClientIp();
	const stamp = `${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`;
	await useClientAddress(page, clientIp);
	await request.get('/api/auth/methods');
	const storageId = await ensureE2EProvider(request, await ownerHeaders(request, clientIp));
	await seedManagedFile(request, clientIp, storageId, `0img-${stamp}-a.png`, solidPng(300, 200, [200, 40, 40]), 'image/png');
	await seedManagedFile(request, clientIp, storageId, `0img-${stamp}-b.png`, solidPng(300, 200, [40, 40, 200]), 'image/png');
	await signIn(page, request);

	const name = `0img-${stamp}-b.png`;
	const dialog = await openPreview(page, name);
	const info = dialog.getByText(/300 × 200 px/);
	await expect(info).toContainText('100%');
	const box = (await dialog.getByRole('group', { name }).boundingBox())!;
	const cx = box.x + box.width / 2;
	const cy = box.y + box.height / 2;
	const percent = async () => Number((await info.textContent())!.match(/(\d+)%/)![1]);

	// two fingers moving apart zoom in
	await touch(page, name, 'pointerdown', 1, cx - 30, cy);
	await touch(page, name, 'pointerdown', 2, cx + 30, cy);
	await touch(page, name, 'pointermove', 2, cx + 90, cy);
	await touch(page, name, 'pointerup', 2, cx + 90, cy);
	await touch(page, name, 'pointerup', 1, cx - 30, cy);
	await expect.poll(percent).toBeGreaterThan(150);

	// a double-tap returns to the fitted size
	for (let i = 0; i < 2; i++) {
		await touch(page, name, 'pointerdown', 3, cx, cy);
		await touch(page, name, 'pointerup', 3, cx, cy);
	}
	await expect(info).toContainText('100%');

	// a swipe to the right on a picture that fits steps to the previous one
	await touch(page, name, 'pointerdown', 4, cx - 80, cy);
	await touch(page, name, 'pointermove', 4, cx + 80, cy);
	await touch(page, name, 'pointerup', 4, cx + 80, cy);
	await expect(page.getByRole('dialog', { name: `0img-${stamp}-a.png` })).toBeVisible();
});
