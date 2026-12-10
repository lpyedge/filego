export interface CreateChestResponse {
	sessionId: string;
	uploadToken: string;
	expiresIn: number;
}

export interface UploadedFile {
	fileId: string;
	filename: string;
	isText: boolean;
}

export interface UploadResponse {
	uploadedFiles: UploadedFile[];
}

export interface CompleteUploadResponse {
	retrievalCode: string;
	// null for a permanent chest
	expiryDate: string | null;
}

export interface ReferenceLocation {
	rootId: string;
	path: string;
}

export interface FileInfo {
	kind?: 'file' | 'directory';
	reference?: ReferenceLocation;
	fileId: string;
	filename: string;
	size: number;
	modifiedAt?: string | null;
	mimeType: string;
	isText: boolean;
	fileExtension: string | null;
	// Only present (as false) on a dead reference of a mixed chest: the original managed
	// file was changed or deleted. Absent means the file downloads.
	alive?: boolean;
	// True marks a typed note, previewed in the text section. A text file from disk is a
	// file, not a note — it renders in the file tree with no preview.
	note?: boolean;
}

export interface RetrieveResponse {
	cursor?: string | null;
	files: FileInfo[];
	chestToken: string;
	// null for a permanent chest
	expiryDate: string | null;
	// Owner-given share label; null when the share has none
	title?: string | null;
}

export interface TextItem {
	content: string;
	filename?: string;
}

export type ValidityDays = 1 | 3 | 7 | 14 | 30 | 90 | -1;

// Multipart upload types
export interface CreateMultipartUploadResponse {
	fileId: string;
	uploadId: string;
}

export interface UploadPartResponse {
	etag: string;
	partNumber: number;
}

export interface UploadPart {
	partNumber: number;
	etag: string;
}

export interface MultipartUploadProgress {
	fileId: string;
	filename: string;
	uploadedParts: number;
	totalParts: number;
	uploadedBytes: number;
	totalBytes: number;
	percentage: number;
}

export interface FileUploadProgress {
	// Stable per input item: 'file-{index}' or 'text-{index}'. Never derived from the filename
	localId: string;
	fileId: string;
	filename: string;
	uploadedBytes: number;
	totalBytes: number;
	percentage: number;
	isText: boolean;
	status: 'waiting' | 'starting' | 'uploading' | 'finalizing' | 'completed' | 'error';
}
