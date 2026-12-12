import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	readUploadHistory,
	saveUploadHistory,
	UPLOAD_HISTORY_KEY,
	type UploadHistoryRecord,
} from '../../src/web/shared/lib/upload-history';

function record(id: string, finishedAt: number): UploadHistoryRecord {
	return { id, provider: 'local', path: '', label: 'Upload', fileCount: 1, finishedAt, status: 'success' };
}

describe('upload history', () => {
	let stored: string | null;
	const storage = {
		getItem: vi.fn((_key: string) => stored),
		setItem: vi.fn((_key: string, value: string) => {
			stored = value;
		}),
	};

	beforeEach(() => {
		stored = null;
		vi.resetAllMocks();
		vi.stubGlobal('localStorage', storage);
	});

	afterEach(() => vi.unstubAllGlobals());

	it('reads and saves up to 20 unique records ordered by completion time', () => {
		const records = Array.from({ length: 25 }, (_, index) => record(String(index), index));
		stored = JSON.stringify([record('24', 0), ...records]);
		expect(readUploadHistory()).toEqual(records.slice(5).reverse());

		const updated = saveUploadHistory({ ...record('24', 26), status: 'partial' });
		expect(updated).toEqual([{ ...record('24', 26), status: 'partial' }, ...records.slice(5, 24).reverse()]);
		const latest = saveUploadHistory(record('new', 27));
		expect(latest).toEqual([record('new', 27), ...updated.slice(0, 19)]);
		expect(storage.setItem).toHaveBeenLastCalledWith('filego:upload-history', JSON.stringify(latest));
		expect(readUploadHistory()).toEqual(latest);
	});

	it('reads the latest storage value before saving and persists only metadata', () => {
		expect(readUploadHistory()).toEqual([]);
		const fromAnotherTab = { ...record('other', 3), status: 'failed', contents: 'extra stored data' };
		stored = JSON.stringify([fromAnotherTab]);
		const newRecord = { ...record('new', 2), contents: 'file data' };

		const latest = saveUploadHistory(newRecord);
		expect(latest).toEqual([{ ...record('other', 3), status: 'failed' }, record('new', 2)]);
		expect(storage.getItem).toHaveBeenLastCalledWith(UPLOAD_HISTORY_KEY);
		expect(stored).toBe(JSON.stringify(latest));
	});

	it('keeps valid records when individual stored entries are corrupt', () => {
		const valid = record('valid', 1);
		stored = JSON.stringify([
			null,
			{},
			{ ...valid, status: 'pending' },
			{ ...valid, id: 2 },
			{ ...valid, provider: null },
			{ ...valid, path: ['root'] },
			{ ...valid, label: false },
			{ ...valid, fileCount: 1.5 },
			{ ...valid, fileCount: -1 },
			{ ...valid, finishedAt: '1' },
			valid,
		]);
		expect(readUploadHistory()).toEqual([valid]);
	});

	it.each(['{', '{}'])('recovers when storage contains %s', (value) => {
		stored = value;
		expect(readUploadHistory()).toEqual([]);
		const next = record('next', 1);
		expect(saveUploadHistory(next)).toEqual([next]);
		expect(readUploadHistory()).toEqual([next]);
	});

	it('tolerates blocked storage access', () => {
		storage.getItem.mockImplementation(() => {
			throw new DOMException('Storage blocked', 'SecurityError');
		});
		storage.setItem.mockImplementation(() => {
			throw new DOMException('Storage blocked', 'SecurityError');
		});

		expect(readUploadHistory()).toEqual([]);
		const next = record('next', 1);
		expect(saveUploadHistory(next)).toEqual([next]);
	});

	it('returns the computed history when a write exceeds quota', () => {
		const previous = record('previous', 1);
		stored = JSON.stringify([previous]);
		storage.setItem.mockImplementation(() => {
			throw new DOMException('Storage full', 'QuotaExceededError');
		});

		const next = record('next', 2);
		expect(saveUploadHistory(next)).toEqual([next, previous]);
		expect(readUploadHistory()).toEqual([previous]);
	});
});
