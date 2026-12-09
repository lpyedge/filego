import { ApiError } from '../errors';
import { headFile, listDirectory, readFile, statPath } from '../files/browse';
import type { FileEntry, FilePage, FileRead, RangeResult, StorageCapabilities } from '../files/model';
import { resolveStorage, type ResolvedStorage } from '../storages';
import type { Env } from '../types';
import { mutationDriver, type MutationDriver } from './mutations';
import { writeDriver, type NativeMultipart } from './write';

/** Common application-level storage contract. ObjectBucket and native protocol implementations remain below it. */
export interface Driver extends MutationDriver {
	readonly features: StorageCapabilities;
	writeNew(
		path: string,
		body: ReadableStream<Uint8Array> | null,
		size: number,
		contentType?: string,
		overwrite?: boolean,
	): Promise<FileEntry>;
	multipart?: NativeMultipart;
	nativeMoveDirectory(source: string, target: string): Promise<boolean>;
	nativeTransfer(kind: 'copy' | 'move', source: string, target: string, expectedVersion?: string): Promise<boolean>;
	list(path: string, cursor?: string, limit?: number): Promise<FilePage>;
	stat(path: string): Promise<FileEntry | null>;
	head(path: string): Promise<FileEntry | null>;
	read(path: string, range: RangeResult): Promise<FileRead | null>;
}

export function driverOf(resolved: ResolvedStorage): Driver {
	const mutations = { ...mutationDriver(resolved), ...writeDriver(resolved) };
	const features = resolved.info.capabilities;
	const remote = resolved.driver;
	if (remote)
		return {
			...mutations,
			features,
			list: (path, cursor, limit) => remote.list(path, cursor, limit),
			stat: (path) => remote.stat(path),
			head: (path) => remote.head(path),
			read: (path, range) => remote.read(path, range),
		};
	const store = resolved.store;
	if (!store) throw new ApiError(503, 'STORAGE_UNAVAILABLE', 'This storage is not available');
	return {
		...mutations,
		features,
		list: (path, cursor, limit) => listDirectory(store, path, cursor, limit),
		stat: (path) => statPath(store, path),
		head: (path) => headFile(store, path),
		read: (path, range) => readFile(store, path, range),
	};
}

export async function resolveDriver(env: Env, storageId: unknown): Promise<{ resolved: ResolvedStorage; driver: Driver }> {
	const resolved = await resolveStorage(env, storageId);
	return { resolved, driver: driverOf(resolved) };
}
