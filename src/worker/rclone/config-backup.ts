import { ApiError } from '../errors';
import { json, readJson } from '../http';
import { loadRegistry, saveRegistry, type StorageConfigEntry } from '../storage/registry';
import type { Env } from '../types';
import { requireRcloneBackend, rcloneOwner } from './manager';
import { rcObject, rcPath } from './driver';
import { rcloneObscure, rcloneReveal } from './obscure';
import { confirmProviderChange } from '../shares/provider-change';

// Same backend allowlist as the conversational wizard: only standalone remotes.
// Local/wrapper/command-capable backends stay out.
const BACKENDS = new Set([
	'dropbox',
	'drive',
	'onedrive',
	's3',
	'webdav',
	'ftp',
	'sftp',
	'azureblob',
	'azurefiles',
	'b2',
	'box',
	'googlecloudstorage',
	'gphotos',
	'swift',
	'pcloud',
	'mega',
	'yandex',
	'seafile',
	'storj',
	'koofr',
	'jottacloud',
	'hidrive',
	'opendrive',
	'premiumizeme',
	'putio',
	'sharefile',
	'sugarsync',
	'mailru',
	'pikpak',
	'filefabric',
	'ulozto',
	'internxt',
	'quatrix',
	'internetarchive',
	'oracleobjectstorage',
	'qingstor',
	'hdfs',
]);

const BLANK_ONLY = new Set([
	'service_account_file',
	'service_account_credentials',
	'auth_url',
	'token_url',
	'client_credentials',
	'impersonate',
	'client_credentials_flow',
	'access_scopes',
	'key_file',
	'known_hosts_file',
	'ssh',
	'ssh_command',
	'password_command',
	'config_file',
	'tls_client_cert',
	'tls_client_key',
	'tls_ca_cert',
	'socks_proxy',
	'http_proxy',
	'proxy',
]);

const restrictedField = (field: string) =>
	BLANK_ONLY.has(field) || /(?:^|_)(?:file|filename|command|shell|exec|program|binary|executable|agent|socket|path)(?:_|$)/i.test(field);

const PASSWORD_HINT = /secret|token|credential|password|passphrase|private_key|access_key|api_key|account_key|^pass$/i;

function invalid(message = 'Invalid rclone configuration'): never {
	throw new ApiError(400, 'INVALID_REQUEST', message);
}
function conflict(message = 'The rclone configuration changed; reload before continuing'): never {
	throw new ApiError(409, 'CONFLICT', message);
}

export interface ParsedRemote {
	section: string;
	type: string;
	params: Record<string, string>;
}

// Minimal rclone.conf INI parser: [name] sections with key = value lines.
// Comments (# ;) and blank lines are ignored. Values are taken verbatim
// (already obscured passwords stay obscured, so the text is directly
// reusable by any other rclone client).
export function parseRcloneConf(text: string): ParsedRemote[] {
	if (typeof text !== 'string' || text.length === 0 || text.length > 128 * 1024) invalid('Empty or oversized configuration');
	const lines = text.split(/\r?\n/);
	const remotes: ParsedRemote[] = [];
	let current: { section: string; params: Record<string, string> } | null = null;
	const push = () => {
		const cur = current;
		if (!cur) return;
		const type = cur.params.type;
		if (!type) invalid(`Remote [${cur.section}] has no type`);
		if (!BACKENDS.has(type)) invalid(`Backend ${type} is not supported here`);
		remotes.push({ section: cur.section, type, params: { ...cur.params } });
		current = null;
	};
	for (const raw of lines) {
		const line = raw.trim();
		if (line === '' || line.startsWith('#') || line.startsWith(';')) continue;
		const match = /^\[(.+)\]$/.exec(line);
		if (match) {
			push();
			const name: string = match[1].trim();
			if (!/^[A-Za-z0-9_@-]+$/.test(name) || name.length > 64) invalid('Invalid remote name');
			const dup = remotes.some((r) => r.section === name);
			const curSection: string | undefined = current ? current.section : undefined;
			if (dup || curSection === name) invalid('Duplicate remote name');
			current = { section: name, params: {} };
			continue;
		}
		const eq = line.indexOf('=');
		if (!current || eq < 0) invalid('Configuration must be [name] sections with key = value lines');
		const key = line.slice(0, eq).trim();
		const value = line.slice(eq + 1).trim();
		if (!/^[a-z][a-z0-9_]*$/i.test(key) || key.length > 128) invalid(`Invalid key ${key}`);
		if (value.length > 32768) invalid(`Value for ${key} is too long`);
		if (restrictedField(key)) invalid(`Field ${key} is not allowed here`);
		if (key === 'type') {
			if (!BACKENDS.has(value)) invalid(`Backend ${value} is not supported here`);
		}
		current.params[key] = value;
	}
	push();
	if (remotes.length === 0) invalid('No remotes found in the pasted configuration');
	if (remotes.length > 16) invalid('Too many remotes in one import');
	return remotes;
}

export function serializeRcloneConf(remotes: { name: string; params: Record<string, string> }[]): string {
	return (
		remotes
			.map(({ name, params }) => {
				const entries = Object.entries(params);
				const typeFirst = entries.sort(([a], [b]) => (a === 'type' ? -1 : b === 'type' ? 1 : a.localeCompare(b)));
				return [`[${name}]`, ...typeFirst.map(([k, v]) => `${k} = ${v}`)].join('\n');
			})
			.join('\n\n') + '\n'
	);
}

// Ensure password-like values are obscured the way `rclone obscure` does.
// Already-obscured values (decodable with rclone's key) are preserved verbatim
// so a backup from any other rclone client stays usable; plain values are obscured.
// Plain identifiers are never obscured: rclone only deobscures true password
// fields server-side, so an obscured access key id would be used literally as
// the credential and authentication against the remote would fail.
const PLAIN_FIELDS = new Set(['access_key_id']);
function ensureObscuredField(key: string): boolean {
	if (PLAIN_FIELDS.has(key.toLowerCase())) return false;
	return PASSWORD_HINT.test(key);
}
async function ensureObscured(params: Record<string, string>): Promise<Record<string, string>> {
	const out: Record<string, string> = {};
	for (const [key, value] of Object.entries(params)) {
		if (key === 'type' || value === '') {
			out[key] = value;
			continue;
		}
		if (!ensureObscuredField(key)) {
			out[key] = value;
			continue;
		}
		try {
			await rcloneReveal(value);
			out[key] = value;
		} catch {
			out[key] = await rcloneObscure(value);
		}
	}
	return out;
}

// POST /api/admin/rclone/config/export { storageId? }
// Owner + CSRF + recent reauth: the output contains secrets (obscured, but directly reusable).
export async function handleRcloneExport(request: Request, env: Env): Promise<Response> {
	const owner = await rcloneOwner(request, env, true);
	void owner;
	const backend = requireRcloneBackend(env);
	const rc = backend.client?.();
	if (!rc) throw new ApiError(503, 'STORAGE_UNAVAILABLE', 'Enable the RC extension first');
	const body = rcObject(await readJson<unknown>(request, 4096).catch(() => ({})));
	const storageId = typeof body.storageId === 'string' && body.storageId !== '' ? body.storageId : null;
	let wanted: string[] | null = null;
	if (storageId) {
		const state = await loadRegistry(env);
		const entry = state.entries.find((e) => e.id === storageId && e.type === 'rclone-rc');
		if (!entry?.remoteName) throw new ApiError(404, 'STORAGE_NOT_FOUND', 'Storage not found');
		wanted = [entry.remoteName];
	}
	const dumped = rcObject(await rc.call('config/dump', {}));
	const names = wanted ?? Object.keys(dumped);
	if (names.length === 0) throw new ApiError(404, 'STORAGE_NOT_FOUND', 'No rclone remotes configured');
	const remotes = names.map((name) => {
		const params = rcObject(dumped[name] ?? {});
		const flat: Record<string, string> = {};
		for (const [k, v] of Object.entries(params)) {
			if (typeof v === 'string') flat[k] = v;
			else if (typeof v === 'number' || typeof v === 'boolean') flat[k] = String(v);
		}
		if (!flat.type) throw new ApiError(503, 'STORAGE_UNAVAILABLE', 'Unexpected RC dump shape');
		return { name, params: flat };
	});
	// For single-provider export, rename the internal fg_xxx section to the display
	// name so the downloaded file is immediately reusable elsewhere.
	let filename = 'rclone.conf';
	let content: string;
	if (storageId && remotes.length === 1) {
		const state = await loadRegistry(env);
		const entry = state.entries.find((e) => e.id === storageId);
		const display = (entry?.name ?? storageId).replace(/[^\w@-]+/g, '_').slice(0, 64) || 'rclone';
		content = serializeRcloneConf([{ name: display, params: remotes[0].params }]);
		filename = `${display}.conf`;
	} else {
		content = serializeRcloneConf(remotes);
	}
	return json({ filename, content, remotes: remotes.map((r) => r.name) }, 200, { 'Cache-Control': 'no-store' });
}

// POST /api/admin/rclone/config/import
// { content, displayName?, root?, readOnly?, storageId?, expectedRevision? }
// - without storageId: creates one provider per [section] (or a single provider
//   with displayName/root when the file holds one remote).
// - with storageId: replaces that provider's auth with the pasted single remote.
export async function handleRcloneImport(request: Request, env: Env): Promise<Response> {
	const owner = await rcloneOwner(request, env, true);
	void owner;
	const backend = requireRcloneBackend(env);
	const rc = backend.client?.();
	if (!rc) throw new ApiError(503, 'STORAGE_UNAVAILABLE', 'Enable the RC extension first');
	const body = rcObject(await readJson<unknown>(request, 131072));
	const content = body.content;
	if (typeof content !== 'string') invalid();
	const parsed = parseRcloneConf(content);
	const rootInput = typeof body.root === 'string' ? body.root.trim().replace(/^\/+/, '').replace(/\/+$/, '') : '';
	if (rootInput !== '' && (rootInput.includes('\\') || rootInput.includes(':'))) invalid('The root is not valid');
	if (rootInput !== '') rcPath(rootInput);
	const readOnly = body.readOnly === undefined ? false : body.readOnly;
	if (typeof readOnly !== 'boolean') invalid();
	const storageId = body.storageId === undefined ? undefined : body.storageId;
	if (storageId !== undefined && typeof storageId !== 'string') invalid();

	if (storageId !== undefined) {
		if (parsed.length !== 1) invalid('Pasting multiple remotes cannot replace a single provider');
		const remote = parsed[0];
		const state = await loadRegistry(env);
		if (typeof body.expectedRevision === 'number' && body.expectedRevision !== state.revision) conflict();
		const existing = state.entries.find((e) => e.id === storageId && e.type === 'rclone-rc');
		if (!existing?.remoteName) throw new ApiError(404, 'STORAGE_NOT_FOUND', 'Storage not found');
		// Importing a remote can change the backing account even when the root text is unchanged.
		await confirmProviderChange(env, storageId, body.shareDecision, body.shareIds);
		const params = await ensureObscured(Object.fromEntries(Object.entries(remote.params).filter(([k]) => k !== 'type')));
		// Replace auth in place; the internal remote name never changes.
		try {
			await rc.call('config/update', { name: existing.remoteName, parameters: params, opt: { noObscure: true } });
		} catch {
			throw new ApiError(503, 'STORAGE_UNAVAILABLE', 'The rclone update failed');
		}
		const nextRoot = rootInput;
		const displayName =
			typeof body.displayName === 'string' && body.displayName.trim() !== '' ? body.displayName.trim().slice(0, 100) : existing.name;
		// Verify the replaced remote before committing the registry change.
		const driver = backend.driver?.(existing.remoteName, nextRoot);
		if (!driver) throw new ApiError(503, 'STORAGE_UNAVAILABLE', 'Remote verification is unavailable');
		const stat = await driver.stat('').catch(() => null);
		if (!stat || stat.kind !== 'directory') invalid('Remote root is not a directory');
		await driver.list('', undefined, 1).catch(() => {
			throw new ApiError(503, 'STORAGE_UNAVAILABLE', 'Remote verification is unavailable');
		});
		const next = {
			...state,
			entries: state.entries.map((item) =>
				item.id === storageId
					? {
							...item,
							name: displayName,
							backendType: remote.type,
							root: nextRoot,
							readOnly,
						}
					: item,
			),
		};
		await saveRegistry(env, next);
		return json({ storageId, remote: existing.remoteName, backend: remote.type, root: nextRoot }, 200, {
			'Cache-Control': 'no-store',
		});
	}

	// Create path: one provider per pasted section.
	const displayName = typeof body.displayName === 'string' ? body.displayName.trim().slice(0, 100) : '';
	const state0 = await loadRegistry(env);
	if (typeof body.expectedRevision === 'number' && body.expectedRevision !== state0.revision) conflict();
	let state = state0;
	const createdIds: string[] = [];
	for (const remote of parsed) {
		const internal = `fg_${crypto.randomUUID().replace(/-/g, '')}`;
		const params = await ensureObscured(Object.fromEntries(Object.entries(remote.params).filter(([k]) => k !== 'type')));
		try {
			await rc.call('config/create', { name: internal, type: remote.type, parameters: params, opt: { noObscure: true } });
		} catch {
			// Best effort rollback of already-created remotes in this batch.
			for (const name of createdIds) await rc.call('config/delete', { name }).catch(() => undefined);
			throw new ApiError(503, 'STORAGE_UNAVAILABLE', 'The rclone import failed');
		}
		createdIds.push(internal);
		const name = parsed.length === 1 && displayName !== '' ? displayName : remote.section.slice(0, 100);
		const driver = backend.driver?.(internal, rootInput);
		if (!driver) {
			for (const n of createdIds) await rc.call('config/delete', { name: n }).catch(() => undefined);
			throw new ApiError(503, 'STORAGE_UNAVAILABLE', 'Remote verification is unavailable');
		}
		const stat = await driver.stat('').catch(() => null);
		if (!stat || stat.kind !== 'directory') {
			for (const n of createdIds) await rc.call('config/delete', { name: n }).catch(() => undefined);
			invalid('Remote root is not a directory');
		}
		await driver.list('', undefined, 1).catch(() => {
			throw new ApiError(503, 'STORAGE_UNAVAILABLE', 'Remote verification is unavailable');
		});
		const storageIdNew = `rc-${crypto.randomUUID().replace(/-/g, '')}`;
		const entry: StorageConfigEntry = {
			id: storageIdNew,
			name,
			type: 'rclone-rc',
			remoteName: internal,
			backendType: remote.type,
			root: rootInput,
			readOnly,
		};
		state = { ...state, entries: [...state.entries, entry] };
	}
	await saveRegistry(env, state);
	return json({ storageIds: state.entries.slice(-createdIds.length).map((e) => e.id) }, 201, { 'Cache-Control': 'no-store' });
}
