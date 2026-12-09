import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { createNodeRcloneBackend } from './rclone';
import { rcloneTriple, isNewerVersion } from '../src/worker/rclone/versions';
import { ApiError } from '../src/worker/errors';
import { createRcDriver, rcName, rcPath, rcObject } from '../src/worker/rclone/driver';
import { RC_METHODS, type RcTransport, type RcMethod } from '../src/worker/rclone/transport';

// Installer release and minimum version for the RC capability probe.
export const RC_CANDIDATE_VERSION = 'v1.72.1';
export const RC_MIN_VERSION = 'v1.60.0';
import { createServer } from 'node:net';

async function freePort(): Promise<number> {
	const probe = createServer();
	await new Promise<void>((resolve, reject) => {
		probe.once('error', reject);
		probe.listen(0, '127.0.0.1', resolve);
	});
	const address = probe.address();
	const port = typeof address === 'object' && address ? address.port : 0;
	await new Promise<void>((resolve, reject) => probe.close((error) => (error ? reject(error) : resolve())));
	if (!port) throw failure();
	return port;
}
function failure(): ApiError {
	return new ApiError(503, 'STORAGE_UNAVAILABLE', 'The optional RC extension is unavailable');
}
export function createNodeRcloneRuntime(root: string, permitted = false) {
	const installer = createNodeRcloneBackend(root);
	const desiredPath = path.join(root, 'enabled.json');
	const config = path.join(root, 'config', 'rclone.conf');
	const cache = path.join(root, 'cache');
	let child: ChildProcess | undefined;
	let transport: RcTransport | undefined;
	let phase = 'disabled';
	let desired = false;
	let serial: Promise<unknown> = Promise.resolve();
	function exclusive<T>(task: () => Promise<T>): Promise<T> {
		const result = serial.then(task, task);
		serial = result.catch(() => undefined);
		return result;
	}
	async function persist(enabled: boolean) {
		await fs.mkdir(root, { recursive: true, mode: 0o700 });
		const temp = `${desiredPath}.${crypto.randomUUID()}.tmp`;
		try {
			await fs.writeFile(temp, JSON.stringify({ enabled }), { mode: 0o600, flag: 'wx' });
			await fs.rename(temp, desiredPath);
		} finally {
			await fs.rm(temp, { force: true });
		}
		desired = enabled;
	}
	async function stop() {
		transport = undefined;
		const active = child;
		child = undefined;
		if (!active || active.exitCode !== null || active.signalCode !== null) return;
		await new Promise<void>((resolve) => {
			const timer = setTimeout(() => {
				active.kill('SIGKILL');
			}, 2000);
			const deadline = setTimeout(() => {
				clearTimeout(timer);
				resolve();
			}, 3500);
			active.once('exit', () => {
				clearTimeout(timer);
				clearTimeout(deadline);
				resolve();
			});
			active.kill('SIGTERM');
		});
		if (active.exitCode === null && active.signalCode === null) {
			child = active;
			throw failure();
		}
	}
	async function start() {
		if (!permitted || !installer.supported) throw failure();
		if (transport) return;
		const installed = await installer.status();
		if (!installed.version || isNewerVersion(installed.version, RC_MIN_VERSION)) throw failure();
		await stop();
		phase = 'starting';
		await fs.mkdir(path.dirname(config), { recursive: true, mode: 0o700 });
		await fs.mkdir(cache, { recursive: true, mode: 0o700 });
		const handle = await fs.open(config, 'a', 0o600);
		await handle.close();
		await fs.chmod(config, 0o600);
		const username = 'filego';
		const password = randomBytes(32).toString('hex');
		const auth = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
		const binary = path.join(root, rcloneTriple(process.platform, process.arch)!.binary);
		const address = `127.0.0.1:${await freePort()}`;
		const endpoint = `http://${address}`;
		const active = spawn(
			binary,
			['rcd', '--rc-addr', address, '--rc-serve', '--config', config, '--cache-dir', cache, '--log-level', 'ERROR'],
			{
				shell: false,
				stdio: 'ignore',
				env: {
					PATH: process.env.PATH,
					HOME: path.dirname(config),
					SystemRoot: process.env.SystemRoot,
					RCLONE_RC_USER: username,
					RCLONE_RC_PASS: password,
				},
			},
		);
		child = active;
		let alive = true;
		let inFlight = 0;
		const onExit = () => {
			alive = false;
			if (child === active) {
				child = undefined;
				transport = undefined;
				phase = 'degraded';
			}
		};
		active.once('error', onExit);
		active.once('exit', onExit);
		async function send(url: string, init: RequestInit): Promise<Response> {
			if (!alive || child !== active || inFlight >= 8) throw failure();
			inFlight++;
			try {
				const response = await fetch(url, { ...init, redirect: 'manual', headers: { Authorization: auth, ...(init.headers ?? {}) } });
				if (!response.ok || !response.body) {
					await response.body?.cancel();
					throw failure();
				}
				const reader = response.body.getReader();
				let released = false;
				const release = () => {
					if (!released) {
						released = true;
						inFlight--;
					}
				};
				return new Response(
					new ReadableStream<Uint8Array>({
						async pull(controller) {
							try {
								const chunk = await reader.read();
								if (chunk.done) {
									release();
									controller.close();
								} else controller.enqueue(chunk.value);
							} catch {
								release();
								controller.error(failure());
							}
						},
						async cancel(reason) {
							try {
								await reader.cancel(reason);
							} finally {
								release();
							}
						},
					}),
					{ status: response.status, headers: response.headers },
				);
			} catch {
				inFlight--;
				throw failure();
			}
		}
		const candidate: RcTransport = {
			epoch: crypto.randomUUID(),
			async call(method: RcMethod, body) {
				if (!(RC_METHODS as readonly string[]).includes(method)) throw failure();
				const response = await send(`${endpoint}/${method}`, {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify(body),
					signal: AbortSignal.timeout(45_000),
				});
				const reader = response.body!.getReader();
				const chunks: Uint8Array[] = [];
				let bytes = 0;
				try {
					for (;;) {
						const chunk = await reader.read();
						if (chunk.done) break;
						bytes += chunk.value.byteLength;
						if (bytes > 4 * 1024 * 1024) throw failure();
						chunks.push(chunk.value);
					}
					return JSON.parse(Buffer.concat(chunks, bytes).toString('utf8')) as unknown;
				} catch {
					await reader.cancel().catch(() => undefined);
					throw failure();
				}
			},
			read(remote, objectPath, range) {
				return send(`${endpoint}/[${rcName(remote)}:]/${rcPath(objectPath).split('/').map(encodeURIComponent).join('/')}`, {
					method: 'GET',
					...(range ? { headers: { Range: `bytes=${range.offset}-${range.offset + range.length - 1}` } } : {}),
					signal: AbortSignal.timeout(300_000),
				});
			},
			async upload(remote, objectPath, content, size) {
				const logical = rcPath(objectPath);
				const slash = logical.lastIndexOf('/');
				const dir = slash < 0 ? '' : logical.slice(0, slash);
				const filename = logical.slice(slash + 1).replace(/"/g, '\\"');
				const boundary = `filego-${randomBytes(24).toString('hex')}`;
				const enc = new TextEncoder();
				const prefix = enc.encode(
					`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`,
				);
				const suffix = enc.encode(`\r\n--${boundary}--\r\n`);
				let started = false,
					received = 0;
				const reader = content?.getReader();
				const body = new ReadableStream<Uint8Array>({
					async pull(controller) {
						if (!started) {
							started = true;
							controller.enqueue(prefix);
							return;
						}
						const next = await reader?.read();
						if (next && !next.done) {
							received += next.value.byteLength;
							if (received > size) throw failure();
							controller.enqueue(next.value);
							return;
						}
						if (received !== size) throw failure();
						controller.enqueue(suffix);
						controller.close();
					},
					cancel(reason) {
						return reader?.cancel(reason);
					},
				});
				const query = new URLSearchParams({ fs: `${rcName(remote)}:`, remote: dir });
				try {
					const response = await send(`${endpoint}/operations/uploadfile?${query}`, {
						method: 'POST',
						headers: {
							'Content-Type': `multipart/form-data; boundary=${boundary}`,
							'Content-Length': String(prefix.byteLength + size + suffix.byteLength),
						},
						body,
						duplex: 'half',
						signal: AbortSignal.timeout(30 * 60_000),
					} as RequestInit);
					await response.text();
				} finally {
					await reader?.cancel().catch(() => undefined);
				}
			},
		};
		try {
			let ready = false;
			for (let attempt = 0; attempt < 20 && alive; attempt++) {
				try {
					await candidate.call('rc/noopauth', {});
					ready = true;
					break;
				} catch {
					await new Promise((resolve) => setTimeout(resolve, 250));
				}
			}
			if (!ready || !alive) throw failure();
			const anonymous = await fetch(`${endpoint}/rc/noopauth`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: '{}',
				redirect: 'manual',
				signal: AbortSignal.timeout(3000),
			});
			await anonymous.body?.cancel();
			if (anonymous.status !== 401 && anonymous.status !== 403) throw failure();
			const version = rcObject(await candidate.call('core/version', {}));
			const methods = rcObject(await candidate.call('rc/list', {}));
			if (
				typeof version.version !== 'string' ||
				isNewerVersion(version.version, RC_MIN_VERSION) ||
				!Array.isArray(methods.commands) ||
				!RC_METHODS.every((method) => methods.commands instanceof Array && methods.commands.some((cmd) => rcObject(cmd).Path === method))
			)
				throw failure();
			transport = candidate;
			phase = 'running';
		} catch {
			await stop();
			phase = 'degraded';
			throw failure();
		}
	}
	return {
		supported: installer.supported,
		async status() {
			return { ...(await installer.status()), enabled: !!transport, desired, permitted, phase };
		},
		latestVersion: installer.latestVersion,
		install(version: string) {
			return exclusive(async () => {
				if (!permitted || child || version !== RC_CANDIDATE_VERSION) throw failure();
				return installer.install(version);
			});
		},
		update() {
			return exclusive(async () => {
				if (!permitted || child) throw failure();
				const status = await installer.status();
				return isNewerVersion(status.version, RC_CANDIDATE_VERSION)
					? installer.install(RC_CANDIDATE_VERSION)
					: { version: status.version!, updated: false };
			});
		},
		enable() {
			return exclusive(async () => {
				await start();
				try {
					await persist(true);
				} catch {
					await stop();
					phase = 'degraded';
					throw failure();
				}
			});
		},
		disable() {
			return exclusive(async () => {
				await persist(false);
				phase = 'stopping';
				await stop();
				phase = 'disabled';
			});
		},
		boot() {
			return exclusive(async () => {
				try {
					desired = JSON.parse(await fs.readFile(desiredPath, 'utf8')).enabled === true;
					if (desired && permitted) await start();
				} catch {
					if (desired) phase = 'degraded';
				}
			});
		},
		shutdown() {
			return exclusive(stop);
		},
		client() {
			return transport;
		},
		driver(remote: string, remoteRoot: string) {
			return transport ? createRcDriver(transport, remote, remoteRoot) : undefined;
		},
	};
}
