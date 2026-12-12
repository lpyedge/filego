import type { ManagedUploadProgress } from './files-api';
import { readUploadHistory, saveUploadHistory, UPLOAD_HISTORY_KEY, type UploadHistoryRecord } from './upload-history';

export interface ActiveUpload extends ManagedUploadProgress {
	id: string;
	storageId: string;
	path: string;
	provider: string;
	directory: string;
	label: string;
	fileCount: number;
	total: number;
	cancelling?: boolean;
}

let snapshot: { active: ActiveUpload | null; history: UploadHistoryRecord[] } = { active: null, history: readUploadHistory() };
const listeners = new Set<() => void>();
let controller: AbortController | null = null;

function publish(next: typeof snapshot) {
	snapshot = next;
	for (const notify of listeners) notify();
}

if (typeof window !== 'undefined') {
	window.addEventListener('storage', (event) => {
		if (event.key === UPLOAD_HISTORY_KEY || event.key === null) publish({ ...snapshot, history: readUploadHistory() });
	});
}

export function subscribeToUploads(notify: () => void) {
	listeners.add(notify);
	return () => {
		listeners.delete(notify);
	};
}

export function getUploadActivity() {
	return snapshot;
}

export const getActiveUploadId = () => snapshot.active?.id ?? null;
export const getUploadRecords = () => snapshot.history;

export function clearManagedUploadHistory(): boolean {
	try {
		localStorage.removeItem(UPLOAD_HISTORY_KEY);
	} catch {
		return false;
	}
	publish({ ...snapshot, history: [] });
	return true;
}

export function beginManagedUpload(active: ActiveUpload) {
	if (snapshot.active) return null;
	controller = new AbortController();
	publish({ ...snapshot, active });
	return controller.signal;
}

export function updateManagedUpload(progress: ManagedUploadProgress & { directory: string }) {
	if (snapshot.active && !snapshot.active.cancelling) publish({ ...snapshot, active: { ...snapshot.active, ...progress } });
}

export function cancelManagedUpload() {
	const active = snapshot.active;
	// Once Complete is sent it may publish even if the browser loses its response.
	if (!active || active.phase === 'saving' || active.cancelling) return;
	publish({ ...snapshot, active: { ...active, cancelling: true } });
	controller?.abort();
}

export function finishManagedUpload(status: UploadHistoryRecord['status']) {
	const active = snapshot.active;
	if (!active) return;
	controller = null;
	const { id, provider, path, label, fileCount } = active;
	publish({ active: null, history: saveUploadHistory({ id, provider, path, label, fileCount, finishedAt: Date.now(), status }) });
}
