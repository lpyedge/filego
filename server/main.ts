/**
 * Node HTTP entrypoint: runs the exact Worker handlers from src/worker/index.ts on Node,
 * for the Docker/self-hosted runtime. The control plane (auth, sessions, share manifests, upload
 * state) lives in a LocalObjectBucket under `<data>/state`; static assets are served from the Vite
 * build in dist/app; the hourly cleanup runs on an interval instead of a cron trigger. The Worker
 * fails closed when a rate-limit binding is missing, so this entry provides in-process limiters
 * with the same numbers as wrangler.jsonc, and sets the CF-Connecting-IP header from the
 * socket address (what Cloudflare's edge does) so per-client limits keep working. Everything else
 * (cookies, origins, passkeys, upload tokens) is the Worker's own code, unchanged.
 *
 * Only two things are configured from outside, as arguments first and environment second:
 *   --port <n>       | PORT              listening port (default 8443)
 *   --data-dir <dir> | FILEGO_DATA_DIR    the system directory (default ./data)
 * The system directory is self-initialising and holds everything else: `state/` (control plane), `myfiles/`,
 * `shares/`, `secrets/jwt-secret` (generated on first start), `tls/` (self-signed pair generated on first start
 * unless you put your own cert.pem + key.pem there) and the optional `config.json` (see FileGoConfig). The server
 * answers HTTPS only. The optional Owner password (--password | OWNER_SETUP_PASSWORD) is the first Owner
 * password on first setup (otherwise one is generated into state/auth/initial-owner-password.txt) and, on any later
 * start, resets the Owner password and force-enables password sign-in. If an instance already serves the port
 * (docker exec), it only applies the password and exits.
 * The whole system directory is protected: it and everything below it can never be chosen as a Local provider.
 */
import { MemoryRateLimiter } from './rate-limit';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { createReadStream } from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { connect } from 'node:net';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import worker from '../src/worker/index';
import { configurationProblem } from '../src/worker/config';
import { clientAddress } from './client-ip';
import { STATIC_SECURITY_HEADERS } from './security-headers';
import type { Env } from '../src/worker/types';
import { R2_CAPABILITIES } from '../src/worker/storages';
import { LocalObjectBucket } from './localstore';
import { canonicalPath } from './localbrowse';
import { localMountPolicy, pathsOverlap } from './local-mount-policy';
import { createNodeRcloneRuntime } from './rclone-runtime';
import { resetOwnerPassword } from '../src/worker/auth/bootstrap';
import { createTransferRunner } from '../src/worker/transfers/runner';

/** An argument (`--name value` or `--name=value`) wins over the environment variable, which wins over the default. */
function setting(name: string, envName: string): string | undefined {
	const args = process.argv.slice(2);
	for (let i = 0; i < args.length; i++) {
		if (args[i] === `--${name}`) return args[i + 1];
		if (args[i].startsWith(`--${name}=`)) return args[i].slice(name.length + 3);
	}
	return process.env[envName] || undefined;
}

const PORT = Number(setting('port', 'PORT') ?? 8443);
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) throw new Error('--port / PORT must be a port number');
const HOST = '0.0.0.0';
// Optional. First setup uses it as the Owner password; on a later start it resets the Owner password (see resetOwnerPassword).
// When an instance is already serving this port (e.g. docker exec), it is only applied and no second server is started.
const OWNER_PASSWORD = setting('password', 'OWNER_SETUP_PASSWORD');
const DATA_DIR = path.resolve(setting('data-dir', 'FILEGO_DATA_DIR') ?? 'data');
const STATE_DIR = path.join(DATA_DIR, 'state');
const FILES_DIR = path.join(DATA_DIR, 'myfiles');
const SHARES_DIR = path.join(DATA_DIR, 'shares');
const APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'app');
const TLS_CERT = path.join(DATA_DIR, 'tls', 'cert.pem');
const TLS_KEY = path.join(DATA_DIR, 'tls', 'key.pem');

/** Everything optional lives in <data>/config.json; a missing file means all defaults. */
interface FileGoConfig {
	/** Host directories that may hold Local providers (default /mnt on Linux/macOS). Never the system directory. */
	mountRoots?: string[];
	/** The one hostname passkeys are bound to. */
	passkeyRpId?: string;
	/** Rate-limit scope id; normally unset. */
	instanceId?: string;
	/** Trust X-Forwarded-* from your own TLS-terminating proxy (only when the process is unreachable directly). */
	trustForwardedHeaders?: boolean;
	/** Allow the optional Rclone RC extension. */
	rclone?: boolean;
	/** Hostname for the generated self-signed certificate (default localhost). */
	tlsHost?: string;
}
function portInUse(port: number): Promise<boolean> {
	return new Promise((resolve) => {
		const socket = connect({ host: '127.0.0.1', port, timeout: 1000 });
		socket.once('connect', () => (socket.destroy(), resolve(true)));
		socket.once('timeout', () => (socket.destroy(), resolve(false)));
		socket.once('error', () => resolve(false));
	});
}
async function loadConfig(): Promise<FileGoConfig> {
	const file = path.join(DATA_DIR, 'config.json');
	let text: string;
	try {
		text = await fsp.readFile(file, 'utf8');
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
		throw error;
	}
	let parsed: unknown = null;
	let problem = 'not an object';
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		problem = (error as Error).message;
	}
	if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error(`${file} is not valid: ${problem}`);
	return parsed as FileGoConfig;
}
await fsp.mkdir(DATA_DIR, { recursive: true });
const config = await loadConfig();

// One bucket instance per physical root: the store serialises mutations per instance, so a
// fresh instance per request would silently drop that serialisation for data storages
const localBuckets = new Map<string, LocalObjectBucket>();

function localBucketFor(root: string): LocalObjectBucket {
	const resolved = canonicalPath(root);
	let bucket = localBuckets.get(resolved);
	if (!bucket) {
		bucket = new LocalObjectBucket(resolved, () => true);
		localBuckets.set(resolved, bucket);
	}
	return bucket;
}
// Host directories Local providers may live under. The system directory is never one of them (protectedPaths below).
const mountRoots = config.mountRoots ?? (process.platform === 'win32' ? [] : ['/mnt']);
const protectedPaths = [
	path.join(process.cwd(), '.env'),
	path.join(process.cwd(), 'src'),
	path.join(process.cwd(), 'server'),
	path.join(process.cwd(), '.git'),
	path.join(process.cwd(), 'node_modules'),
	DATA_DIR,
	path.dirname(APP_DIR),
	path.dirname(fileURLToPath(import.meta.url)),
];
const mountPolicy = localMountPolicy(mountRoots, protectedPaths);
const rcloneBackend = createNodeRcloneRuntime(path.join(DATA_DIR, 'rclone'), config.rclone === true);

const CONTENT_TYPES: Record<string, string> = {
	'.html': 'text/html; charset=utf-8',
	'.js': 'text/javascript; charset=utf-8',
	'.css': 'text/css; charset=utf-8',
	'.json': 'application/json; charset=utf-8',
	'.svg': 'image/svg+xml',
	'.png': 'image/png',
	'.jpg': 'image/jpeg',
	'.jpeg': 'image/jpeg',
	'.gif': 'image/gif',
	'.webp': 'image/webp',
	'.ico': 'image/x-icon',
	'.woff': 'font/woff',
	'.woff2': 'font/woff2',
	'.txt': 'text/plain; charset=utf-8',
	'.map': 'application/json; charset=utf-8',
	'.webmanifest': 'application/manifest+json',
};

async function fileExists(file: string): Promise<boolean> {
	try {
		return (await fsp.stat(file)).isFile();
	} catch {
		return false;
	}
}

function staticResponse(file: string, status: number): Response {
	const type = CONTENT_TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
	const headers: Record<string, string> = { ...STATIC_SECURITY_HEADERS, 'Content-Type': type };
	// Hashed assets are immutable; page shells are never cached so a reload always
	// picks up the current bundle instead of an old one.
	if (file.includes(`${path.sep}assets${path.sep}`)) {
		headers['Cache-Control'] = 'public, max-age=31536000, immutable';
	} else if (file.endsWith('.html')) {
		headers['Cache-Control'] = 'no-store';
	}
	const stream = Readable.toWeb(createReadStream(file)) as unknown as ReadableStream;
	return new Response(stream, { status, headers });
}

/** Approximates the Workers static-assets behaviour (auto trailing slash, 404 page). */
async function serveStatic(request: Request): Promise<Response> {
	const url = new URL(request.url);
	let pathname: string;
	try {
		pathname = decodeURIComponent(url.pathname);
	} catch {
		return new Response('Bad request', { status: 400 });
	}
	const relative = pathname.replace(/^\/+/, '');
	const candidate = path.resolve(APP_DIR, relative);
	if (candidate !== APP_DIR && !candidate.startsWith(APP_DIR + path.sep)) {
		return new Response('Not found', { status: 404 });
	}
	if (await fileExists(candidate)) return staticResponse(candidate, 200);
	const asHtml = `${candidate}.html`;
	if (await fileExists(asHtml)) return staticResponse(asHtml, 200);
	const asIndex = path.join(candidate, 'index.html');
	if (await fileExists(asIndex)) return staticResponse(asIndex, 200);
	// Portal sub-paths (/portal/files/..., /portal/shares, ...) are client-side
	// routes of the single portal page: serve its shell instead of a 404 so
	// bookmarks and shared folder links open directly.
	if (relative === 'portal' || relative.startsWith('portal/')) {
		const shell = path.join(APP_DIR, 'portal', 'index.html');
		if (await fileExists(shell)) return staticResponse(shell, 200);
	}
	const notFound = path.join(APP_DIR, '404.html');
	if (await fileExists(notFound)) return staticResponse(notFound, 404);
	return new Response('Not found', { status: 404 });
}

// The root secret signs sessions/tokens and wraps the keyring. The server owns it: generated once, kept beside the
// data. A state directory that already holds a keyring but no secret file is refused rather than given a fresh
// secret, which would lock the keyring (and everything encrypted under it) for good.
async function rootSecret(): Promise<string> {
	const file = path.join(DATA_DIR, 'secrets', 'jwt-secret');
	try {
		return (await fsp.readFile(file, 'utf8')).trim();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
	}
	const keyring = await fsp.stat(path.join(STATE_DIR, 'auth', 'keyring.json')).then(
		() => true,
		() => false,
	);
	if (keyring) throw new Error(`${file} is missing but the state already has a keyring; restore the original secret into that file.`);
	const secret = randomBytes(48).toString('base64url');
	await fsp.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
	await fsp.writeFile(file, secret, { mode: 0o600, flag: 'wx' });
	return secret;
}

async function buildEnv(): Promise<Env> {
	const control = new LocalObjectBucket(STATE_DIR);
	const filesRoot = canonicalPath(FILES_DIR);
	const stateRoot = canonicalPath(STATE_DIR);
	const sharesRoot = canonicalPath(SHARES_DIR);
	if (pathsOverlap(filesRoot, stateRoot) || pathsOverlap(filesRoot, sharesRoot) || pathsOverlap(stateRoot, sharesRoot))
		throw new Error('My Files, shares and state roots must be disjoint');
	const filesBucket = new LocalObjectBucket(sharesRoot);
	const env: Record<string, unknown> = {
		R2_STORAGE: control,
		R2_FILES: filesBucket,
		RUNTIME_SERVICES: {
			kind: 'node',
			builtinCapabilities: {
				...R2_CAPABILITIES,
				versionBoundRead: false,
				conditionalDelete: true,
				nativeCopy: true,
				nativeMove: true,
				nativeDirectoryMove: true,
			},
			builtinNamespace: `disk:${filesRoot}`,
			builtinBucket: localBucketFor(filesRoot),
			local: { ...mountPolicy, open: localBucketFor },
		},
		RCLONE_BACKEND: rcloneBackend,
		SERVER_DIR_BROWSER: mountPolicy.browse,
		SERVER_DIR_MKDIR: mountPolicy.mkdir,
		ASSETS: { fetch: serveStatic },
		AUTH_LIMITER: new MemoryRateLimiter(10, 60_000),
		RETRIEVE_LIMITER: new MemoryRateLimiter(30, 60_000),
		RETRIEVE_GLOBAL_LIMITER: new MemoryRateLimiter(600, 60_000),
	};
	env.JWT_SECRET = await rootSecret();
	// The data directory is private to this process, so first setup is always armed here.
	env.SETUP_ARMED = 'yes';
	if (OWNER_PASSWORD) env.OWNER_SETUP_PASSWORD = OWNER_PASSWORD;
	if (config.passkeyRpId) env.PASSKEY_RP_ID = config.passkeyRpId;
	if (config.instanceId) env.INSTANCE_ID = config.instanceId;
	// Only during a controlled key rotation: put the old secret in <data>/secrets/jwt-secret-previous
	const previous = await fsp.readFile(path.join(DATA_DIR, 'secrets', 'jwt-secret-previous'), 'utf8').catch(() => '');
	if (previous.trim()) env.JWT_SECRET_PREVIOUS = previous.trim();
	return env as unknown as Env;
}

const env = await buildEnv();
if (OWNER_PASSWORD) {
	const outcome = await resetOwnerPassword(env, OWNER_PASSWORD).catch((error: unknown) => {
		console.error('Owner password reset failed:', error instanceof Error ? error.name : 'error');
		return 'failed';
	});
	const messages: Record<string, string> = {
		reset:
			'Owner password reset; password sign-in is enabled and existing sessions are ended. Remove the password from the start-up settings.',
		unchanged: 'That is already the Owner password; nothing was changed.',
		'no-owner': 'There is no Owner yet; the password is used for first setup.',
		rejected: 'The password needs 8+ characters with letters and digits, and not an obvious one. Nothing was changed.',
		failed: 'The password was not applied.',
	};
	console.log(messages[outcome]);
	// A second process must not start a second server (its start-up would also disturb the running one's transfers)
	if (await portInUse(PORT)) {
		console.log(
			outcome === 'no-owner'
				? `An instance is already serving port ${PORT} but first setup has not run yet: open the site once, then run this again. No second server was started.`
				: `An instance is already serving port ${PORT}: the password was applied to it and no second server was started.`,
		);
		process.exit(outcome === 'reset' || outcome === 'unchanged' ? 0 : 1);
	}
}

// Copy / move batches run in this process, so they outlive the browser that started them. A restart
// interrupts whatever was running (it is settled as failed/skipped, ready to retry); nothing resumes by itself.
env.TRANSFER_RUNNER = createTransferRunner(env);
void env.TRANSFER_RUNNER.reconcile().catch((error: unknown) => console.error('Transfer reconcile failed:', error));
const ctx = {
	waitUntil: (promise: Promise<unknown>) => {
		void promise.catch(() => undefined);
	},
	passThroughOnException: () => undefined,
} as unknown as ExecutionContext;

// Behind a TLS-terminating reverse proxy the request arrives as plain HTTP, while the browser's
// Origin (and the passkey relying party) use the public HTTPS origin - the Worker's same-origin
// checks would refuse every mutating request. Deployments that front this process with their own
// proxy AND make it unreachable directly can opt into trusting the proxy's forwarded headers.
const TRUST_FORWARDED = config.trustForwardedHeaders === true;

function forwardedValue(value: string | string[] | undefined): string | null {
	const first = (Array.isArray(value) ? value[0] : value)?.split(',')[0]?.trim();
	return first ? first : null;
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
	let host = req.headers.host ?? `localhost:${PORT}`;
	// Direct TLS connections are HTTPS; behind a trusted proxy the forwarded proto decides.
	const encrypted = (req.socket as unknown as { encrypted?: boolean }).encrypted === true;
	let scheme = encrypted ? 'https' : 'http';
	if (TRUST_FORWARDED) {
		const proto = forwardedValue(req.headers['x-forwarded-proto']);
		if (proto === 'https' || proto === 'http') scheme = proto;
		const forwardedHost = forwardedValue(req.headers['x-forwarded-host']);
		if (forwardedHost && /^[a-z0-9.-]+(:[0-9]+)?$/i.test(forwardedHost)) host = forwardedHost;
	}
	const url = `${scheme}://${host}${req.url ?? '/'}`;
	const headers = new Headers();
	for (const [name, value] of Object.entries(req.headers)) {
		if (value === undefined) continue;
		headers.set(name, Array.isArray(value) ? value.join(', ') : value);
	}
	// Rate limits are keyed by this header. A value the client sent is never trusted (it would let
	// anyone pick a fresh key per request); it is always replaced by the real peer address.
	headers.set('cf-connecting-ip', clientAddress(req.headers, req.socket.remoteAddress, TRUST_FORWARDED));
	const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
	const init: RequestInit & { duplex?: string } = { method: req.method, headers };
	if (hasBody) {
		init.body = Readable.toWeb(req) as unknown as ReadableStream;
		init.duplex = 'half';
	}
	// Check configuration and control-plane readability, not just a static HTML asset.
	if (req.method === 'GET' && new URL(url).pathname === '/healthz') {
		let healthy = !configurationProblem(env);
		if (healthy) {
			try {
				await env.R2_STORAGE.head('maintenance/instance-id');
			} catch {
				healthy = false;
			}
		}
		res.writeHead(healthy ? 200 : 503, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
		res.end(healthy ? 'ok' : 'not ready');
		return;
	}
	const request = new Request(url, init as RequestInit);
	const response = await worker.fetch(request, env, ctx);

	res.statusCode = response.status;
	const setCookies = (response.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie?.() ?? [];
	response.headers.forEach((value, name) => {
		if (name.toLowerCase() === 'set-cookie') return;
		res.setHeader(name, value);
	});
	if (setCookies.length > 0) res.setHeader('set-cookie', setCookies);
	if (!response.body) {
		res.end();
		return;
	}
	await pipeline(Readable.fromWeb(response.body as never), res);
}

const requestListener = (req: IncomingMessage, res: ServerResponse) => {
	handle(req, res).catch((error: unknown) => {
		console.error('Request failed:', error);
		if (!res.headersSent) {
			res.statusCode = 500;
			res.setHeader('Content-Type', 'text/plain; charset=utf-8');
		}
		res.end('Internal server error');
	});
};

// HTTPS only. The pair in <data>/tls is yours to replace; when it is missing a self-signed one is generated.
async function tlsPair(): Promise<{ cert: Buffer; key: Buffer }> {
	const existing = await Promise.all([fsp.readFile(TLS_CERT), fsp.readFile(TLS_KEY)]).catch(() => null);
	if (existing) return { cert: existing[0], key: existing[1] };
	const host = config.tlsHost ?? 'localhost';
	if (!/^[A-Za-z0-9.-]{1,253}$/.test(host)) throw new Error('config.json tlsHost is not a valid hostname');
	await fsp.mkdir(path.dirname(TLS_CERT), { recursive: true, mode: 0o700 });
	console.log(`Generating a self-signed certificate for ${host} in ${path.dirname(TLS_CERT)}`);
	try {
		await promisify(execFile)('openssl', [
			'req',
			'-x509',
			'-newkey',
			'rsa:2048',
			'-nodes',
			'-days',
			'825',
			'-keyout',
			TLS_KEY,
			'-out',
			TLS_CERT,
			'-subj',
			`/CN=${host}`,
			'-addext',
			`subjectAltName=DNS:${host},DNS:localhost,IP:127.0.0.1`,
		]);
	} catch {
		throw new Error(
			`Could not generate a certificate (is openssl installed?). Put your own cert.pem and key.pem in ${path.dirname(TLS_CERT)}.`,
		);
	}
	await fsp.chmod(TLS_KEY, 0o600);
	return { cert: await fsp.readFile(TLS_CERT), key: await fsp.readFile(TLS_KEY) };
}
const server = createHttpsServer(await tlsPair(), requestListener);

void rcloneBackend.boot().catch(() => undefined);
server.listen(PORT, HOST, () => {
	console.log(`FileGo (Node) listening on https://${HOST}:${PORT}`);
	console.log(`System directory: ${DATA_DIR}`);
});

// The Worker cron (hourly cleanup of expired shares and sessions) as an interval.
// One run happens at startup as well: a process that restarts repeatedly would
// otherwise keep deferring the sweep (and with it, crash-lock reclamation) forever.
const runCleanup = () => {
	const controller = { cron: '0 * * * *', scheduledTime: Date.now() } as unknown as ScheduledController;
	worker.scheduled(controller, env, ctx).catch((error: unknown) => {
		console.error('Scheduled cleanup failed:', error);
	});
};
const CLEANUP_INTERVAL_MS = 60 * 60 * 1000;
const timer = setInterval(runCleanup, CLEANUP_INTERVAL_MS);
timer.unref();
runCleanup();

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
	process.on(signal, () => {
		console.log(`Received ${signal}, shutting down`);
		clearInterval(timer);
		void rcloneBackend
			.shutdown()
			.catch(() => undefined)
			.finally(() => server.close(() => process.exit(0)));
		setTimeout(() => process.exit(0), 5000).unref();
	});
}
