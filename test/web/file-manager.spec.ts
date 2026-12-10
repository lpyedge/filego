/// <reference types="vite/client" />
import { describe, it, expect, vi, afterEach } from 'vitest';
import { filesApi } from '../../src/web/shared/lib/files-api';
import en from '../../src/web/shared/i18n/locales/en.json';

const sources = import.meta.glob(
	['../../src/web/shared/components/**/*.{ts,tsx}', '../../src/shared/*.ts', '../../src/web/shared/lib/operation-records.ts'],
	{
		query: '?raw',
		import: 'default',
		eager: true,
	},
) as Record<string, string>;

afterEach(() => {
	vi.restoreAllMocks();
});

describe('file manager operation logic', () => {
	it('shares one call with every selected file path for aggregate selection', async () => {
		const seen: unknown[] = [];
		vi.stubGlobal(
			'fetch',
			vi.fn(async (_url: string, init?: RequestInit) => {
				seen.push(init?.body ? JSON.parse(init.body as string) : null);
				return new Response(JSON.stringify({ retrievalCode: 'ABC123', expiryDate: null }), {
					status: 200,
					headers: { 'Content-Type': 'application/json' },
				});
			}),
		);
		const result = await filesApi.share('csrf', 'r2', ['a.txt', 'b.txt']);
		expect(result.retrievalCode).toBe('ABC123');
		expect(seen).toEqual([{ storageId: 'r2', paths: ['a.txt', 'b.txt'] }]);
	});

	it('uses shared menu and dialog primitives instead of native prompts', () => {
		const modal = Object.entries(sources).find(([path]) => path.endsWith('/FileManagerModal.tsx'))?.[1] ?? '';
		expect(modal.length).toBeGreaterThan(0);
		expect(modal).toContain("from '@/components/Menu'");
		expect(modal).toContain("from '@/components/ConfirmDialog'");
		expect(modal).toContain("from '@/components/MoveCopyDialog'");
		expect(modal).not.toContain('window.confirm');
		expect(modal).not.toContain('window.prompt');
		expect(modal).toContain('onContextMenu');
		// Row rendering lives in FileRow; its long-press (menu, or drag to the share bubble) lives in useRowTouch.
		const row = Object.entries(sources).find(([path]) => path.endsWith('/file-manager/FileRow.tsx'))?.[1] ?? '';
		expect(row).toContain('useRowTouch');
		const touch = Object.entries(sources).find(([path]) => path.endsWith('/file-manager/useRowTouch.ts'))?.[1] ?? '';
		expect(touch).toContain("'touchstart'");
		expect(modal).toContain('selectedCount');
	});

	it('keeps the selection toolbar always visible with select-all inside', () => {
		const modal = Object.entries(sources).find(([path]) => path.endsWith('/FileManagerModal.tsx'))?.[1] ?? '';
		expect(modal.length).toBeGreaterThan(0);
		// The toolbar itself is no longer gated on having a selection; the action buttons are.
		const toolbarAt = modal.indexOf('role="toolbar"');
		const checkboxAt = modal.indexOf("aria-label={t('myfiles.selectAll')}");
		expect(toolbarAt).toBeGreaterThan(-1);
		expect(checkboxAt).toBeGreaterThan(toolbarAt);
		expect(modal.slice(toolbarAt, checkboxAt)).not.toContain('selectedEntries.length > 0');
		// The old standalone select-all row above the list is gone (checkbox lives in the toolbar).
		expect(modal).not.toContain('mb-1 flex items-center gap-2 px-2 py-1');
		expect(modal).toContain('node.indeterminate');
	});

	it('accepts OS file and folder drops on the whole My Files area', () => {
		const modal = Object.entries(sources).find(([path]) => path.endsWith('/FileManagerModal.tsx'))?.[1] ?? '';
		expect(modal).toContain('data-testid="myfiles-dropzone"');
		expect(modal).toContain('useOsFileDrop');
		expect(modal).toContain('planDroppedUpload');
		expect(modal).toContain('myfiles.dropFilesHere');
		// Internal row drags never arm the dropzone, so share-composer drags keep working.
		expect(modal).toContain('application/x-filego-entries');
		const drop = Object.entries(sources).find(([path]) => path.endsWith('/file-manager/useOsFileDrop.ts'))?.[1] ?? '';
		expect(drop).toContain('collectDroppedTree');
		expect(drop).toContain("includes('Files')");
		// The entry traversal itself lives in the shared lib (covered by drop-upload.spec.ts).
		expect(modal).toContain('@/lib/drop-upload');
	});

	it('lists providers at the move/copy root and crosses storages', () => {
		const dialog = Object.entries(sources).find(([path]) => path.endsWith('/MoveCopyDialog.tsx'))?.[1] ?? '';
		expect(dialog.length).toBeGreaterThan(0);
		// The root level names every provider instead of one storage's folders.
		expect(dialog).toContain('data-testid="movecopy-providers"');
		expect(dialog).toContain('destStorageId');
		// The submit path carries the chosen storage; the form stays disabled until one is picked.
		expect(dialog).toContain('onSubmit({ destStorageId, destDir: dest');
	});

	it('records every copy/move with per-file outcomes for later retry', () => {
		const modal = Object.entries(sources).find(([path]) => path.endsWith('/FileManagerModal.tsx'))?.[1] ?? '';
		expect(modal).toContain('appendRecord');
		expect(modal).toContain('myfiles.targetNotWritable');
		expect(modal).toContain('runOperation');
		const history = Object.entries(sources).find(([path]) => path.endsWith('/HistoryPage.tsx'))?.[1] ?? '';
		expect(history).toContain('useOperationRecords');
		expect(history).toContain('myfiles.opRetryFailed');
		expect(history).toContain('myfiles.opFilter');
	});

	it('treats overwrite onto the same path as a no-op instead of deleting first', () => {
		const modal = Object.entries(sources).find(([path]) => path.endsWith('/FileManagerModal.tsx'))?.[1] ?? '';
		const engine = Object.entries(sources).find(([path]) => path.endsWith('/shared/transfer-engine.ts'))?.[1] ?? '';
		expect(modal).toContain('runOperation');
		expect(engine).toContain('source.path === dest.path');
		// The same-path check comes before any request to the storage
		expect(engine.indexOf('source.path === dest.path')).toBeLessThan(engine.indexOf('api.step('));
	});

	it('drags rows with a compact ghost instead of the whole list', () => {
		const row = Object.entries(sources).find(([path]) => path.endsWith('/file-manager/FileRow.tsx'))?.[1] ?? '';
		expect(row.length).toBeGreaterThan(0);
		// A custom drag image names the dragged entries; the row dims while it flies.
		expect(row).toContain('onDragEnd');
		expect(row).toContain('opacity-50');
		// Clicks with jitter must not start a drag: the native gesture is
		// cancelled unless the button was held down first.
		expect(row).toContain('DRAG_HOLD_MS');
		expect(row).toContain('preventDefault');
		// Rows are not text-selectable: otherwise the browser drags the text
		// selection (the whole visible list) instead of the row element.
		const tree = Object.entries(sources).find(([path]) => path.endsWith('/ShareFileTree.tsx'))?.[1] ?? '';
		expect(tree).toContain('select-none');
		const modal = Object.entries(sources).find(([path]) => path.endsWith('/FileManagerModal.tsx'))?.[1] ?? '';
		expect(modal).toContain('setDragImage');
	});

	it('clicking rows never selects: directories enter, files do nothing', () => {
		const modal = Object.entries(sources).find(([path]) => path.endsWith('/FileManagerModal.tsx'))?.[1] ?? '';
		expect(modal).toContain("if (entry.kind === 'directory') goTo(entry.path);");
		// File names are plain text now; preview stays on double-click and the menus.
		const row = Object.entries(sources).find(([path]) => path.endsWith('/file-manager/FileRow.tsx'))?.[1] ?? '';
		expect(row).not.toContain('api.nameClick');
		expect(row).toContain('api.rowDoubleClick');
	});

	it('keeps one icon system: 20px standalone glyphs, gray directories', () => {
		const tree = Object.entries(sources).find(([path]) => path.endsWith('/ShareFileTree.tsx'))?.[1] ?? '';
		expect(tree).toContain('text-gray-400');
		expect(tree).not.toContain('text-amber-400');
		expect(tree).toContain('<DownloadIcon width={18} height={18} />');
		// Standalone buttons use the 20px default glyph: no explicit size overrides.
		const menu = Object.entries(sources).find(([path]) => path.endsWith('/Menu.tsx'))?.[1] ?? '';
		expect(menu).not.toContain('MoreIcon width');
	});

	it('has accessible labels for the new selection and menu actions', () => {
		for (const key of [
			'myfiles.actions',
			'myfiles.more',
			'myfiles.selectItem',
			'myfiles.selectedCount',
			'myfiles.selectAll',
			'myfiles.moveDeleteSource',
			'myfiles.openItem',
			'myfiles.move',
			'myfiles.deleteConfirmMultiple',
			'myfiles.shareMultiple',
			'myfiles.dropFilesHere',
			'common.confirm',
		] as const) {
			expect((en as Record<string, string>)[key]?.trim().length, key).toBeGreaterThan(0);
		}
	});
});
