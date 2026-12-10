import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Dialog } from '@/components/Dialog';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { CodeEditor, type CodeEditorHandle } from '@/components/CodeEditor';
import { HexViewer } from '@/components/HexViewer';
import { ImageViewer } from '@/components/ImageViewer';
import { MediaPlayer } from '@/components/MediaPlayer';
import { Button } from '@/components/ui';
import { Toast } from '@/components/Toast';
import { filesApi, FilesRequestError, type FileEntry } from '@/lib/files-api';
import { isAudio, languageFor, type PreviewKind } from '@/lib/file-kind';
import {
	applyEol,
	CODEC_IDS,
	CODEC_LABELS,
	decodeBytes,
	detectEncoding,
	detectEol,
	detectIndent,
	encodeText,
	EOL_TEXT,
	looksBinary,
	readingLanguage,
	normalizeEol,
	UnmappableCharacterError,
	type CodecId,
	type Eol,
} from '@/lib/text-codec';
import { copyText } from '@/lib/clipboard';
import { codeKeyFor } from '@/lib/errors';
import { AuthRequestError } from '@/lib/auth-api';
import { formatBytes } from '@/lib/format';
import { useI18n } from '@/i18n/I18nProvider';

interface FilePreviewModalProps {
	csrfToken: string;
	storageId: string;
	entry: FileEntry;
	kind: PreviewKind;
	/** place among the folder's images or media, with steppers; absent when there is nothing to step to */
	gallery?: { index: number; total: number; onPrevious?: () => void; onNext?: () => void };
	onClose: () => void;
	onSaved: (version: string, size: number) => void;
	onSignedOut: () => void;
}

// First paint reads a small prefix so even sizable files open instantly; "Load more"
// pages the rest in with ranged reads. Text files over TEXT_VIEW_LIMIT_BYTES never
// reach the web editor at all: they are download-only, up front, with no partial
// editing state and no special-cased save path. Keep this number in step with the
// worker's LIMITS.maxTextBytes.
const PREVIEW_FIRST_BYTES = 256 * 1024;
const PREVIEW_MORE_BYTES = 1024 * 1024;
const TEXT_VIEW_LIMIT_BYTES = 5 * 1024 * 1024;

const selectClass = 'rounded-md border border-gray-300 bg-white px-1.5 py-1 text-xs disabled:bg-gray-50 disabled:text-gray-500';

// The editor works on "\n" text; the file's own line ending is restored when saving
function openText(raw: Uint8Array, codec: CodecId, truncated: boolean): { doc: string; eol: Eol } {
	const decoded = decodeBytes(raw, codec, { partial: truncated });
	return { doc: normalizeEol(decoded), eol: detectEol(decoded) };
}

interface LoadedFile {
	raw: Uint8Array;
	/** more bytes exist than were read */
	truncated: boolean;
	total: number | null;
}

// Version-guarded file viewer: images zoom and rotate, binary data opens as hex, and text opens in a code editor that
// reads the file in the encoding it was written in and saves it back in that encoding. A changed file refuses with
// FILE_VERSION_CHANGED and keeps the draft, so nothing is silently overwritten.
export function FilePreviewModal({ csrfToken, storageId, entry, kind, gallery, onClose, onSaved, onSignedOut }: FilePreviewModalProps) {
	const { t, locale } = useI18n();
	const editor = useRef<CodeEditorHandle>(null);
	const [file, setFile] = useState<LoadedFile | null>(null);
	const [mode, setMode] = useState<'text' | 'hex'>('text');
	const [codec, setCodec] = useState<CodecId>('utf-8');
	const [detected, setDetected] = useState<CodecId>('utf-8');
	const [eol, setEol] = useState<Eol>('lf');
	// the line ending the file had when it was read or last saved
	const [baseEol, setBaseEol] = useState<Eol>('lf');
	// the encoding the text on screen was read with; the editor saves in `codec`, which the user may change while editing
	const [baseCodec, setBaseCodec] = useState<CodecId>('utf-8');
	const [doc, setDoc] = useState('');
	const [editing, setEditing] = useState(false);
	const [dirty, setDirty] = useState(false);
	// Whether the fully decoded bytes contain characters the current encoding cannot
	// represent: saving would write U+FFFD over the originals, so editing stays off.
	// The editor's own text is the source of truth after appends; this only gates editing.
	const [lossy, setLossy] = useState(false);
	const [wrap, setWrap] = useState(false);
	const [cursor, setCursor] = useState({ line: 1, column: 1 });
	const [saving, setSaving] = useState(false);
	const [loadingMore, setLoadingMore] = useState(false);
	const [copied, setCopied] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [confirmDiscard, setConfirmDiscard] = useState(false);
	// A new document (first load, another encoding, cancelled edits) remounts the editor with its own undo history
	const [docKey, setDocKey] = useState(0);

	const failureText = useCallback(
		(err: unknown): string => {
			if (err instanceof FilesRequestError || err instanceof AuthRequestError) {
				if (err.status === 401) {
					onSignedOut();
					return t('error.signInRequired');
				}
				return t(codeKeyFor(err.code) ?? 'myfiles.actionFailed');
			}
			return t('myfiles.actionFailed');
		},
		[onSignedOut, t],
	);
	const onFailure = useCallback((err: unknown) => setError(failureText(err)), [failureText]);

	// Text and unnamed files page in here; the bytes accumulate so another encoding
	// can reread them without a request, and "Load more" appends the next chunk.
	// Files already known to be over the viewer limit open straight into the
	// download-only view without fetching their bodies first.
	useEffect(() => {
		if (kind !== 'text' && kind !== 'sniff') return;
		if ((entry.size ?? 0) > TEXT_VIEW_LIMIT_BYTES) {
			setFile({ raw: new Uint8Array(0), truncated: true, total: entry.size ?? null });
			setDetected('utf-8');
			setCodec('utf-8');
			setBaseCodec('utf-8');
			return;
		}
		const controller = new AbortController();
		filesApi
			.readBytes(storageId, entry.path, 0, PREVIEW_FIRST_BYTES, controller.signal)
			.then(({ bytes, size }) => {
				const total = size ?? entry.size ?? null;
				const truncated = total !== null ? total > bytes.length : bytes.length >= PREVIEW_FIRST_BYTES;
				const guess = detectEncoding(bytes, {
					lang: readingLanguage(navigator.languages ?? [navigator.language]),
					partial: truncated,
				}).codec;
				setFile({ raw: bytes, truncated, total });
				setDetected(guess);
				setCodec(guess);
				setBaseCodec(guess);
				const opened = openText(bytes, guess, truncated);
				setDoc(opened.doc);
				setLossy(opened.doc.includes('\ufffd'));
				setEol(opened.eol);
				setBaseEol(opened.eol);
				setMode(looksBinary(bytes) ? 'hex' : 'text');
				setDocKey((key) => key + 1);
			})
			.catch((err) => {
				if (!controller.signal.aborted) onFailure(err);
			});
		return () => controller.abort();
		// the file is read once per opened entry
	}, [storageId, entry.path, kind]);

	const indent = useMemo(() => detectIndent(doc), [doc]);
	const language = useMemo(() => languageFor(entry.name), [entry.name]);
	const readOnly = !editing || (file?.truncated ?? true);
	const canEdit = !!entry.version && !!file && !file.truncated && !lossy;
	const changed = dirty || codec !== baseCodec || eol !== baseEol;
	// A file known to be over the viewer ceiling never reaches the editor: the blocked
	// view below offers the download instead. Unknown totals are judged by what has
	// been read so far, so an endless stream cannot fill memory unchecked either.
	const knownTotal = file?.total ?? entry.size ?? null;
	const tooLarge = knownTotal !== null ? knownTotal > TEXT_VIEW_LIMIT_BYTES : (file?.raw.length ?? 0) > TEXT_VIEW_LIMIT_BYTES;

	const requestClose = () => {
		if (dirty) setConfirmDiscard(true);
		else onClose();
	};

	const changeCodec = (next: CodecId) => {
		setCodec(next);
		// Viewing: the file is reread in the new encoding. Editing: the characters stay and are converted when saved
		if (!editing && file) {
			const opened = openText(file.raw, next, file.truncated);
			setDoc(opened.doc);
			setLossy(opened.doc.includes('\ufffd'));
			setEol(opened.eol);
			setBaseCodec(next);
			setBaseEol(opened.eol);
			setDocKey((key) => key + 1);
		}
	};

	const save = async () => {
		if (saving || !entry.version || !file || readOnly) return;
		setError(null);
		let bytes: Uint8Array;
		const text = editor.current?.getText() ?? '';
		try {
			bytes = encodeText(applyEol(text, eol), codec);
		} catch (err) {
			if (err instanceof UnmappableCharacterError) {
				setError(
					t('myfiles.unmappable', {
						encoding: CODEC_LABELS[codec],
						char: `${err.char} (U+${(err.char.codePointAt(0) ?? 0).toString(16).toUpperCase()})`,
					}),
				);
				return;
			}
			throw err;
		}
		if (bytes.length > TEXT_VIEW_LIMIT_BYTES) {
			setError(
				t('myfiles.previewTooLarge', {
					limit: formatBytes(TEXT_VIEW_LIMIT_BYTES, locale, { zero: t('size.zero'), bytes: t('size.bytes') }),
				}),
			);
			return;
		}
		setSaving(true);
		try {
			const result = await filesApi.saveBytes(csrfToken, storageId, entry.path, entry.version, bytes);
			// The saved bytes are the new baseline: rereading in another encoding now means these bytes.
			// They just encoded cleanly, so nothing is unrepresentable anymore.
			setFile({ raw: bytes, truncated: false, total: bytes.length });
			setLossy(false);
			setBaseCodec(codec);
			setBaseEol(eol);
			setDirty(false);
			onSaved(result.version, result.size);
		} catch (err) {
			setError(failureText(err));
		} finally {
			setSaving(false);
		}
	};

	const cancelEditing = () => {
		setError(null);
		setEditing(false);
		setDirty(false);
		setCodec(baseCodec);
		setEol(baseEol);
		if (file) {
			const reopened = openText(file.raw, baseCodec, file.truncated);
			setDoc(reopened.doc);
			setLossy(reopened.doc.includes('\ufffd'));
		}
		setDocKey((key) => key + 1);
	};

	// Appends the next chunk to the bytes on screen and swaps the editor content in
	// place (no remount, no scroll jump, no undo pollution). Editing stays locked
	// until nothing remains: saving a partial document would silently drop the tail.
	const loadMore = async () => {
		if (loadingMore || saving || editing || !file || !file.truncated || tooLarge) return;
		setLoadingMore(true);
		setError(null);
		try {
			const start = file.raw.length;
			const { bytes, size } = await filesApi.readBytes(storageId, entry.path, start, PREVIEW_MORE_BYTES);
			const raw = new Uint8Array(file.raw.length + bytes.length);
			raw.set(file.raw, 0);
			raw.set(bytes, file.raw.length);
			const total = size ?? file.total;
			const truncated = total !== null ? total > raw.length : bytes.length >= PREVIEW_MORE_BYTES;
			setFile({ raw, truncated, total });
			const opened = openText(raw, codec, truncated);
			setLossy(opened.doc.includes('\ufffd'));
			editor.current?.replaceText(opened.doc);
		} catch (err) {
			onFailure(err);
		} finally {
			setLoadingMore(false);
		}
	};

	const copy = () => {
		void copyText(editor.current?.getText() ?? doc).then((ok) => {
			setCopied(ok);
			if (!ok) setError(t('share.copyFailed'));
		});
	};

	const downloadWhole = () => {
		const anchor = document.createElement('a');
		anchor.href = filesApi.contentUrl(storageId, entry.path);
		anchor.download = entry.name;
		document.body.appendChild(anchor);
		anchor.click();
		anchor.remove();
	};

	const src = filesApi.contentUrl(storageId, entry.path, true);
	const loading = (kind === 'text' || kind === 'sniff') && !file && !error;

	return (
		<>
			<Dialog title={entry.name} onClose={requestClose}>
				{error && <Toast kind="error" text={error} onClose={() => setError(null)} position="top" />}
				{gallery && gallery.total > 1 && (
					<div className="mb-2 flex items-center gap-2 text-xs text-gray-500">
						<Button size="sm" onClick={gallery.onPrevious} disabled={!gallery.onPrevious} title={`${t('myfiles.previous')} (←)`}>
							{t('myfiles.previous')}
						</Button>
						<Button size="sm" onClick={gallery.onNext} disabled={!gallery.onNext} title={`${t('myfiles.next')} (→)`}>
							{t('myfiles.next')}
						</Button>
						<span className="tabular-nums" aria-live="polite">
							{t('myfiles.position', { index: gallery.index + 1, total: gallery.total })}
						</span>
					</div>
				)}
				{kind === 'image' && <ImageViewer src={src} name={entry.name} onPrevious={gallery?.onPrevious} onNext={gallery?.onNext} />}
				{kind === 'media' && <MediaPlayer src={src} name={entry.name} audio={isAudio(entry.name, entry.mimeType)} />}
				{kind === 'pdf' && <iframe title={entry.name} src={src} className="h-[min(70dvh,48rem)] w-full" />}
				{loading && <p className="text-sm text-gray-500">{t('common.loading')}</p>}
				{file && mode === 'hex' && (
					<div>
						<HexViewer storageId={storageId} path={entry.path} size={file.total ?? undefined} onFailure={onFailure} />
						<div className="mt-2">
							<Button onClick={() => setMode('text')}>{t('myfiles.openAsText')}</Button>
						</div>
					</div>
				)}
				{file &&
					mode === 'text' &&
					(tooLarge ? (
						<div>
							<p className="mb-2 text-sm text-gray-700">
								{t('myfiles.previewTooLarge', {
									limit: formatBytes(TEXT_VIEW_LIMIT_BYTES, locale, { zero: t('size.zero'), bytes: t('size.bytes') }),
								})}
							</p>
							<Button onClick={downloadWhole}>
								{t('myfiles.download')}
							</Button>
						</div>
					) : (
						<div>
							<div className="mb-2 flex flex-wrap items-center gap-2">
								{!editing && <Button onClick={copy}>{copied ? t('myfiles.copied') : t('myfiles.copyText')}</Button>}
								{!editing && canEdit && (
									<Button
										onClick={() => {
											setError(null);
											setCopied(false);
											setEditing(true);
										}}
									>
										{t('myfiles.edit')}
									</Button>
								)}
								{editing && (
									<>
										<Button variant="primary" disabled={saving || !changed} onClick={save}>
											{saving ? t('common.loading') : t('myfiles.save')}
										</Button>
										<Button disabled={saving} onClick={cancelEditing}>
											{t('common.cancel')}
										</Button>
									</>
								)}
								{!editing && <Button onClick={() => setMode('hex')}>{t('myfiles.openAsHex')}</Button>}
								<label className="ml-auto flex items-center gap-1.5 text-xs text-gray-700">
									<input type="checkbox" checked={wrap} onChange={(event) => setWrap(event.target.checked)} />
									{t('myfiles.wrap')}
								</label>
							</div>
							{lossy && !file.truncated && (
								<p className="mb-2 text-xs text-amber-700" role="status">
									{t('myfiles.lossy')}
								</p>
							)}
							{file && file.truncated && !editing && (
								<p className="mb-2 flex flex-wrap items-center gap-2 text-xs text-amber-700" role="status">
									<span className="tabular-nums">
										{t('myfiles.loadedOf', {
											loaded: formatBytes(file.raw.length, locale, { zero: t('size.zero'), bytes: t('size.bytes') }),
											total: file.total === null ? '?' : formatBytes(file.total, locale, { zero: t('size.zero'), bytes: t('size.bytes') }),
										})}
									</span>
									<Button size="sm" onClick={() => void loadMore()} disabled={loadingMore || saving}>
										{loadingMore ? t('common.loading') : t('myfiles.loadMore')}
									</Button>
								</p>
							)}
							<CodeEditor
								key={docKey}
								ref={editor}
								text={doc}
								language={language}
								readOnly={readOnly || saving}
								wrap={wrap}
								indent={indent.unit}
								label={entry.name}
								onDirty={setDirty}
								onCursor={(line, column) => setCursor({ line, column })}
								onSave={() => void save()}
							/>
							<div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-gray-600">
								<label className="flex items-center gap-1.5" title={t('myfiles.encodingHint')}>
									{t('myfiles.encoding')}
									<select
										className={selectClass}
										value={codec}
										disabled={saving}
										onChange={(event) => changeCodec(event.target.value as CodecId)}
									>
										{CODEC_IDS.map((id) => (
											<option key={id} value={id}>
												{CODEC_LABELS[id]}
											</option>
										))}
									</select>
								</label>
								<span>{t('myfiles.encodingDetected', { name: CODEC_LABELS[detected] })}</span>
								<label className="flex items-center gap-1.5">
									{t('myfiles.eol')}
									<select
										className={selectClass}
										value={eol}
										disabled={!editing || saving}
										onChange={(event) => setEol(event.target.value as Eol)}
									>
										{(Object.keys(EOL_TEXT) as Eol[]).map((id) => (
											<option key={id} value={id}>
												{id.toUpperCase()}
											</option>
										))}
									</select>
								</label>
								<span>
									{t('myfiles.indentLabel')}: {indent.unit === '\t' ? 'Tab' : t('myfiles.indentSpaces', { n: indent.unit.length })}
								</span>
								<span className="ml-auto tabular-nums" aria-live="off">
									{t('myfiles.cursorPos', { line: cursor.line, col: cursor.column })}
								</span>
							</div>
						</div>
					))}
			</Dialog>
			{confirmDiscard && (
				<ConfirmDialog
					title={t('myfiles.discardTitle')}
					message={t('myfiles.discardMessage')}
					confirmLabel={t('myfiles.discard')}
					cancelLabel={t('common.cancel')}
					danger
					onConfirm={onClose}
					onCancel={() => setConfirmDiscard(false)}
				/>
			)}
		</>
	);
}
