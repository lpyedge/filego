import { ownerSessionStands } from '../auth/sessions';
import { ApiError } from '../errors';
import { isSessionOpen } from './store';
import { Env, UploadJWTPayload, MultipartJWTPayload } from '../types';
import { getCurrentTimestamp, verifyUploadJWT, isValidUUID, verifyMultipartJWT } from '../utils';

// --- Request helpers ---
export function bearerToken(request: Request): string {
	const authHeader = request.headers.get('Authorization');
	if (!authHeader || !authHeader.startsWith('Bearer ')) {
		throw new ApiError(401, 'AUTH_REQUIRED', 'Unauthorized');
	}
	return authHeader.substring(7);
}

// An upload token is only as good as the Owner session that started it: once that session has ended (sign-out,
// expiry, a password or method change) the token may not start or finish anything. Tokens without the claim
// (issued before it existed) are refused too. Costs two R2 reads, so it runs on the calls that store or publish
// something, not on every multipart part: a part written after sign-out can never be published, because the
// calls that would publish it fail here.
async function assertIssuerStands(env: Env, ownerSessionHash: string | undefined): Promise<void> {
	if (!ownerSessionHash || !(await ownerSessionStands(env.R2_STORAGE, ownerSessionHash, getCurrentTimestamp()))) {
		throw new ApiError(401, 'AUTH_INVALID', 'Sign in required');
	}
}

// Verifies the upload token for a session and that the session is still open
// Checks the upload token and that it belongs to this session, whatever state the session is in
export async function authorizeUploadToken(
	request: Request,
	env: Env,
	sessionId: string,
	options: { issuerMustStand: boolean },
): Promise<UploadJWTPayload> {
	const token = bearerToken(request);
	let payload: UploadJWTPayload;
	try {
		payload = await verifyUploadJWT(token, env.JWT_SECRET);
	} catch {
		throw new ApiError(401, 'AUTH_INVALID', 'Invalid token');
	}

	if (payload.sessionId !== sessionId || !isValidUUID(sessionId)) {
		throw new ApiError(400, 'INVALID_SESSION', 'Invalid session');
	}
	if (options.issuerMustStand) await assertIssuerStands(env, payload.osh);
	return payload;
}

export async function authorizeUpload(request: Request, env: Env, sessionId: string): Promise<UploadJWTPayload> {
	const token = bearerToken(request);
	let payload: UploadJWTPayload;
	try {
		payload = await verifyUploadJWT(token, env.JWT_SECRET);
	} catch {
		throw new ApiError(401, 'AUTH_INVALID', 'Invalid token');
	}

	if (payload.sessionId !== sessionId || !isValidUUID(sessionId)) {
		throw new ApiError(400, 'INVALID_SESSION', 'Invalid session');
	}

	await assertIssuerStands(env, payload.osh);

	if (!(await isSessionOpen(env.R2_STORAGE, sessionId))) {
		throw new ApiError(404, 'SESSION_NOT_FOUND', 'Session not found or already completed');
	}

	return payload;
}

export async function authorizeMultipart(
	request: Request,
	env: Env,
	sessionId: string,
	fileId: string,
	options: { issuerMustStand: boolean },
): Promise<MultipartJWTPayload> {
	const token = bearerToken(request);
	let payload: MultipartJWTPayload;
	try {
		payload = await verifyMultipartJWT(token, env.JWT_SECRET);
	} catch {
		throw new ApiError(401, 'AUTH_INVALID', 'Invalid multipart token');
	}

	if (payload.sessionId !== sessionId || payload.fileId !== fileId) {
		throw new ApiError(403, 'TOKEN_MISMATCH', 'Token does not match upload session');
	}

	if (!isValidUUID(sessionId) || !isValidUUID(fileId)) {
		throw new ApiError(400, 'INVALID_REQUEST', 'Invalid session or file ID format');
	}

	if (options.issuerMustStand) await assertIssuerStands(env, payload.osh);
	return payload;
}
