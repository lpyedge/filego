import type { StorageInfo } from './files-api';

// The one storage-type label for the whole product: rclone mounts show both the
// gateway and the backend (rclone/s3, rclone/OneDrive, ...), every other mount
// shows its provider type. Callers append their own suffixes (read-only,
// unavailable) instead of re-branching on the type.
export function storageTypeLabel(storage: Pick<StorageInfo, 'type' | 'remote'>, t: (key: 'myfiles.providerType.local') => string): string {
	if (storage.type === 'rclone-rc') {
		const backend = (storage.remote ?? '').trim();
		return backend ? `rclone/${backend}` : 'rclone';
	}
	return t(`myfiles.providerType.${storage.type}` as 'myfiles.providerType.local');
}

// "Name (rclone/backend)" for history and operation titles; plain names pass through.
export function storageDisplayName(storage: Pick<StorageInfo, 'name' | 'type' | 'remote'>): string {
	if (storage.type === 'rclone-rc') return `${storage.name} (rclone/${storage.remote ?? '?'})`;
	return storage.name;
}
