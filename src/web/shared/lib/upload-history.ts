export type UploadHistoryRecord = {
	id: string;
	provider: string;
	path: string;
	label: string;
	fileCount: number;
	finishedAt: number;
	status: 'success' | 'partial' | 'failed' | 'cancelled';
};

export const UPLOAD_HISTORY_KEY = 'filego:upload-history';
const MAX_HISTORY_RECORDS = 20;

function toRecord(value: unknown): UploadHistoryRecord | undefined {
	if (!value || typeof value !== 'object') return;
	const { id, provider, path, label, fileCount, finishedAt, status } = value as Partial<UploadHistoryRecord>;
	if (
		typeof id !== 'string' ||
		typeof provider !== 'string' ||
		typeof path !== 'string' ||
		typeof label !== 'string' ||
		typeof fileCount !== 'number' ||
		!Number.isSafeInteger(fileCount) ||
		fileCount < 0 ||
		typeof finishedAt !== 'number' ||
		!Number.isFinite(finishedAt) ||
		finishedAt < 0 ||
		finishedAt > 8_640_000_000_000_000 ||
		(status !== 'success' && status !== 'partial' && status !== 'failed' && status !== 'cancelled')
	) {
		return;
	}
	return { id, provider, path, label, fileCount, finishedAt, status };
}

export function readUploadHistory(): UploadHistoryRecord[] {
	try {
		const stored: unknown = JSON.parse(localStorage.getItem(UPLOAD_HISTORY_KEY) ?? 'null');
		if (!Array.isArray(stored)) return [];

		const sorted = stored
			.map(toRecord)
			.filter((record) => record !== undefined)
			.sort((a, b) => b.finishedAt - a.finishedAt);
		const records = new Map<string, UploadHistoryRecord>();
		for (const record of sorted) {
			if (!records.has(record.id)) records.set(record.id, record);
			if (records.size === MAX_HISTORY_RECORDS) break;
		}
		return [...records.values()];
	} catch {
		return [];
	}
}

export function saveUploadHistory(record: UploadHistoryRecord): UploadHistoryRecord[] {
	const latest = readUploadHistory();
	const metadata = toRecord(record);
	if (!metadata) return latest;
	const records = [metadata, ...latest.filter(({ id }) => id !== metadata.id)]
		.sort((a, b) => b.finishedAt - a.finishedAt)
		.slice(0, MAX_HISTORY_RECORDS);
	try {
		localStorage.setItem(UPLOAD_HISTORY_KEY, JSON.stringify(records));
	} catch {
		// The caller can still display the computed history when storage is unavailable.
	}
	return records;
}
