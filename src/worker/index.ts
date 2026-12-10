import {
	handleListTransfers,
	handleCreateTransfer,
	handleDriveTransfer,
	handleDeleteTransfer,
	handleClearFinishedTransfers,
	handleRetryAllTransfers,
	handleRunTransfer,
	handleStopTransfer,
} from './transfers/routes';
import {
	handleOwnerSessionStatus,
	handleLogout,
	handleAuthMethods,
	handlePasswordLogin,
	handlePasswordReauth,
	handleSecurityStatus,
	handleSetMethod,
	handleChangePassword,
	handlePrepareTotp,
	handleConfirmTotp,
	handleRemovePasskey,
	handleRenamePasskey,
	handlePasskeyRegisterOptions,
	handlePasskeyRegisterVerify,
	handlePasskeyLoginOptions,
	handlePasskeyLoginVerify,
	handlePasskeyReauthOptions,
	handlePasskeyReauthVerify,
	handleTotpLogin,
	handleTotpReauth,
} from './auth/routes';
import { configurationProblem } from './config';
import { ApiError, rewriteFsError } from './errors';
import {
	handleListStorages,
	handleListFiles,
	handleStatFile,
	handleFileContent,
	handleSaveFileContent,
	handleTestStorage,
	handleDownloadManagedBundle,
	handleAuthorizeManagedBundle,
} from './files/content';
import {
	handleBrowseServerDir,
	handleBrowseR2Tree,
	handleListR2Buckets,
	handleCreateProvider,
	handleDeleteProvider,
	handleGetProvider,
	handleMkdirServerDir,
	handleUpdateProvider,
} from './files/providers';
import { handleRcloneStatus, handleRcloneInstall, handleRcloneUpdate, handleRcloneCheck, handleRcloneToggle } from './rclone/manager';
import { handleRcProviders, handleRcCreateSession, handleRcSession } from './rclone/config-session';
import { handleRcloneExport, handleRcloneImport } from './rclone/config-backup';
import { handleMkdir, handleDeleteFile, handleCopyMove, handleRename, handleFilesBatch } from './files/routes';
import { withApiHeaders, errorResponse, sessionErrorToApi } from './http';
import { resolveRateLimitScope } from './ratelimit';
import { SessionError } from './session';
import {
	handleListShares,
	handleExtendShare,
	handleRevokeShare,
	handleCreateReferenceShare,
	handleRetrieveChest,
	handleAuthorizeDownload,
	handleDownloadBundle,
	handleAuthorizeShareBundle,
	handleDownloadFile,
} from './shares/routes';
import { cleanupExpired } from './maintenance/cleanup';
import { dataBucket } from './storage/buckets';
import { Env } from './types';
import { handleCompleteUpload } from './uploads/publish';
import {
	handleCreateUploadSession,
	handleUploadFiles,
	handleCreateMultipartUpload,
	handleUploadPart,
	handleAbortMultipartUpload,
	handleCompleteMultipartUpload,
	handleCancelUpload,
} from './uploads/routes';
import { getCurrentTimestamp, redactSecrets, describeFailure } from './utils';

export default {
	async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
		const url = new URL(request.url);
		const path = url.pathname;

		// HTTPS only: anything that is not already HTTPS and not a local development
		// origin (wrangler dev, vite, Playwright, node-smoke) is moved to HTTPS.
		// HSTS below tells browsers to never come back over plain HTTP.
		if (url.protocol === 'http:') {
			const host = url.hostname;
			const local = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
			if (!local) {
				url.protocol = 'https:';
				return new Response(null, {
					status: 301,
					headers: {
						Location: url.toString(),
						'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
						'Cache-Control': 'no-store',
					},
				});
			}
		}

		// Static assets normally never reach the Worker (run_worker_first only covers /api/*)
		if (path !== '/api' && !path.startsWith('/api/')) {
			return env.ASSETS.fetch(request);
		}

		// A deployment that kept an example secret answers nothing: tokens signed with a public value protect nothing
		const problem = configurationProblem(env);
		if (problem) {
			console.error(`Misconfigured deployment: ${problem}`);
			return withApiHeaders(
				errorResponse(
					new ApiError(
						500,
						'SERVER_MISCONFIGURED',
						'This deployment is not configured: deploy it with `npm run deploy` (see DEPLOYMENT.md)',
					),
				),
			);
		}

		await resolveRateLimitScope(env);
		return withApiHeaders(await routeApi(request, env, path));
	},

	// Scheduled event handler (cron job)
	async scheduled(_controller: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> {
		console.log('🧹 Starting scheduled cleanup job at', new Date().toISOString());

		const result = await cleanupExpired(env.R2_STORAGE, getCurrentTimestamp(), dataBucket(env), env);
		const { errors, ...counts } = result;
		console.log('🧹 Cleanup summary:', JSON.stringify(counts));
		const behind = Object.entries(result.backlog)
			.filter(([, pending]) => pending)
			.map(([name]) => name);
		if (behind.length > 0) {
			// Not an error: the next run continues. Seen run after run, it means the job cannot keep up.
			console.warn(`⚠️ Cleanup backlog remains for: ${behind.join(', ')}`);
		}

		// Partial failures are kept and retried by the next run; the invocation is still reported as failed
		// so that the problem shows up in the Worker's logs and observability
		if (errors.length > 0) {
			console.error(`❌ Cleanup finished with ${errors.length} error(s):`, redactSecrets(errors.slice(0, 20).join(' | ')));
			throw new Error(`Cleanup finished with ${errors.length} error(s); remaining work will be retried`);
		}
		console.log('✅ Cleanup completed without errors');
	},
} satisfies ExportedHandler<Env>;

async function routeApi(request: Request, env: Env, path: string): Promise<Response> {
	const segments = path.split('/');
	const method = request.method;

	try {
		if (path === '/api/auth/session' && method === 'GET') {
			return await handleOwnerSessionStatus(request, env);
		}

		if (path === '/api/auth/logout' && method === 'POST') {
			return await handleLogout(request, env);
		}

		if (path === '/api/auth/methods' && method === 'GET') {
			return await handleAuthMethods(env);
		}

		if (path === '/api/auth/login/password' && method === 'POST') {
			return await handlePasswordLogin(request, env);
		}

		if (path === '/api/auth/reauth/password' && method === 'POST') {
			return await handlePasswordReauth(request, env);
		}

		if (path === '/api/admin/transfers' && method === 'GET') return await handleListTransfers(request, env);
		if (path === '/api/admin/transfers' && method === 'POST') return await handleCreateTransfer(request, env);
		if (path === '/api/admin/transfers/clear-finished' && method === 'POST') return await handleClearFinishedTransfers(request, env);
		if (path === '/api/admin/transfers/retry-all' && method === 'POST') return await handleRetryAllTransfers(request, env);
		if (path.match(/^\/api\/admin\/transfers\/[^\/]+$/) && method === 'PUT') return await handleDriveTransfer(request, env, segments[4]);
		if (path.match(/^\/api\/admin\/transfers\/[^\/]+$/) && method === 'DELETE')
			return await handleDeleteTransfer(request, env, segments[4]);
		if (path.match(/^\/api\/admin\/transfers\/[^\/]+\/run$/) && method === 'POST')
			return await handleRunTransfer(request, env, segments[4]);
		if (path.match(/^\/api\/admin\/transfers\/[^\/]+\/stop$/) && method === 'POST')
			return await handleStopTransfer(request, env, segments[4]);

		if (path === '/api/admin/shares' && method === 'GET') {
			return await handleListShares(request, env);
		}

		if (path.match(/^\/api\/admin\/shares\/[^\/]+$/) && method === 'PATCH') {
			return await handleExtendShare(request, env, segments[4]);
		}

		if (path.match(/^\/api\/admin\/shares\/[^\/]+$/) && method === 'DELETE') {
			return await handleRevokeShare(request, env, segments[4]);
		}

		if (path === '/api/admin/security' && method === 'GET') {
			return await handleSecurityStatus(request, env);
		}

		if (path === '/api/admin/security/methods' && method === 'PATCH') {
			return await handleSetMethod(request, env);
		}

		if (path === '/api/admin/security/password' && method === 'POST') {
			return await handleChangePassword(request, env);
		}

		if (path === '/api/admin/security/totp/prepare' && method === 'POST') {
			return await handlePrepareTotp(request, env);
		}

		if (path === '/api/admin/security/totp/confirm' && method === 'POST') {
			return await handleConfirmTotp(request, env);
		}

		if (path.match(/^\/api\/admin\/passkeys\/[^\/]+$/) && method === 'DELETE') {
			return await handleRemovePasskey(request, env, segments[4]);
		}

		if (path.match(/^\/api\/admin\/passkeys\/[^\/]+$/) && method === 'PATCH') {
			return await handleRenamePasskey(request, env, segments[4]);
		}

		if (path === '/api/admin/passkeys/register/options' && method === 'POST') {
			return await handlePasskeyRegisterOptions(request, env);
		}

		if (path === '/api/admin/passkeys/register/verify' && method === 'POST') {
			return await handlePasskeyRegisterVerify(request, env);
		}

		if (path === '/api/auth/passkey/login/options' && method === 'POST') {
			return await handlePasskeyLoginOptions(request, env);
		}

		if (path === '/api/auth/passkey/login/verify' && method === 'POST') {
			return await handlePasskeyLoginVerify(request, env);
		}

		if (path === '/api/auth/reauth/passkey/options' && method === 'POST') {
			return await handlePasskeyReauthOptions(request, env);
		}

		if (path === '/api/auth/reauth/passkey/verify' && method === 'POST') {
			return await handlePasskeyReauthVerify(request, env);
		}

		if (path === '/api/auth/login/totp' && method === 'POST') {
			return await handleTotpLogin(request, env);
		}

		if (path === '/api/auth/reauth/totp' && method === 'POST') {
			return await handleTotpReauth(request, env);
		}

		if (path === '/api/admin/storages' && method === 'GET') {
			return await handleListStorages(request, env);
		}

		if (path === '/api/admin/storages' && method === 'POST') {
			return await handleCreateProvider(request, env);
		}

		if (path === '/api/admin/storages/r2-tree' && method === 'GET') {
			return await handleBrowseR2Tree(request, env);
		}

		if (path === '/api/admin/storages/r2-buckets' && method === 'GET') {
			return await handleListR2Buckets(request, env);
		}

		if (path === '/api/admin/storages/local-tree' && method === 'GET') {
			return await handleBrowseServerDir(request, env);
		}

		if (path === '/api/admin/storages/local-tree' && method === 'POST') {
			return await handleMkdirServerDir(request, env);
		}

		if (path.match(/^\/api\/admin\/storages\/[^\/]+$/) && method === 'GET') {
			return await handleGetProvider(request, env, segments[4]);
		}

		if (path.match(/^\/api\/admin\/storages\/[^\/]+$/) && method === 'PATCH') {
			return await handleUpdateProvider(request, env, segments[4]);
		}

		if (path.match(/^\/api\/admin\/storages\/[^\/]+$/) && method === 'DELETE') {
			return await handleDeleteProvider(request, env, segments[4]);
		}

		if (path === '/api/admin/rclone' && method === 'GET') {
			return await handleRcloneStatus(request, env);
		}

		if (path === '/api/admin/rclone/install' && method === 'POST') {
			return await handleRcloneInstall(request, env);
		}

		if (path === '/api/admin/rclone/update' && method === 'POST') {
			return await handleRcloneUpdate(request, env);
		}

		if (path === '/api/admin/rclone/check-update' && method === 'POST') return await handleRcloneCheck(request, env);
		if (path === '/api/admin/rclone/enable' && method === 'POST') return await handleRcloneToggle(request, env, true);
		if (path === '/api/admin/rclone/disable' && method === 'POST') return await handleRcloneToggle(request, env, false);
		if (path === '/api/admin/rclone/providers' && method === 'GET') return await handleRcProviders(request, env);
		if (path === '/api/admin/rclone/config/export' && method === 'POST') return await handleRcloneExport(request, env);
		if (path === '/api/admin/rclone/config/import' && method === 'POST') return await handleRcloneImport(request, env);
		if (path === '/api/admin/rclone/sessions' && method === 'POST') return await handleRcCreateSession(request, env);
		const wizardRoute = /^\/api\/admin\/rclone\/sessions\/([0-9a-f-]{36})(?:\/(answer|verify|commit|cancel))?$/.exec(path);
		if (wizardRoute && ((!wizardRoute[2] && method === 'GET') || (wizardRoute[2] && method === 'POST')))
			return await handleRcSession(request, env, wizardRoute[1], wizardRoute[2]);

		if (path.match(/^\/api\/admin\/storages\/[^\/]+\/test$/) && method === 'POST') {
			return await handleTestStorage(request, env, segments[4]);
		}

		if (path === '/api/admin/files' && method === 'GET') {
			return await handleListFiles(request, env);
		}

		if (path === '/api/admin/files/stat' && method === 'GET') return await handleStatFile(request, env);

		if (path === '/api/admin/files/content' && (method === 'GET' || method === 'HEAD')) {
			return await handleFileContent(request, env);
		}

		if (path === '/api/admin/files/content' && method === 'PUT') {
			return await handleSaveFileContent(request, env);
		}

		if (path === '/api/admin/files/mkdir' && method === 'POST') {
			return await handleMkdir(request, env);
		}

		if (path === '/api/admin/files/delete' && method === 'POST') {
			return await handleDeleteFile(request, env);
		}

		if (path === '/api/admin/files/rename' && method === 'POST') {
			return await handleRename(request, env);
		}

		if (path === '/api/admin/files/copy' && method === 'POST') {
			return await handleCopyMove(request, env, 'copy');
		}

		if (path === '/api/admin/files/move' && method === 'POST') {
			return await handleCopyMove(request, env, 'move');
		}

		if (path === '/api/admin/files/batch' && method === 'POST') {
			return await handleFilesBatch(request, env);
		}

		if (path === '/api/admin/files/bundle/authorize' && method === 'POST') return await handleAuthorizeManagedBundle(request, env);
		if (path === '/api/admin/files/bundle' && method === 'GET') {
			return await handleDownloadManagedBundle(request, env);
		}

		if (path === '/api/admin/files/share' && method === 'POST') {
			return await handleCreateReferenceShare(request, env);
		}

		if (path === '/api/upload-sessions' && method === 'POST') {
			return await handleCreateUploadSession(request, env);
		}

		if (path.match(/^\/api\/upload-sessions\/[^\/]+\/files$/) && method === 'POST') {
			return await handleUploadFiles(request, env, segments[3]);
		}

		if (path.match(/^\/api\/upload-sessions\/[^\/]+\/multipart\/create$/) && method === 'POST') {
			return await handleCreateMultipartUpload(request, env, segments[3]);
		}

		if (path.match(/^\/api\/upload-sessions\/[^\/]+\/multipart\/[^\/]+\/parts\/[^\/]+$/) && method === 'PUT') {
			// Digits only: parseInt would read "1abc" as part 1
			return await handleUploadPart(request, env, segments[3], segments[5], /^\d{1,5}$/.test(segments[7]) ? Number(segments[7]) : NaN);
		}

		if (path.match(/^\/api\/upload-sessions\/[^\/]+\/multipart\/[^\/]+\/abort$/) && method === 'POST') {
			return await handleAbortMultipartUpload(request, env, segments[3], segments[5]);
		}

		if (path.match(/^\/api\/upload-sessions\/[^\/]+\/multipart\/[^\/]+\/complete$/) && method === 'POST') {
			return await handleCompleteMultipartUpload(request, env, segments[3], segments[5]);
		}

		if (path.match(/^\/api\/upload-sessions\/[^\/]+\/cancel$/) && method === 'POST') {
			return await handleCancelUpload(request, env, segments[3]);
		}

		if (path.match(/^\/api\/upload-sessions\/[^\/]+\/complete$/) && method === 'POST') {
			return await handleCompleteUpload(request, env, segments[3]);
		}

		if (path === '/api/retrieve' && method === 'POST') {
			return await handleRetrieveChest(request, env);
		}

		if (path === '/api/download/authorize' && method === 'POST') {
			return await handleAuthorizeDownload(request, env);
		}

		if (path === '/api/download/bundle/authorize' && method === 'POST') {
			return await handleAuthorizeShareBundle(request, env);
		}

		if (path === '/api/download/bundle' && (method === 'POST' || method === 'GET')) {
			return await handleDownloadBundle(request, env);
		}

		if (path.match(/^\/api\/download\/[^\/]+$/) && (method === 'GET' || method === 'HEAD')) {
			return await handleDownloadFile(request, env, segments[3]);
		}

		return errorResponse(new ApiError(404, 'NOT_FOUND', 'Not Found'));
	} catch (error) {
		if (error instanceof ApiError) {
			return errorResponse(error);
		}
		if (error instanceof SessionError) {
			return errorResponse(sessionErrorToApi(error));
		}
		const mapped = rewriteFsError(error);
		if (mapped instanceof ApiError) {
			return errorResponse(mapped);
		}
		console.error('Error:', describeFailure(error));
		return errorResponse(new ApiError(500, 'INTERNAL_ERROR', 'Internal Server Error'));
	}
}
