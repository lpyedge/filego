import { isDrivingTransfer } from '@/lib/operation-records';
import { PageCard } from '@/components/PageCard';
import { useState, useEffect, useCallback, useRef, type ReactNode } from 'react';
import { ShareDropZone } from '@/components/ShareDropZone';
import { FloatingShare } from '@/components/FloatingShare';
import { useCompact } from '@/hooks/useCompact';
import { TextInput } from '@/components/TextInput';
import { ExpirySelector } from '@/components/ExpirySelector';
import { UploadProgress } from '@/components/UploadProgress';
import { ShareResult } from '@/components/ShareResult';
import { useFileGo } from '@/hooks/useFileGo';
import { FileGoAPI } from '@/lib/api';
import { fieldInputRelaxedClass } from '@/components/ui';
import { authApi, AuthMethodsStatus } from '@/lib/auth-api';
import { AuthMethodPicker } from '@/components/AuthMethodPicker';
import { SecurityPage } from '@/components/SecurityPage';
import { AppHeader } from '@/components/AppHeader';
import { IconButton } from '@/components/IconButton';
import { OperationHistoryButton } from '@/components/HistoryPage';
import { CheckCircleIcon, CloseIcon, FolderIcon, ListIcon, StorageIcon, UserIcon } from '@/components/Icons';
import { SharesPage } from '@/components/SharesPage';
import { ProvidersPage } from '@/components/ProvidersPage';
import { HistoryPage } from '@/components/HistoryPage';
import { FileManager } from '@/components/FileManagerModal';
import { ReferencePreviewList } from '@/components/ReferencePreview';
import { Toast } from '@/components/Toast';
import { useI18n } from '@/i18n/I18nProvider';
import { ClientError, messageKeyFor } from '@/lib/errors';
import { TextItem, ValidityDays } from '@/lib/types';

type PortalView = 'files' | 'providers' | 'shares' | 'history' | 'security';

interface FilesDeepLink {
	view: PortalView;
	storageId?: string;
	path?: string;
}

const PORTAL_VIEWS: readonly string[] = ['files', 'providers', 'shares', 'history', 'security'];
const STORAGE_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

/**
 * Portal address bar contract (plain paths under /portal/, no page reloads):
 * - `/portal`, `/portal/files` — files root (locations view);
 * - `/portal/providers`, `/portal/shares`, `/portal/history`, `/portal/security` — that page;
 * - `/portal/files/<storageId>[/<seg...>]` — opens a provider folder directly for
 *   management (handy for bookmarks and links into a folder; each segment is
 *   individually URI-encoded).
 * Unknown or unsafe targets fall back to the plain files view.
 */
function parsePortalPath(pathname: string): FilesDeepLink {
	const parts = pathname
		.replace(/\/+$/, '')
		.split('/')
		.filter((part, index) => part !== '' || index === 0);
	// ['', 'portal', ...rest]
	if (parts.length < 2 || parts[0] !== '' || parts[1] !== 'portal') return { view: 'files' };
	const rest = parts.slice(2);
	if (rest.length === 0 || (rest.length === 1 && rest[0] === 'files')) return { view: 'files' };
	if (rest.length === 1 && (PORTAL_VIEWS as readonly string[]).includes(rest[0])) {
		return { view: rest[0] as PortalView };
	}
	if (rest[0] !== 'files') return { view: 'files' };
	const [storage, ...segments] = rest.slice(1);
	if (storage === undefined || !STORAGE_ID.test(storage)) return { view: 'files' };
	const decoded: string[] = [];
	try {
		for (const segment of segments) {
			if (segment === '') continue;
			const part = decodeURIComponent(segment);
			// Reject escapes instead of silently rewriting them: fall back to the plain files view.
			if (!part || part === '.' || part === '..' || part.includes('/') || part.includes('\\')) return { view: 'files' };
			decoded.push(part);
		}
	} catch {
		return { view: 'files' };
	}
	return { view: 'files', storageId: storage, path: decoded.join('/') };
}

function portalPath(view: Exclude<PortalView, 'files'> | 'files', storageId?: string | null, path?: string): string {
	if (view !== 'files') return `/portal/${view}`;
	if (!storageId) return '/portal/files';
	const suffix = path ? `/${path.split('/').map(encodeURIComponent).join('/')}` : '';
	return `/portal/files/${storageId}${suffix}`;
}

function writePortalPath(path: string): void {
	if (typeof window === 'undefined') return;
	const url = path + window.location.search;
	if (window.location.pathname + window.location.search !== url) window.history.pushState(null, '', url);
}

export default function PortalApp() {
	const { t } = useI18n();
	const [texts, setTexts] = useState<string[]>([]);
	const [validityDays, setValidityDays] = useState<ValidityDays>(7);
	const [shareTitle, setShareTitle] = useState('');
	const [uploadResult, setUploadResult] = useState<string | null>(null);
	const [sessionData, setSessionData] = useState<{ sessionId: string; uploadToken: string } | null>(null);

	// Owner sign-in: the CSRF token of the signed-in session, or null when nobody is signed in
	const [csrfToken, setCsrfToken] = useState<string | null>(null);
	const [authChecked, setAuthChecked] = useState(false);
	const [methods, setMethods] = useState<AuthMethodsStatus | null>(null);
	// File management is the main view; the share composer floats beside it.
	// Dropped manager paths are references, not copies: completing the share binds the
	// live paths, including future directory children.
	const [view, setView] = useState<PortalView>(() => parsePortalPath(window.location.pathname).view);
	// Deep-link target for the files view: applied as the FileManager's initial
	// location (a remount), then the manager owns navigation and only reports back.
	const [filesEntry, setFilesEntry] = useState<{ storageId?: string; path: string; key: number }>(() => {
		const parsed = parsePortalPath(window.location.pathname);
		return parsed.view === 'files' ? { storageId: parsed.storageId, path: parsed.path ?? '', key: 0 } : { path: '', key: 0 };
	});
	// Manual URLs, bookmarks and browser back/forward land here; in-app browsing
	// uses pushState, which fires no event, so there is no loop.
	useEffect(() => {
		const onPopState = (): void => {
			const parsed = parsePortalPath(window.location.pathname);
			setView(parsed.view);
			if (parsed.view === 'files') {
				setFilesEntry((current) => ({ storageId: parsed.storageId, path: parsed.path ?? '', key: current.key + 1 }));
			}
		};
		window.addEventListener('popstate', onPopState);
		return () => window.removeEventListener('popstate', onPopState);
	}, []);
	const navigateView = useCallback((next: PortalView) => {
		setView(next);
		if (next !== 'files') writePortalPath(portalPath(next));
		else writePortalPath('/portal/files');
	}, []);
	// The header My Files button is a home button: it drops any deep link and
	// shows the locations root (a remount), instead of staying in the open folder
	// while the address bar already claims /portal/files.
	const navigateHome = useCallback(() => {
		setView('files');
		setFilesEntry((current) => ({ path: '', key: current.key + 1 }));
		writePortalPath('/portal/files');
	}, []);
	const handleFilesNavigate = useCallback((storageId: string | null, path: string) => {
		if (storageId === null) {
			writePortalPath('/portal/files');
			return;
		}
		writePortalPath(portalPath('files', storageId, path));
	}, []);
	const [providersVersion, setProvidersVersion] = useState(0);
	const [startError, setStartError] = useState<string | null>(null);
	const compact = useCompact();
	const [shareOpen, setShareOpen] = useState(false);
	const [shareNotice, setShareNotice] = useState<string | null>(null);
	// Without a server runner this tab is the one copying/moving: closing it would interrupt the batch, so the browser asks first
	useEffect(() => {
		const warn = (event: BeforeUnloadEvent) => {
			if (!isDrivingTransfer()) return;
			event.preventDefault();
			event.returnValue = '';
		};
		window.addEventListener('beforeunload', warn);
		return () => window.removeEventListener('beforeunload', warn);
	}, []);

	useEffect(() => {
		document.title = t('upload.docTitle');
	}, [t]);

	const {
		uploadWithSession,
		retryUpload,
		cancelUpload,
		isUploading,
		isFinalizing,
		hasPendingCompletion,
		resetUpload,
		uploadProgress,
		uploadStatus,
		fileProgress,
		error,
		clearError,
	} = useFileGo();
	// Progress and the finished code are shown, not hidden behind the collapsed bubble
	useEffect(() => {
		if (uploadResult || isUploading) setShareOpen(true);
	}, [uploadResult, isUploading]);
	const api = new FileGoAPI();

	// Check the owner session and which sign-in methods are on, once on load
	// A failed check is not the same as "signed out": the page says it could not check, and offers one retry
	const loadAuth = useCallback(() => {
		return Promise.all([authApi.session(), authApi.methods()])
			.then(([session, status]) => {
				setCsrfToken(session.authenticated ? (session.csrfToken ?? null) : null);
				setMethods(status);
			})
			.catch(() => {
				setCsrfToken(null);
				setMethods(null);
			})
			.finally(() => setAuthChecked(true));
	}, []);

	useEffect(() => {
		loadAuth();
	}, [loadAuth]);

	// One stable callback for every page: an inline function changed on each render (including every
	// upload-progress tick) and made the pages reload and reset their state.
	const handleSignedOut = useCallback(() => {
		setView('files');
		writePortalPath('/portal/');
		setCsrfToken(null);
		setSessionData(null);
		setUploadResult(null);
		loadAuth();
	}, [loadAuth]);

	// Every upload runs in its own session: a session is closed by completing it, cancelling it or a failed attempt
	const startSession = async (): Promise<{ sessionId: string; uploadToken: string }> => {
		if (!csrfToken) {
			throw new ClientError('error.signInRequired');
		}
		const session = await api.createUploadSession(csrfToken);
		const started = { sessionId: session.sessionId, uploadToken: session.uploadToken };
		setSessionData(started);
		return started;
	};

	// Text is any number of notes: each non-empty box becomes one .txt file in the share
	const buildTextItems = (): TextItem[] => {
		const filled = texts.filter((content) => content.trim());
		return filled.map((content, position) => ({
			content,
			filename: `${t('text.defaultName')}${filled.length > 1 ? ` ${position + 1}` : ''}.txt`,
		}));
	};

	const finishShare = (code: string) => {
		setUploadResult(code);
		setTexts([]);
		setRefFiles([]);
		setShareTitle('');
		setSessionData(null);
	};

	// Guards against a double click creating two sessions before `isUploading` has rendered
	const uploadInFlight = useRef(false);

	const runUpload = async (retry: boolean) => {
		if (uploadInFlight.current) return;
		const textItems = buildTextItems();
		const title = shareTitle.trim() === '' ? undefined : shareTitle.trim().slice(0, 120);

		// Everything was uploaded and only the answer to Complete is missing: ask again in the same
		// session (it gives the same share). This holds for the normal Upload button too, because
		// starting a new session after a lost Complete answer could create a second, unwanted share.
		if (sessionData && hasPendingCompletion(sessionData.sessionId)) {
			uploadInFlight.current = true;
			try {
				const result = await retryUpload(sessionData.sessionId, sessionData.uploadToken, [], textItems, validityDays, title);
				finishShare(result.retrievalCode);
			} catch (error) {
				console.error('Completing again failed:', error);
			} finally {
				uploadInFlight.current = false;
			}
			return;
		}

		if (textItems.length === 0 && refFiles.length === 0) {
			alert(t('error.noItems'));
			return;
		}

		uploadInFlight.current = true;
		try {
			// Scroll to top to show upload progress
			setTimeout(() => {
				window.scrollTo({ top: 0, behavior: 'smooth' });
				// Fallback for older browsers
				document.body.scrollTop = 0;
				document.documentElement.scrollTop = 0;
			}, 100);

			// A previous attempt's session is always abandoned on the server before a new one starts
			if (sessionData) {
				await api.cancelSession(sessionData.sessionId, sessionData.uploadToken).catch(() => undefined);
				setSessionData(null);
			}

			setStartError(null);
			let session: { sessionId: string; uploadToken: string };
			try {
				session = await startSession();
			} catch (error) {
				setStartError(t(messageKeyFor(error)));
				return;
			}

			try {
				const references = refFiles.map((ref) => ({ storageId: ref.storageId, path: ref.path, name: ref.display }));
				const result = retry
					? await retryUpload(session.sessionId, session.uploadToken, [], textItems, validityDays, title)
					: await uploadWithSession(session.sessionId, session.uploadToken, [], textItems, validityDays, references, title);
				finishShare(result.retrievalCode);
			} catch (error) {
				console.error('Upload failed:', error);
				// Errors are shown by the progress component; a cancelled upload is not an error
			}
		} finally {
			uploadInFlight.current = false;
		}
	};

	const handleUpload = () => runUpload(false);

	const handleRetry = () => runUpload(true);

	const handleCancel = async () => {
		const cancelled = await cancelUpload(sessionData?.sessionId, sessionData?.uploadToken);
		if (cancelled) {
			setSessionData(null);
			setUploadResult(null);
		}
	};

	// A dropped directory is a live root, not a snapshot of its current children.
	const [refFiles, setRefFiles] = useState<Array<{ storageId: string; path: string; display: string; kind: 'file' | 'directory' }>>([]);
	const onManagerDrop = (storageId: string, items: Array<{ path: string; name: string; kind: 'file' | 'directory' }>): void => {
		if (isUploading) return;
		// Already in the share, directly or through a directory that is already a live root, is not added again
		const covered = (path: string) =>
			refFiles.some(
				(ref) => ref.storageId === storageId && (ref.path === path || (ref.kind === 'directory' && path.startsWith(`${ref.path}/`))),
			);
		const added: typeof items = [];
		for (const item of items) {
			if (!covered(item.path) && !added.some((other) => other.path === item.path)) added.push(item);
		}
		if (added.length === 0) {
			if (compact && !shareOpen) setShareNotice(t('upload.alreadyInShare'));
			return;
		}
		if (refFiles.length + added.length > 100) {
			setStartError(t('upload.tooManyDropped'));
			return;
		}
		setStartError(null);
		setRefFiles([...refFiles, ...added.map((item) => ({ storageId, path: item.path, display: item.name, kind: item.kind }))]);
		if (compact && !shareOpen) setShareNotice(t('upload.addedToShare', { count: added.length }));
	};
	const removeRefFile = (storageId: string, path: string): void => {
		setRefFiles((current) => current.filter((ref) => ref.storageId !== storageId || ref.path !== path));
	};

	const shell = (icons: ReactNode, body: ReactNode) => (
		<div className="min-h-screen bg-gray-50">
			<AppHeader>{icons}</AppHeader>
			<main className="mx-auto max-w-6xl px-4 py-6">{body}</main>
		</div>
	);

	// Until the sign-in check finishes, the page shows nothing to upload with
	if (!authChecked) {
		return shell(null, <p className="py-12 text-center text-sm text-gray-600">{t('upload.checking')}</p>);
	}

	// Signed out: only the sign-in methods that are switched on are offered; with none, nothing is uploadable
	if (!csrfToken) {
		return shell(
			null,
			<div className="mx-auto max-w-6xl">
				<div className="mb-5 text-center">
					<h1 className="text-xl font-semibold text-gray-900">{t('upload.pageTitle')}</h1>
					<p className="mt-1 text-sm text-gray-600">{t('upload.signInSubtitle')}</p>
				</div>
				<div className="rounded-2xl bg-white p-6 shadow-sm ring-1 ring-gray-200">
					{methods ? (
						<AuthMethodPicker
							status={methods}
							onSignedIn={(token) => {
								setCsrfToken(token);
								loadAuth();
							}}
						/>
					) : (
						<div className="space-y-3">
							<p role="alert" className="text-sm text-gray-700">
								{t('upload.reachFailed')}
							</p>
							<button
								type="button"
								onClick={() => {
									setAuthChecked(false);
									loadAuth();
								}}
								className="w-full rounded-lg border border-gray-300 py-2 text-sm text-gray-800 hover:bg-gray-50"
							>
								{t('upload.retry')}
							</button>
						</div>
					)}
				</div>
			</div>,
		);
	}

	const icons = (
		<>
			<IconButton label={t('myfiles.title')} onClick={() => navigateHome()} current={view === 'files'}>
				<FolderIcon />
			</IconButton>
			<IconButton label={t('nav.providers')} onClick={() => navigateView('providers')} current={view === 'providers'}>
				<StorageIcon />
			</IconButton>
			<IconButton label={t('shares.open')} onClick={() => navigateView('shares')} current={view === 'shares'}>
				<ListIcon />
			</IconButton>
			<OperationHistoryButton onOpen={() => navigateView('history')} current={view === 'history'} />
			<IconButton label={t('upload.security')} onClick={() => navigateView('security')} current={view === 'security'} align="right">
				<UserIcon />
			</IconButton>
		</>
	);

	const textItems = buildTextItems();
	const shareCount = refFiles.length + textItems.length;
	const nothingToShare = textItems.length === 0 && refFiles.length === 0;

	const filesSection = (
		<PageCard title={t('myfiles.title')} icon={<FolderIcon width={20} height={20} />}>
			<FileManager
				key={`files-${filesEntry.key}`}
				csrfToken={csrfToken}
				onSignedOut={handleSignedOut}
				shareDrag
				providersVersion={providersVersion}
				onShareTargets={onManagerDrop}
				initialStorageId={filesEntry.storageId}
				initialPath={filesEntry.path || undefined}
				onNavigate={handleFilesNavigate}
			/>
		</PageCard>
	);

	const shareForm = (
		<>
			{startError && <Toast kind="error" text={startError} onClose={() => setStartError(null)} position="top" />}

			{error && (
				<div className="mb-4 flex items-center justify-between rounded-lg border border-red-200 bg-red-50 p-3">
					<p className="text-sm text-red-700">{error}</p>
					<button onClick={clearError} aria-label={t('common.close')} className="text-red-500 hover:text-red-700">
						<CloseIcon width={16} height={16} />
					</button>
				</div>
			)}

			<UploadProgress
				files={[]}
				textItems={textItems}
				isFinalizing={isFinalizing}
				progress={uploadProgress}
				fileProgress={fileProgress}
				uploadStatus={uploadStatus}
				error={error || undefined}
				onRetry={handleRetry}
				onCancel={handleCancel}
			/>

			<section className="space-y-6">
				{/* On a small screen entries are dragged onto the bubble itself, so no drop box here */}
				{!compact && <ShareDropZone onEntries={onManagerDrop} />}
				{refFiles.length > 0 && (
					<div>
						<h3 className="mb-2 text-sm font-medium text-gray-700">{t('upload.referencedFiles', { count: refFiles.length })}</h3>
						<ReferencePreviewList items={refFiles} onRemove={removeRefFile} />
						<p className="mt-1.5 text-xs text-gray-500">{t('upload.referencedNote')}</p>
					</div>
				)}
				<TextInput values={texts} onChange={setTexts} />
				<label className="block">
					<span className="mb-1 block text-sm font-medium text-gray-700">{t('share.titleLabel')}</span>
					<input
						value={shareTitle}
						maxLength={120}
						onChange={(event) => setShareTitle(event.target.value)}
						placeholder={t('share.titlePlaceholder')}
						className={fieldInputRelaxedClass}
					/>
				</label>
				<ExpirySelector value={validityDays} onChange={setValidityDays} />

				<button
					onClick={handleUpload}
					disabled={isUploading || nothingToShare}
					className="w-full rounded-lg bg-blue-600 py-3 text-sm font-semibold text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-gray-300"
				>
					{isUploading ? t('upload.uploadingShort') : t('upload.submit')}
				</button>
			</section>
		</>
	);

	// One composer, two homes: the desktop side column, or the floating bubble's panel on a small screen
	const shareBody = uploadResult ? (
		<>
			<div className="mb-5 flex items-center gap-2 text-green-700">
				<CheckCircleIcon width={22} height={22} />
				<h3 className="text-base font-semibold">{t('upload.resultHeading')}</h3>
			</div>
			<ShareResult code={uploadResult} />
			<button
				type="button"
				onClick={() => {
					setUploadResult(null);
					resetUpload();
				}}
				className="mt-6 w-full rounded-lg bg-blue-600 py-2.5 text-sm font-semibold text-white hover:bg-blue-700"
			>
				{t('upload.shareMore')}
			</button>
		</>
	) : (
		shareForm
	);

	return shell(
		icons,
		<>
			{view === 'files' && (
				<>
					{shareNotice && <Toast kind="ok" text={shareNotice} onClose={() => setShareNotice(null)} />}
					{compact ? (
						<>
							{filesSection}
							<FloatingShare
								title={t('upload.newShareTab')}
								count={shareCount}
								open={shareOpen}
								onOpenChange={setShareOpen}
								onEntries={onManagerDrop}
							>
								{shareBody}
							</FloatingShare>
						</>
					) : (
						<div className="grid items-start gap-6 md:grid-cols-[minmax(0,1fr)_340px]">
							{filesSection}
							<aside
								aria-label={t('upload.newShareTab')}
								className="h-fit rounded-2xl bg-white p-4 shadow-sm ring-1 ring-gray-200 sm:p-6 md:sticky md:top-20"
							>
								<h2 className="mb-4 text-lg font-semibold text-gray-900">{t('upload.newShareTab')}</h2>
								{shareBody}
							</aside>
						</div>
					)}
				</>
			)}
			{view === 'providers' && (
				<ProvidersPage
					csrfToken={csrfToken}
					onChanged={() => setProvidersVersion((current) => current + 1)}
					onSignedOut={handleSignedOut}
				/>
			)}
			{view === 'shares' && <SharesPage csrfToken={csrfToken} onSignedOut={handleSignedOut} onCreateShare={navigateHome} />}
			{view === 'history' && <HistoryPage csrfToken={csrfToken} />}
			{view === 'security' && (
				<SecurityPage csrfToken={csrfToken} onRotated={(token) => setCsrfToken(token)} onSignedOut={handleSignedOut} />
			)}
		</>,
	);
}
