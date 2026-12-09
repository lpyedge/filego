import { requireOwner } from '../auth/sessions';
import { ApiError } from '../errors';
import { json, readJson } from '../http';
import { isNewerVersion } from './versions';
import type { Env } from '../types';
import type { RcloneBackend } from './transport';

export function requireRcloneBackend(env: Env): RcloneBackend {
	const backend = env.RCLONE_BACKEND;
	if (!backend?.supported) throw new ApiError(503, 'STORAGE_UNAVAILABLE', 'Rclone management needs the Node runtime');
	return backend;
}
export async function rcloneOwner(request: Request, env: Env, mutating: boolean) {
	// Personal project: the Owner session (cookie + CSRF + Origin, via
	// requireOwner) is the authentication. The extra recent password
	// re-entry step is intentionally not required on the rclone endpoints.
	return await requireOwner(request, env.R2_STORAGE, env.JWT_SECRET, { mutating });
}
export async function handleRcloneStatus(request: Request, env: Env): Promise<Response> {
	await rcloneOwner(request, env, false);
	const status = await requireRcloneBackend(env).status();
	return json({ supported: true, ...status, latest: null, updateAvailable: false }, 200, { 'Cache-Control': 'no-store' });
}
export async function handleRcloneCheck(request: Request, env: Env): Promise<Response> {
	await rcloneOwner(request, env, true);
	const backend = requireRcloneBackend(env);
	const status = await backend.status();
	const latest = await backend.latestVersion();
	return json({ ...status, supported: true, latest, updateAvailable: isNewerVersion(status.version, latest) }, 200, {
		'Cache-Control': 'no-store',
	});
}
export async function handleRcloneInstall(request: Request, env: Env): Promise<Response> {
	await rcloneOwner(request, env, true);
	const backend = requireRcloneBackend(env);
	const body = await readJson<{ version?: unknown }>(request, 1024);
	const version = body.version ?? 'v1.72.1';
	if (typeof version !== 'string' || version !== 'v1.72.1')
		throw new ApiError(400, 'INVALID_REQUEST', 'Only the pinned Rclone release can be installed');
	try {
		return json(await backend.install(version), 200, { 'Cache-Control': 'no-store' });
	} catch {
		throw new ApiError(503, 'STORAGE_UNAVAILABLE', 'The rclone download or install failed');
	}
}
export async function handleRcloneUpdate(request: Request, env: Env): Promise<Response> {
	await rcloneOwner(request, env, true);
	try {
		return json(await requireRcloneBackend(env).update(), 200, { 'Cache-Control': 'no-store' });
	} catch {
		throw new ApiError(503, 'STORAGE_UNAVAILABLE', 'The rclone update failed');
	}
}
export async function handleRcloneToggle(request: Request, env: Env, enable: boolean): Promise<Response> {
	await rcloneOwner(request, env, true);
	const backend = requireRcloneBackend(env);
	try {
		const toggle = enable ? backend.enable : backend.disable;
		if (!toggle) throw new Error();
		await toggle();
		return json(await backend.status(), 200, { 'Cache-Control': 'no-store' });
	} catch {
		throw new ApiError(503, 'STORAGE_UNAVAILABLE', 'The optional Rclone extension could not be changed');
	}
}
