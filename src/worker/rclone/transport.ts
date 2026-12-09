import type { FileDriver } from '../files/model';

export const RC_METHODS = [
	'rc/noopauth',
	'rc/list',
	'core/version',
	'config/providers',
	'config/listremotes',
	'config/create',
	'config/update',
	'config/delete',
	'config/dump',
	'config/get',
	'operations/fsinfo',
	'operations/list',
	'operations/stat',
	'operations/uploadfile',
	'operations/mkdir',
	'operations/deletefile',
	'operations/purge',
	'operations/rmdir',
	'operations/copyfile',
	'operations/movefile',
] as const;
export type RcMethod = (typeof RC_METHODS)[number];
export interface RcTransport {
	readonly epoch: string;
	call(method: RcMethod, body: Record<string, unknown>): Promise<unknown>;
	read(remote: string, path: string, range?: { offset: number; length: number }): Promise<Response>;
	upload?(remote: string, path: string, body: ReadableStream<Uint8Array> | null, size: number): Promise<void>;
}

export interface RcloneBackend {
	readonly supported: boolean;
	status(): Promise<{
		installed: boolean;
		version: string | null;
		enabled?: boolean;
		desired?: boolean;
		permitted?: boolean;
		phase?: string;
	}>;
	latestVersion(): Promise<string>;
	install(version: string): Promise<{ version: string; updated: boolean }>;
	update(): Promise<{ version: string | null; updated: boolean }>;
	enable?(): Promise<void>;
	disable?(): Promise<void>;
	client?(): RcTransport | undefined;
	driver?(remote: string, root: string): FileDriver | undefined;
}
