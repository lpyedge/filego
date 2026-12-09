import { ApiError } from '../errors';
import { json, readJson } from '../http';
import { loadRegistry, saveRegistry, type StorageConfigEntry } from '../storage/registry';
import type { Env } from '../types';
import { requireRcloneBackend, rcloneOwner } from './manager';
import type { RcTransport, RcloneBackend } from './transport';
import { rcObject, rcPath } from './driver';
import { rcloneObscure } from './obscure';

// Only standalone remote providers. Local/wrapper/command-capable backends remain out of the web wizard.
const BACKENDS = new Set([
	'drive',
	'onedrive',
	'dropbox',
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
const MAX_TTL = 30 * 60 * 1000;
type Phase = 'QUESTION' | 'VERIFY' | 'READY' | 'COMMITTING' | 'CONNECTED' | 'FAILED' | 'CANCELLED' | 'UNKNOWN';
interface Question {
	field: string;
	kind: 'text' | 'password' | 'choice' | 'boolean' | 'number';
	help: string;
	choices: { label: string; value: string }[];
	required: boolean;
	exclusive: boolean;
	hasDefault: boolean;
	safeDefault?: string;
}
interface Session {
	id: string;
	owner: string;
	remote: string;
	backend: string;
	name: string;
	epoch: string;
	phase: Phase;
	step: number;
	revision: number;
	expiresAt: number;
	state?: string;
	question?: Question;
	defaultValue?: string;
	root?: string;
	verifiedAt?: number;
	storageId?: string;
	busy: boolean;
	error?: string;
}
const collections = new WeakMap<RcloneBackend, Map<string, Session>>();
function collection(backend: RcloneBackend) {
	let sessions = collections.get(backend);
	if (!sessions) {
		sessions = new Map();
		collections.set(backend, sessions);
	}
	return sessions;
}
function conflict(message = 'The configuration step changed; reload before continuing'): never {
	throw new ApiError(409, 'CONFLICT', message);
}
function onlyKeys(body: Record<string, unknown>, keys: string[]) {
	if (Object.keys(body).some((key) => !keys.includes(key))) invalid();
}
function invalid(message = 'Invalid configuration request'): never {
	throw new ApiError(400, 'INVALID_REQUEST', message);
}
function client(backend: RcloneBackend): RcTransport {
	const rc = backend.client?.();
	if (!rc) throw new ApiError(503, 'STORAGE_UNAVAILABLE', 'Enable the RC extension first');
	return rc;
}
function view(s: Session) {
	return {
		sessionId: s.id,
		phase: s.phase,
		step: s.step,
		revision: s.revision,
		question: s.question,
		error: s.error,
		storageId: s.storageId,
		root: s.root,
	};
}
const safe = (s: Session, status = 200) => json(view(s), status, { 'Cache-Control': 'no-store' });
function scalar(value: unknown): string | undefined {
	return typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number' ? String(value) : undefined;
}
function accept(s: Session, raw: unknown) {
	const result = rcObject(raw);
	if (typeof result.State !== 'string' || result.State.length > 65536) throw new Error('Invalid RC state');
	s.step++;
	s.revision++;
	s.error = result.Error ? 'Rclone rejected the previous answer; check the current question.' : undefined;
	s.state = result.State;
	s.question = undefined;
	s.defaultValue = undefined;
	if (!result.State) {
		s.phase = result.Error ? 'FAILED' : 'VERIFY';
		return;
	}
	const option = rcObject(result.Option);
	const field = option.Name;
	if (typeof field !== 'string' || !/^[a-z][a-z0-9_]{0,127}$/i.test(field)) {
		s.phase = 'FAILED';
		s.error = 'This backend returned an unapproved configuration field.';
		return;
	}
	const blankOnly = restrictedField(field);
	const secret =
		option.IsPassword === true ||
		/secret|token|credential|password|passphrase|private_key|access_key|api_key|account_key|^pass$/i.test(field);
	let kind: Question['kind'] = secret
		? 'password'
		: option.Type === 'bool'
			? 'boolean'
			: /int|float/.test(String(option.Type))
				? 'number'
				: 'text';
	const examples = Array.isArray(option.Examples) ? option.Examples.slice(0, 100).map(rcObject) : [];
	let choices = secret
		? []
		: examples.flatMap((example) => {
				const value = scalar(example.Value);
				return value === undefined || value.length > 1024 ? [] : [{ value, label: value }];
			});
	if (kind === 'boolean')
		choices = [
			{ value: 'true', label: 'true' },
			{ value: 'false', label: 'false' },
		];
	if (field === 'config_is_local') {
		kind = 'choice';
		choices = [{ value: 'false', label: 'false (headless)' }];
	} else if (blankOnly) {
		kind = 'choice';
		choices = [{ value: '', label: '(not configured)' }];
	} else if (choices.length && kind !== 'boolean') kind = 'choice';
	const def = field === 'config_is_local' ? 'false' : blankOnly ? '' : scalar(option.Default);
	// Only the headless authorization question may carry the provider's raw instruction.
	// It is shown as plain text to the reauthenticated owner, never logged or journaled.
	const help =
		field === 'config_token' && typeof option.Help === 'string'
			? option.Help.slice(0, 16000)
			: field === 'config_is_local'
				? 'Use headless authorization on a separate computer.'
				: typeof option.Help === 'string'
					? option.Help.slice(0, 4000)
					: `Rclone configuration: ${field}`;
	s.defaultValue = def;
	s.question = {
		field,
		kind,
		help,
		choices,
		required: option.Required === true && !blankOnly,
		exclusive: option.Exclusive === true || blankOnly || field === 'config_is_local',
		hasDefault: def !== undefined && (!secret || def === ''),
		...(!secret && def !== undefined ? { safeDefault: def } : {}),
	};
	s.phase = 'QUESTION';
}
async function change(s: Session, rc: RcTransport, method: 'config/create' | 'config/update', args: Record<string, unknown>) {
	s.phase = 'UNKNOWN';
	try {
		accept(s, await rc.call(method, args));
	} catch {
		s.phase = 'UNKNOWN';
		s.question = undefined;
		s.state = undefined;
		s.error = 'The configuration outcome is unknown. Cancel the draft and start again.';
	}
}
function sessionFor(sessions: Map<string, Session>, id: string, owner: string): Session {
	const s = sessions.get(id);
	if (!s || s.owner !== owner) throw new ApiError(404, 'STORAGE_NOT_FOUND', 'Configuration session not found or no longer recoverable');
	if (Date.now() > s.expiresAt && s.phase !== 'CONNECTED') {
		s.phase = 'UNKNOWN';
		s.state = undefined;
		s.question = undefined;
		throw new ApiError(410, 'CONFIG_SESSION_EXPIRED', 'Configuration session expired; start a new configuration');
	}
	return s;
}
export async function handleRcProviders(request: Request, env: Env): Promise<Response> {
	const owner = await rcloneOwner(request, env, false);
	void owner;
	const result = rcObject(await client(requireRcloneBackend(env)).call('config/providers', {}));
	if (!Array.isArray(result.providers)) throw new ApiError(503, 'STORAGE_UNAVAILABLE', 'Unexpected RC provider list');
	return json(
		{
			providers: result.providers
				.map(rcObject)
				.filter((p) => typeof p.Name === 'string' && BACKENDS.has(p.Name))
				.map((p) => ({ name: p.Name, experimental: true })),
		},
		200,
		{ 'Cache-Control': 'no-store' },
	);
}
export async function handleRcCreateSession(request: Request, env: Env): Promise<Response> {
	const owner = await rcloneOwner(request, env, true);
	const backend = requireRcloneBackend(env);
	const rc = client(backend);
	const sessions = collection(backend);
	const body = rcObject(await readJson<unknown>(request, 4096));
	onlyKeys(body, ['backend', 'displayName']);
	if (
		typeof body.backend !== 'string' ||
		!BACKENDS.has(body.backend) ||
		typeof body.displayName !== 'string' ||
		!body.displayName.trim() ||
		body.displayName.length > 100
	)
		invalid();
	const available = rcObject(await rc.call('config/providers', {}));
	if (!Array.isArray(available.providers) || !available.providers.some((provider) => rcObject(provider).Name === body.backend))
		invalid('This backend is not installed');
	for (const [id, s] of sessions)
		if (!s.busy && (s.phase === 'CONNECTED' || s.phase === 'CANCELLED' || s.expiresAt < Date.now())) sessions.delete(id);
	if ([...sessions.values()].some((s) => s.busy || !['UNKNOWN', 'FAILED'].includes(s.phase)) || sessions.size >= 16)
		conflict('Finish or cancel the existing configuration session first');
	const id = crypto.randomUUID();
	const remote = `fg_${id.replace(/-/g, '')}`;
	const s: Session = {
		id,
		owner: owner.key,
		remote,
		backend: body.backend,
		name: body.displayName.trim(),
		epoch: rc.epoch,
		phase: 'UNKNOWN',
		step: 0,
		revision: 0,
		expiresAt: Date.now() + MAX_TTL,
		busy: true,
	};
	sessions.set(id, s);
	try {
		const listed = rcObject(await rc.call('config/listremotes', {}));
		if (!Array.isArray(listed.remotes) || listed.remotes.includes(remote)) conflict('Internal remote name conflict');
		await change(s, rc, 'config/create', { name: remote, type: s.backend, parameters: {}, opt: { nonInteractive: true, all: true } });
		return safe(s, 201);
	} finally {
		s.busy = false;
	}
}
export async function handleRcSession(request: Request, env: Env, id: string, action?: string): Promise<Response> {
	const owner = await rcloneOwner(request, env, request.method !== 'GET');
	const backend = requireRcloneBackend(env);
	const sessions = collection(backend);
	// A lost commit response is resolved by the durable binding, not replayed config writes.
	if (action === 'commit') {
		const state = await loadRegistry(env);
		const committed = state.entries.find((e) => e.id === `rc-${id.replace(/-/g, '')}` && e.type === 'rclone-rc');
		if (committed && sessions.get(id)?.owner === owner.key)
			return json({ sessionId: id, phase: 'CONNECTED', storageId: committed.id }, 200, { 'Cache-Control': 'no-store' });
	}
	const s = sessionFor(sessions, id, owner.key);
	const rc = client(backend);
	if (s.epoch !== rc.epoch) {
		s.phase = 'UNKNOWN';
		s.state = undefined;
		s.question = undefined;
		conflict('RCD restarted; start a new configuration');
	}
	if (!action && request.method === 'GET') {
		assertReadable(s);
		return safe(s);
	}
	if (s.busy) conflict();
	s.busy = true;
	try {
		const body = rcObject(await readJson<unknown>(request, 65536));
		const fields: Record<string, string[]> = {
			answer: ['requestId', 'expectedStep', 'revision', 'value', 'useDefault'],
			verify: ['revision', 'root'],
			commit: ['revision', 'expectedRevision'],
			cancel: ['revision'],
		};
		onlyKeys(body, fields[action ?? ''] ?? []);
		if (action === 'answer') {
			if (typeof body.requestId !== 'string' || !/^[a-zA-Z0-9_-]{8,80}$/.test(body.requestId)) invalid();

			if (s.phase !== 'QUESTION' || !s.question || body.expectedStep !== s.step || body.revision !== s.revision) conflict();
			const q = s.question;
			let value = body.useDefault === true && q.hasDefault ? s.defaultValue : body.value;
			if (
				typeof value !== 'string' ||
				value.length > 32768 ||
				(q.required && !value && !q.hasDefault) ||
				(q.exclusive && !q.choices.some((c) => c.value === value)) ||
				(q.kind === 'number' && !/^-?\d+(\.\d+)?$/.test(value)) ||
				(q.kind === 'boolean' && value !== 'true' && value !== 'false')
			)
				invalid();
			// Secrets are obscured exactly the way `rclone obscure` does before they ever reach
			// the RC daemon or the journal, so the stored remote matches a hand-made rclone config.
			// An empty value means "leave it unset", which must stay empty to remain skippable.
			if (q.kind === 'password' && value !== '') value = await rcloneObscure(value);

			await change(s, rc, 'config/update', {
				name: s.remote,
				parameters: {},
				opt: { nonInteractive: true, all: true, continue: true, state: s.state, result: value },
			});
			return safe(s);
		}
		if (action === 'verify') {
			if (!['VERIFY', 'READY'].includes(s.phase) || body.revision !== s.revision || typeof body.root !== 'string') conflict();
			s.phase = 'VERIFY';
			s.verifiedAt = undefined;
			s.root = undefined;
			const root = rcPath(body.root.replace(/\/$/, ''));
			await rc.call('operations/fsinfo', { fs: `${s.remote}:${root}` });
			const driver = backend.driver?.(s.remote, root);
			if (!driver) throw new ApiError(503, 'STORAGE_UNAVAILABLE', 'Remote verification is unavailable');
			const stat = await driver.stat('');
			if (!stat || stat.kind !== 'directory') invalid('Remote root is not a directory');
			await driver.list('', undefined, 1);
			s.root = root;
			s.verifiedAt = Date.now();
			s.phase = 'READY';
			s.revision++;
			return safe(s);
		}
		if (action === 'commit') {
			if (s.phase !== 'READY' || body.revision !== s.revision || !s.verifiedAt || Date.now() - s.verifiedAt > 120000)
				conflict('Verify the root again before committing');
			const state = await loadRegistry(env);
			const storageId = `rc-${s.id.replace(/-/g, '')}`;
			if (body.expectedRevision !== undefined && body.expectedRevision !== state.revision) conflict();
			const entry: StorageConfigEntry = {
				id: storageId,
				name: s.name,
				type: 'rclone-rc',
				remoteName: s.remote,
				backendType: s.backend,
				root: s.root ?? '',
				readOnly: false,
			};
			s.phase = 'COMMITTING';
			s.storageId = storageId;
			try {
				await saveRegistry(env, { ...state, entries: [...state.entries, entry] });
			} catch (error) {
				s.phase = 'UNKNOWN';
				throw error;
			}
			s.phase = 'CONNECTED';
			s.revision++;
			s.state = undefined;
			return safe(s);
		}
		if (action === 'cancel') {
			if (s.phase === 'CONNECTED' || s.phase === 'COMMITTING') conflict('The remote is already connected');
			const state = await loadRegistry(env);
			if (state.entries.some((e) => e.remoteName === s.remote)) conflict();
			s.phase = 'UNKNOWN';
			await rc.call('config/delete', { name: s.remote });
			s.phase = 'CANCELLED';
			s.question = undefined;
			s.state = undefined;
			return safe(s);
		}
		return invalid();
	} finally {
		s.busy = false;
	}
}
function assertReadable(s: Session) {
	if (s.busy) conflict('A configuration request is still in progress');
}
