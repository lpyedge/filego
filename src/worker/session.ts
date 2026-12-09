import { LIMITS } from './limits';
import type { ChestFile } from './types';

export type SessionStatus = 'OPEN' | 'COMPLETED' | 'REVOKED' | 'ABANDONED' | 'PUBLISHED';
export type UploadTarget = { kind: 'share' } | { kind: 'files'; storageId: string; directory: string };
type MultipartState = 'ACTIVE' | 'ABORTED' | 'COMPLETED';
export interface MultipartUploadEntry {
	fileId: string;
	uploadId: string;
	state: MultipartState;
	createdAt: number;
	size: number;
	directPath?: string;
}
export interface SessionRecord {
	version: 1;
	sessionId: string;
	status: SessionStatus;
	target: UploadTarget;
	createdAt: number;
	files: ChestFile[];
	multipartUploads: MultipartUploadEntry[];
	retrievalCode: string | null;
	validityDays: number | null;
	expiresAt: number | null;
	fileIds: string[] | null;
}
type SessionErrorCode =
	'NOT_FOUND' | 'NOT_OPEN' | 'ALREADY_EXISTS' | 'INVALID_TRANSITION' | 'QUOTA_FILES' | 'QUOTA_BYTES' | 'CONFLICT' | 'CORRUPT_RECORD';
export class SessionError extends Error {
	constructor(
		readonly code: SessionErrorCode,
		message: string,
	) {
		super(message);
		this.name = 'SessionError';
	}
}
const TRANSITIONS: Record<SessionStatus, readonly SessionStatus[]> = {
	OPEN: ['COMPLETED', 'PUBLISHED', 'ABANDONED'],
	COMPLETED: ['REVOKED'],
	REVOKED: [],
	ABANDONED: [],
	PUBLISHED: [],
};
export const sessionKey = (id: string) => `sessions/${id}`;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isString = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const isNumber = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);
const isSize = (v: unknown): v is number => isNumber(v) && v >= 0;
const isFile = (v: unknown): boolean =>
	isObject(v) &&
	isString(v.fileId) &&
	isString(v.filename) &&
	isSize(v.size) &&
	isString(v.mimeType) &&
	typeof v.isText === 'boolean' &&
	(v.fileExtension === null || typeof v.fileExtension === 'string') &&
	(v.publishedPath === undefined || isString(v.publishedPath));
const isMultipart = (v: unknown): boolean =>
	isObject(v) &&
	isString(v.fileId) &&
	isString(v.uploadId) &&
	['ACTIVE', 'ABORTED', 'COMPLETED'].includes(v.state as string) &&
	isSize(v.createdAt) &&
	isSize(v.size) &&
	(v.directPath === undefined || isString(v.directPath));
const isTarget = (v: unknown): boolean =>
	isObject(v) && (v.kind === 'share' || (v.kind === 'files' && isString(v.storageId) && typeof v.directory === 'string'));
export function parseSessionRecord(value: unknown): SessionRecord {
	if (
		!isObject(value) ||
		value.version !== 1 ||
		!isString(value.sessionId) ||
		!Object.prototype.hasOwnProperty.call(TRANSITIONS, value.status as string) ||
		!isTarget(value.target) ||
		!isSize(value.createdAt) ||
		!Array.isArray(value.files) ||
		!value.files.every(isFile) ||
		!Array.isArray(value.multipartUploads) ||
		!value.multipartUploads.every(isMultipart) ||
		!(value.retrievalCode === null || isString(value.retrievalCode)) ||
		!(value.validityDays === null || isNumber(value.validityDays)) ||
		!(value.expiresAt === null || isSize(value.expiresAt)) ||
		!(value.fileIds === null || (Array.isArray(value.fileIds) && value.fileIds.every(isString)))
	)
		throw new SessionError('CORRUPT_RECORD', 'Session record failed validation');
	if ((value.status === 'COMPLETED' || value.status === 'REVOKED') && (!value.retrievalCode || !value.fileIds))
		throw new SessionError('CORRUPT_RECORD', 'Share record is incomplete');
	if (value.status === 'PUBLISHED' && (value.retrievalCode !== null || !value.fileIds))
		throw new SessionError('CORRUPT_RECORD', 'Publication record is incomplete');
	return value as unknown as SessionRecord;
}
export async function createSessionRecord(
	bucket: R2Bucket,
	init: { sessionId: string; createdAt: number; target?: UploadTarget },
): Promise<SessionRecord> {
	const record: SessionRecord = {
		version: 1,
		sessionId: init.sessionId,
		createdAt: init.createdAt,
		target: init.target ?? { kind: 'share' },
		status: 'OPEN',
		files: [],
		multipartUploads: [],
		retrievalCode: null,
		validityDays: null,
		expiresAt: null,
		fileIds: null,
	};
	const stored = await bucket.put(sessionKey(init.sessionId), JSON.stringify(record), {
		httpMetadata: { contentType: 'application/json' },
		onlyIf: new Headers({ 'If-None-Match': '*' }),
	});
	if (!stored) throw new SessionError('ALREADY_EXISTS', 'Session already exists');
	return record;
}
export async function getSessionRecord(bucket: R2Bucket, sessionId: string): Promise<{ record: SessionRecord; etag: string } | null> {
	const object = await bucket.get(sessionKey(sessionId));
	if (!object) return null;
	let parsed: unknown;
	try {
		parsed = await object.json();
	} catch {
		throw new SessionError('CORRUPT_RECORD', 'Session record is not valid JSON');
	}
	return { record: parseSessionRecord(parsed), etag: object.etag };
}
export async function updateSession(
	bucket: R2Bucket,
	sessionId: string,
	mutate: (current: SessionRecord, now: number) => SessionRecord,
	now = Math.floor(Date.now() / 1000),
): Promise<SessionRecord> {
	for (let attempt = 0; attempt < 8; attempt++) {
		const found = await getSessionRecord(bucket, sessionId);
		if (!found) throw new SessionError('NOT_FOUND', 'Session not found');
		const next = parseSessionRecord(mutate(found.record, now));
		if (next === found.record) return next;
		const stored = await bucket.put(sessionKey(sessionId), JSON.stringify(next), {
			httpMetadata: { contentType: 'application/json' },
			onlyIf: { etagMatches: found.etag },
		});
		if (stored) return next;
		await new Promise((resolve) => setTimeout(resolve, Math.random() * 25 * (attempt + 1)));
	}
	throw new SessionError('CONFLICT', 'Session changed concurrently; try again');
}
export function transitionSession(
	bucket: R2Bucket,
	id: string,
	to: SessionStatus,
	patch: Partial<Pick<SessionRecord, 'retrievalCode' | 'validityDays' | 'expiresAt' | 'fileIds'>> = {},
	now?: number,
) {
	return updateSession(
		bucket,
		id,
		(current) => {
			if (!TRANSITIONS[current.status].includes(to))
				throw new SessionError('INVALID_TRANSITION', `Cannot move session from ${current.status} to ${to}`);
			return { ...current, ...patch, status: to };
		},
		now,
	);
}
export function requireOpen(record: SessionRecord | undefined): asserts record is SessionRecord {
	if (!record || record.status !== 'OPEN') throw new SessionError('NOT_OPEN', 'Session is no longer accepting uploads');
}
export const QUOTA_LIMITS = { maxFiles: LIMITS.maxFilesPerSession, maxBytes: LIMITS.maxSessionBytes };
export function checkQuota(record: SessionRecord, extra: { files: number; bytes: number } = { files: 0, bytes: 0 }, limits = QUOTA_LIMITS) {
	const active = record.multipartUploads.filter((entry) => entry.state === 'ACTIVE');
	if (record.files.length + active.length + extra.files > limits.maxFiles)
		throw new SessionError('QUOTA_FILES', 'Too many files in this upload session');
	if (
		record.files.reduce((sum, file) => sum + file.size, 0) + active.reduce((sum, entry) => sum + entry.size, 0) + extra.bytes >
		limits.maxBytes
	)
		throw new SessionError('QUOTA_BYTES', 'This upload session has reached its size limit');
}
export function registerFiles(
	bucket: R2Bucket,
	id: string,
	files: ChestFile[],
	closed?: { fileId: string; state: Exclude<MultipartState, 'ACTIVE'> },
) {
	return updateSession(bucket, id, (current) => {
		requireOpen(current);
		if (closed) {
			const entry = current.multipartUploads.find((item) => item.fileId === closed.fileId);
			if (!entry || entry.state !== 'ACTIVE') throw new SessionError('INVALID_TRANSITION', 'Multipart upload already closed');
		}
		const known = new Set(current.files.map((file) => file.fileId));
		const next = {
			...current,
			files: [...current.files, ...files.filter((file) => !known.has(file.fileId))],
			multipartUploads: closed
				? current.multipartUploads.map((entry) => (entry.fileId === closed.fileId ? { ...entry, state: closed.state } : entry))
				: current.multipartUploads,
		};
		checkQuota(next);
		return next;
	});
}
export function registerMultipartUpload(bucket: R2Bucket, id: string, entry: MultipartUploadEntry, now?: number, limits = QUOTA_LIMITS) {
	return updateSession(
		bucket,
		id,
		(current) => {
			requireOpen(current);
			const next = { ...current, multipartUploads: [...current.multipartUploads, entry] };
			checkQuota(next, undefined, limits);
			return next;
		},
		now,
	);
}
export function abandonSession(bucket: R2Bucket, id: string, now?: number) {
	return updateSession(
		bucket,
		id,
		(current) => {
			if (current.status === 'ABANDONED') return current;
			if (current.status !== 'OPEN') throw new SessionError('INVALID_TRANSITION', 'Session is already closed');
			return {
				...current,
				status: 'ABANDONED',
				multipartUploads: current.multipartUploads.map((entry) => (entry.state === 'ACTIVE' ? { ...entry, state: 'ABORTED' } : entry)),
			};
		},
		now,
	);
}
