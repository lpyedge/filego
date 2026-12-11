import { useState, useEffect, useRef, type ReactNode } from 'react';
import { useFileGo } from '@/hooks/useFileGo';
import { FileInfo, ReferenceLocation } from '@/lib/types';
import { LiveFolder } from '@/components/LiveFolder';
import { describeExpiry } from '@/lib/expiry';
import { useFormatBytes } from '@/hooks/useFormatBytes';
import { homeUrlFor } from '@/lib/home';
import { copyText } from '@/lib/clipboard';
import { ClientError, messageKeyFor } from '@/lib/errors';
import { AUTO_LOAD_TEXT_ITEMS, loadTexts, type TextState } from '@/lib/text-loader';
import { AppHeader } from '@/components/AppHeader';
import { AppFooter } from '@/components/AppFooter';
import { IconButton } from '@/components/IconButton';
import { AlertIcon, DownloadIcon } from '@/components/Icons';
import { ShareFileTree } from '@/components/ShareFileTree';
import { Toast } from '@/components/Toast';
import { Button } from '@/components/ui';
import { useI18n } from '@/i18n/I18nProvider';

type FileWithContent = FileInfo;

// Text previews are truncated: the full content stays one download away.
const TEXT_PREVIEW_CHARS = 300;

interface RetrieveClientProps {
	code: string;
}

export function RetrieveClient({ code }: RetrieveClientProps) {
	const { t, locale } = useI18n();
	const [files, setFiles] = useState<FileWithContent[]>([]);
	const [revision, setRevision] = useState(0);
	const [expiryDate, setExpiryDate] = useState<string | null>(null);
	const [shareTitle, setShareTitle] = useState<string | null>(null);
	const [chestToken, setChestToken] = useState<string>('');
	// Expanded and copied notes are tracked by file id; everything else stays collapsed.
	const [expandedTexts, setExpandedTexts] = useState<Set<string>>(new Set());
	const [copiedText, setCopiedText] = useState<string | null>(null);
	// A failed single download is reported next to the list, never as a failure of the whole retrieval
	const [downloadError, setDownloadError] = useState<string | null>(null);

	const { retrieve, loadText, downloadSingleFile, isRetrieving, error } = useFileGo();
	const [downloadingAll, setDownloadingAll] = useState(false);
	const [texts, setTexts] = useState<Record<string, TextState>>({});
	// Requests made on demand, so switching to another code can cancel them as well
	const textControllers = useRef(new Set<AbortController>());

	// Each code is its own retrieval: switching codes can abort the previous request and a response
	// that arrives late is dropped, so it can never replace the content of the current code.
	// Text is never rendered inline (no preview): it downloads as a file like everything else.
	useEffect(() => {
		const controller = new AbortController();
		setFiles([]);
		setExpiryDate(null);
		setShareTitle(null);
		setChestToken('');
		setDownloadError(null);
		setTexts({});
		setExpandedTexts(new Set());
		setCopiedText(null);

		retrieve(code, controller.signal)
			.then((result) => {
				if (controller.signal.aborted) return;
				setFiles(result.files);
				setExpiryDate(result.expiryDate);
				setShareTitle(result.title?.trim() ? result.title : null);
				setChestToken(result.chestToken);
				// The first few text items appear by themselves; the others wait to be asked for, so
				// opening a share never spends the whole per-minute authorization budget at once.
				const first = result.files.filter((file) => file.note === true).slice(0, AUTO_LOAD_TEXT_ITEMS);
				void loadTexts(
					first.map((file) => file.fileId),
					(fileId, signal) => loadText(fileId, result.chestToken, signal),
					controller.signal,
					(fileId, next) => {
						if (controller.signal.aborted) return;
						setTexts((current) => ({ ...current, [fileId]: next }));
					},
				);
			})
			.catch((err: unknown) => {
				if (!controller.signal.aborted) {
					console.error('Retrieval failed:', err);
				}
			});

		const onDemand = textControllers.current;
		return () => {
			controller.abort();
			onDemand.forEach((pending) => pending.abort());
			onDemand.clear();
		};
	}, [code, retrieve, revision]);

	// One text item on request, or again after it failed. Never affects the other items or the page.
	const toggleExpanded = (fileId: string) => {
		setExpandedTexts((current) => {
			const next = new Set(current);
			if (next.has(fileId)) next.delete(fileId);
			else next.add(fileId);
			return next;
		});
	};

	const copyNoteText = async (fileId: string, content: string) => {
		if (!(await copyText(content))) {
			setDownloadError(t('share.copyFailed'));
			return;
		}
		setCopiedText(fileId);
		window.setTimeout(() => {
			setCopiedText((current) => (current === fileId ? null : current));
		}, 2000);
	};

	const requestText = (fileId: string) => {
		const controller = new AbortController();
		textControllers.current.add(controller);
		setTexts((current) => ({ ...current, [fileId]: { status: 'loading' } }));
		void loadTexts(
			[fileId],
			(id, signal) => loadText(id, chestToken, signal),
			controller.signal,
			(id, next) => setTexts((current) => ({ ...current, [id]: next })),
		).finally(() => textControllers.current.delete(controller));
	};

	const handleDownload = async (file: FileWithContent) => {
		setDownloadError(null);
		try {
			await downloadSingleFile(file.fileId, chestToken, file.filename, file.reference);
		} catch (error) {
			console.error('Download failed:', error);
			setDownloadError(t(messageKeyFor(error)));
		}
	};

	const downloadBundle = async (dir?: string, folder?: ReferenceLocation, folderName?: string) => {
		if (downloadingAll) return;
		setDownloadingAll(true);
		setDownloadError(null);
		try {
			const response = await fetch('/api/download/bundle/authorize', {
				method: 'POST',
				headers: { Authorization: `Bearer ${chestToken}`, 'Content-Type': 'application/json' },
				body: folder ? JSON.stringify({ folder }) : dir === undefined ? JSON.stringify({}) : JSON.stringify({ dir }),
			});
			if (!response.ok) {
				const body = (await response.json().catch(() => ({}))) as { code?: unknown };
				throw new ClientError('error.generic', typeof body.code === 'string' ? body.code : undefined);
			}
			const { url } = (await response.json()) as { url: string };
			const anchor = document.createElement('a');
			anchor.href = url;
			anchor.download = folderName ? `${folderName}.zip` : dir === undefined ? `filego-${code}.zip` : `${dir.split('/').pop()}.zip`;
			anchor.click();
		} catch (error) {
			console.error('Bundle download failed:', error);
			setDownloadError(t(messageKeyFor(error)));
		} finally {
			setDownloadingAll(false);
		}
	};

	const downloadAll = () => downloadBundle();
	const downloadDir = (dir: string) => downloadBundle(dir);

	const formatFileSize = useFormatBytes();

	const remainingMs = expiryDate === null ? null : Date.parse(expiryDate) - Date.now();
	const headerExpiryClass =
		remainingMs === null || Number.isNaN(remainingMs)
			? remainingMs === null
				? 'text-emerald-700'
				: 'text-gray-500'
			: remainingMs < 24 * 3600 * 1000
				? 'text-red-700'
				: remainingMs < 3 * 24 * 3600 * 1000
					? 'text-amber-700'
					: 'text-gray-500';

	const shell = (body: ReactNode) => (
		<div className="min-h-screen bg-gray-50">
			<AppHeader />
			<main className="mx-auto max-w-6xl px-4 pt-6 pb-24">{body}</main>
			<AppFooter />
		</div>
	);

	if (isRetrieving) {
		return shell(
			<div className="py-16 text-center">
				<div className="mx-auto mb-3 h-8 w-8 animate-spin rounded-full border-4 border-gray-200 border-t-blue-600" />
				<p className="text-sm text-gray-600">{t('retrieve.loading')}</p>
			</div>,
		);
	}

	if (error) {
		return shell(
			<div className="rounded-2xl bg-white p-6 text-center shadow-sm ring-1 ring-gray-200">
				<AlertIcon width={36} height={36} className="mx-auto mb-3 text-red-600" />
				<h1 className="mb-2 text-lg font-semibold text-red-700">{t('retrieve.failedTitle')}</h1>
				<p className="mb-4 text-sm text-gray-600">{error}</p>
				<Button variant="primary" size="lg" onClick={() => (window.location.href = homeUrlFor(locale))}>
					{t('retrieve.goHome')}
				</Button>
			</div>,
		);
	}

	return shell(
		<>
			<div className="mb-5">
				<div className="flex items-center justify-between gap-3">
					<h1 className="text-xl font-semibold text-gray-900">{t('retrieve.pageTitle')}</h1>
					<Button onClick={() => setRevision((value) => value + 1)}>{t('myfiles.refresh')}</Button>
				</div>
				{shareTitle ? <p className="mt-1 truncate text-sm font-medium text-gray-900">{shareTitle}</p> : null}
				<div className="mt-1 flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
					<p className="text-sm text-gray-600">
						{t('retrieve.codeLabel')} <code className="font-mono font-semibold tracking-wider text-blue-700">{code}</code>
					</p>
					{files.length > 0 && (
						<p className={`shrink-0 text-xs font-semibold ${headerExpiryClass}`}>{describeExpiry(expiryDate, locale, t)}</p>
					)}
				</div>
				{files.length > 0 && (
					<Button variant="primary" size="lg" className="mt-3 w-full" disabled={downloadingAll} onClick={() => void downloadAll()}>
						{downloadingAll ? t('common.loading') : t('retrieve.downloadAll')}
					</Button>
				)}
			</div>

			{downloadError && <Toast kind="error" text={downloadError} onClose={() => setDownloadError(null)} position="top" />}

			{files.length > 0 && (
				<div className="space-y-5">
					{/* Files first: they are what most shares are about */}
					{files.some((f) => f.note !== true) && (
						<section className="rounded-2xl bg-white p-5 shadow-sm ring-1 ring-gray-200">
							<h2 className="mb-3 text-base font-semibold text-gray-900">
								{t('retrieve.filesSection', { count: files.filter((f) => f.note !== true).length })}
							</h2>

							<div className="space-y-2">
								{files
									.filter((file) => file.kind === 'directory')
									.map((file) => (
										<LiveFolder
											key={file.fileId}
											code={code}
											root={file}
											onToken={setChestToken}
											onDownload={(child) => void handleDownload(child)}
											onBundle={(folder, name) => void downloadBundle(undefined, folder, name)}
											bundleBusy={downloadingAll}
										/>
									))}
							</div>
							<ShareFileTree
								files={files
									.filter((f) => f.note !== true && f.kind !== 'directory')
									.map((file) =>
										file.alive === false
											? {
													key: file.fileId,
													path: file.filename,
													dead: true as const,
													subtitle: t('retrieve.fileDeleted'),
												}
											: {
													key: file.fileId,
													path: file.filename,
													size: file.size,
													extra: file.mimeType,
												},
									)}
								onDownload={(item) => {
									const file = files.find((candidate) => candidate.fileId === item.key);
									if (file) void handleDownload(file);
								}}
								downloadLabel={() => t('retrieve.download')}
								onDownloadDir={(dir) => void downloadDir(dir)}
								downloadDirLabel={() => t('retrieve.download')}
								onDownloadUnavailable={(item) => {
									const file = files.find((candidate) => candidate.fileId === item.key);
									setDownloadError(file?.alive === false ? t('retrieve.fileDeleted') : t('error.generic'));
								}}
								onDownloadDirUnavailable={() => setDownloadError(t('retrieve.folderEmpty'))}
								downloadDirDisabledLabel={() => t('retrieve.folderEmpty')}
							/>
						</section>
					)}

					{files.some((f) => f.note === true) && (
						<section className="rounded-2xl bg-white p-5 shadow-sm ring-1 ring-gray-200">
							<h2 className="mb-3 text-base font-semibold text-gray-900">{t('retrieve.textSection')}</h2>
							<div className="space-y-2">
								{files
									.filter((f) => f.note === true)
									.map((file) => {
										const displayName = file.filename.endsWith('.txt') ? file.filename.slice(0, -4) : file.filename;
										if (file.alive === false) {
											return (
												<div key={file.fileId} className="rounded-xl border border-gray-200 p-3">
													<div className="flex items-center gap-2">
														<h3 className="min-w-0 shrink truncate text-sm font-medium text-gray-500">{displayName}</h3>
														<span className="flex-1" aria-hidden="true" />
													</div>
													<p className="mt-1 text-xs text-gray-500">{t('retrieve.fileDeleted')}</p>
												</div>
											);
										}
										const text = texts[file.fileId] ?? { status: 'idle' as const };
										return (
											<div key={file.fileId} className="rounded-xl border border-gray-200 p-3">
												<div className="mb-1 flex items-center gap-2">
													<h3 className="min-w-0 shrink truncate text-sm font-medium text-gray-900">{displayName}</h3>
													<span className="shrink-0 text-xs text-gray-500">{formatFileSize(file.size)}</span>
													<span className="flex-1" aria-hidden="true" />
													<IconButton label={t('retrieve.download')} onClick={() => handleDownload(file)}>
														<DownloadIcon />
													</IconButton>
												</div>
												{text.status === 'loaded' ? (
													<>
														<pre
															className={
																expandedTexts.has(file.fileId) || text.content.length <= TEXT_PREVIEW_CHARS
																	? 'whitespace-pre-wrap break-words font-mono text-sm text-gray-900'
																	: 'max-h-24 overflow-hidden whitespace-pre-wrap font-mono text-sm text-gray-900'
															}
														>
															{expandedTexts.has(file.fileId) || text.content.length <= TEXT_PREVIEW_CHARS
																? text.content
																: `${text.content.slice(0, TEXT_PREVIEW_CHARS)}…`}
														</pre>
														<div className="mt-2 flex flex-wrap gap-2">
															{text.content.length > TEXT_PREVIEW_CHARS && (
																<Button size="sm" onClick={() => toggleExpanded(file.fileId)}>
																	{expandedTexts.has(file.fileId) ? t('retrieve.showLess') : t('retrieve.showMore')}
																</Button>
															)}
															<Button size="sm" onClick={() => void copyNoteText(file.fileId, text.content)}>
																{copiedText === file.fileId ? t('myfiles.copied') : t('myfiles.copyText')}
															</Button>
														</div>
													</>
												) : text.status === 'loading' ? (
													<p className="text-sm text-gray-500">{t('retrieve.loadingText')}</p>
												) : (
													<div className="space-y-2">
														{text.status === 'error' && (
															<p role="alert" className="text-sm text-red-700">
																{t(text.messageKey)}
															</p>
														)}
														<Button variant="primary" className="w-full rounded-lg" onClick={() => requestText(file.fileId)}>
															{text.status === 'error' ? t('retrieve.retryText') : t('retrieve.showText')}
														</Button>
													</div>
												)}
											</div>
										);
									})}
							</div>
						</section>
					)}
				</div>
			)}
		</>,
	);
}
