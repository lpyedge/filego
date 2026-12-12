import { Fragment, Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Dialog } from '@/components/Dialog';
import { IconButton } from '@/components/IconButton';
import { DragGhost, GHOST_SIZE, configureGhost } from '@/components/file-manager/DragGhost';
import { PromptDialog } from '@/components/PromptDialog';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { MoveCopyDialog } from '@/components/MoveCopyDialog';
import { Menu, MenuButton, MENU_WIDTH, type MenuItem } from '@/components/Menu';
import { Toast } from '@/components/Toast';
import { previewKindFor, type PreviewKind } from '@/lib/file-kind';

// The viewer and its editor are a separate chunk: they load when a file is first opened
const FilePreviewModal = lazy(() => import('@/components/FilePreviewModal').then((m) => ({ default: m.FilePreviewModal })));
import {
	ArrowDownIcon,
	ArrowUpIcon,
	CheckIcon,
	CopyIcon,
	DownloadIcon,
	FileIcon,
	FolderIcon,
	LinkIcon,
	ListIcon,
	PlusIcon,
	RefreshIcon,
	RenameIcon,
	SortIcon,
	TrashIcon,
	UploadCloudIcon,
} from '@/components/Icons';
import { RunningTransferBadge } from '@/components/TransferStatus';
import { filesApi, FilesRequestError, type FileEntry, type StorageInfo } from '@/lib/files-api';
import { appendRecord, getRunnerMode, runOperation, summarizeRecord } from '@/lib/operation-records';
import { useOperationRecords } from '../hooks/useOperationRecords';
import { rootItems } from '../../../shared/transfer-engine';
import { FileRow, type FileRowApi } from './file-manager/FileRow';
import { useDirectoryListing, useDirectorySearch, type ExpandedDir } from './file-manager/useDirectoryListing';
import { useOsFileDrop } from './file-manager/useOsFileDrop';
import { useSelection } from './file-manager/useSelection';
import { ManagedUploadDialog } from './file-manager/ManagedUploadDialog';
import { planDroppedUpload, runDroppedUpload, type DroppedFile, type DroppedGroup, type DroppedUploadResult } from '@/lib/drop-upload';
import { storageTypeLabel } from '@/lib/storage-label';
import { formatBytes } from '@/lib/format';
import { Breadcrumbs, crumbPath } from '@/components/Breadcrumbs';
import { InlineLoadMore, ListState } from '@/components/status';
import { FolderToggleButton, TreeRow, TreeRowGlyph } from '@/components/ShareFileTree';
import { Button } from '@/components/ui';
import { AuthRequestError } from '@/lib/auth-api';
import { ClientError, codeKeyFor, messageKeyFor } from '@/lib/errors';
import { copyText } from '@/lib/clipboard';
import { useI18n } from '@/i18n/I18nProvider';
import {
	beginManagedUpload,
	finishManagedUpload,
	getActiveUploadId,
	getUploadActivity,
	getUploadRecords,
	subscribeToUploads,
	updateManagedUpload,
} from '@/lib/upload-activity';
import type { UploadHistoryRecord } from '@/lib/upload-history';

interface FileManagerProps {
	csrfToken: string;
	onSignedOut: () => void;
	// When true, rows can be dragged into an external share composer.
	shareDrag?: boolean;
	// Bumped by the header Providers modal after add/delete/edit, so the locations view reloads.
	providersVersion?: number;
	// When the manager lives beside a share composer, the share action hands the selected
	// entries over instead of creating a retrieval code on the spot. Without it the manager
	// falls back to sharing files immediately (single storage, files only).
	onShareTargets?: (storageId: string, items: Array<{ path: string; name: string; kind: 'file' | 'directory' }>) => void;
	/** Deep-link entry: open this provider/path on mount instead of the locations list. */
	initialStorageId?: string;
	initialPath?: string;
	/** Reports browsing (provider, directory) so the address bar can mirror it; null means the locations list. */
	onNavigate?: (storageId: string | null, path: string) => void;
}

interface FileManagerModalProps extends FileManagerProps {
	onClose: () => void;
}

type Preview = { entry: FileEntry; kind: PreviewKind } | null;

interface FolderUpload {
	path: string;
	storageId: string;
	providersVersion: number;
	plan: DroppedGroup[];
	results: Map<string, DroppedUploadResult>;
}

interface OpenMenu {
	x: number;
	y: number;
	// Empty paths = background (folder) menu
	paths: string[];
	label: string;
	returnFocus: HTMLElement | null;
}

export function FileManager({
	csrfToken,
	onSignedOut,
	shareDrag = false,
	providersVersion = 0,
	onShareTargets,
	initialStorageId,
	initialPath,
	onNavigate,
}: FileManagerProps) {
	const { t, locale } = useI18n();
	const [storages, setStorages] = useState<StorageInfo[]>([]);
	const [storageId, setStorageId] = useState(initialStorageId ?? 'r2');
	const [path, setPath] = useState(initialPath ?? '');
	const [message, setMessage] = useState<{ kind: 'error' | 'ok'; text: string } | null>(null);
	const [busy, setBusy] = useState(false);
	const [folderUpload, setFolderUpload] = useState<FolderUpload | null>(null);
	const [showUploadActivity, setShowUploadActivity] = useState(false);
	const activeUploadId = useSyncExternalStore(subscribeToUploads, getActiveUploadId);
	const uploadHistory = useSyncExternalStore(subscribeToUploads, getUploadRecords);
	const startedUpload = useRef<string | null>(null);
	// Which "type a name" dialog is open: the New menu's folder and text-file entries share one
	const [naming, setNaming] = useState<null | 'folder' | 'file'>(null);
	const [search, setSearch] = useState('');
	// The entry being renamed (single selection only, via its row menu). Stays a menu action
	// rather than a toolbar button: renaming one thing never needs a persistent control.
	const [renaming, setRenaming] = useState<FileEntry | null>(null);
	// Listing order only: directories always stay above files, like the OS file managers.
	// Persisted per browser, so a revisit keeps the owner's preferred order.
	const [sortKey, setSortKey] = useState<SortKey>(() => storedSort('filego:sortKey', 'name'));
	const [sortDir, setSortDir] = useState<SortDir>(() => storedSort('filego:sortDir', 'asc'));
	useEffect(() => {
		try {
			window.localStorage.setItem('filego:sortKey', sortKey);
			window.localStorage.setItem('filego:sortDir', sortDir);
		} catch {
			// Private mode: the listing still sorts, it just does not remember it
		}
	}, [sortKey, sortDir]);

	type SortKey = 'name' | 'size' | 'modified';
	type SortDir = 'asc' | 'desc';

	function storedSort<T extends string>(key: string, fallback: T): T {
		try {
			const value = window.localStorage.getItem(key);
			return (value as T) ?? fallback;
		} catch {
			return fallback;
		}
	}
	const [preview, setPreview] = useState<Preview>(null);
	const [shareResult, setShareResult] = useState<{ title: string; code: string } | null>(null);
	// Providers are top-level locations: the root view lists every mount as a folder and
	// entering one browses it. No storage dropdown is needed anywhere. A deep link
	// (initialStorageId) skips the locations list and opens its provider directly.
	const [atLocations, setAtLocations] = useState(initialStorageId === undefined);
	const enteredOnce = useRef(false);
	const [menu, setMenu] = useState<OpenMenu | null>(null);
	const [pendingDelete, setPendingDelete] = useState<FileEntry[] | null>(null);
	const [moveCopy, setMoveCopy] = useState<{ kind: 'move' | 'copy'; entries: FileEntry[] } | null>(null);
	const uploadRef = useRef<HTMLInputElement>(null);
	const ghostRef = useRef<HTMLDivElement>(null);
	const folderUploadRef = useRef<HTMLInputElement>(null);
	const listRef = useRef<HTMLUListElement>(null);

	const failure = useCallback(
		(error: unknown): string => {
			if (error instanceof FilesRequestError || error instanceof AuthRequestError) {
				if (error.status === 401) {
					onSignedOut();
					return t('error.signInRequired');
				}
				return t(codeKeyFor(error.code) ?? 'myfiles.actionFailed');
			}
			// Upload and preview failures are ClientError with the server's stable code: show that, not the generic text
			if (error instanceof ClientError) return t(messageKeyFor(error));
			return t('myfiles.actionFailed');
		},
		[onSignedOut, t],
	);

	const { entries, setEntries, cursor, loading, expanded, setExpanded, load, reload, reset, toggleDir, loadMoreDir } = useDirectoryListing({
		storageId,
		busy,
		failure,
		setMessage,
	});

	const storage = storages.find((candidate) => candidate.id === storageId);
	const writable = storage ? !storage.readOnly && storage.capabilities.writable : false;
	// OS drop traversal is async. Ignore a drop that resolves after the user leaves its destination.
	const uploadTarget =
		!atLocations && writable && !busy && !loading && !activeUploadId ? JSON.stringify([storageId, path, providersVersion]) : null;
	const currentUploadTarget = useRef(uploadTarget);
	useEffect(() => {
		currentUploadTarget.current = uploadTarget;
	}, [uploadTarget]);
	const previousUpload = useRef(getUploadActivity().active);
	useEffect(() => {
		const previous = previousUpload.current;
		previousUpload.current = getUploadActivity().active;
		if (
			!activeUploadId &&
			previous &&
			previous.id !== startedUpload.current &&
			!atLocations &&
			previous.storageId === storageId &&
			previous.path === path
		) {
			void reload(storageId, path);
		}
	}, [activeUploadId, atLocations, path, reload, storageId]);
	// Any reachable storage can be shared by live path.
	const canShare = storage ? storage.available : false;
	const segments = path === '' ? [] : path.split('/');
	// Directories first (OS convention), then the chosen key; the name breaks ties so the
	// order is stable between renders. Reversed as a whole for descending.
	const compareEntries = useCallback(
		(left: FileEntry, right: FileEntry): number => {
			if (left.kind !== right.kind) return left.kind === 'directory' ? -1 : 1;
			let diff: number;
			if (sortKey === 'name') diff = left.name.localeCompare(right.name, undefined, { numeric: true, sensitivity: 'base' });
			else if (sortKey === 'size') diff = (left.size ?? 0) - (right.size ?? 0);
			else diff = (Date.parse(left.modifiedAt ?? '') || 0) - (Date.parse(right.modifiedAt ?? '') || 0);
			if (diff === 0) diff = left.name.localeCompare(right.name, undefined, { numeric: true, sensitivity: 'base' });
			return sortDir === 'asc' ? diff : -diff;
		},
		[sortKey, sortDir],
	);
	const sortList = useCallback((list: FileEntry[]): FileEntry[] => [...list].sort(compareEntries), [compareEntries]);
	const query = atLocations ? '' : search.trim().toLowerCase();
	const directorySearch = useDirectorySearch(storageId, path, query, entries);
	const visible = useMemo(
		() => sortList((query ? directorySearch.entries : entries) ?? []),
		[directorySearch.entries, entries, query, sortList],
	);
	interface TreeNode {
		entry: FileEntry;
		depth: number;
		index: number;
		children: TreeNode[];
	}

	// The flat render order (current directory, then each expanded subtree in place),
	// used for selection math and keyboard order; searching hides in-progress expansions
	// and falls back to plain filtered rows.
	const { flatTree, flatEntries, flatByPath } = useMemo(() => {
		const flat: FileEntry[] = [];
		const byPath = new Map<string, FileEntry>();
		const register = (entry: FileEntry): number => {
			const index = flat.length;
			flat.push(entry);
			byPath.set(entry.path, entry);
			return index;
		};
		const build = (list: FileEntry[], depth: number): TreeNode[] =>
			list.map((entry) => {
				const node: TreeNode = { entry, depth, index: register(entry), children: [] };
				if (!query && entry.kind === 'directory' && expanded[entry.path]) {
					node.children = build(sortList(expanded[entry.path].entries), depth + 1);
				}
				return node;
			});
		const tree = build(visible, 0);
		return { flatTree: tree, flatEntries: flat, flatByPath: byPath };
	}, [visible, query, sortList, expanded]);

	const {
		selectedSet,
		selectedEntries,
		allVisibleSelected,
		someVisibleSelected,
		setSelected,
		clear: clearSelection,
		selectOnly,
		togglePath,
		selectRangeTo,
		selectAllVisible,
	} = useSelection(flatEntries);

	const reloadStorages = useCallback(async () => {
		try {
			const list = await filesApi.storages();
			setStorages(list.storages);
			if (!enteredOnce.current) {
				enteredOnce.current = true;
				// A single mount opens directly; several mounts start at the locations view.
				if (initialStorageId === undefined && list.storages.length === 1) {
					setStorageId(list.storages[0].id);
					setPath('');
					setAtLocations(false);
				}
			}
		} catch (error) {
			setMessage({ kind: 'error', text: failure(error) });
		}
	}, [failure, initialStorageId]);

	useEffect(() => {
		void reloadStorages();
	}, [reloadStorages, providersVersion]);

	// A provider deleted in the header panel must not leave the view on a missing storage
	useEffect(() => {
		if (!enteredOnce.current || storages.length === 0) return;
		if (!storages.some((candidate) => candidate.id === storageId)) {
			setAtLocations(true);
			setStorageId(storages[0]?.id ?? 'r2');
			onNavigate?.(null, '');
		}
	}, [onNavigate, storages, storageId]);

	useEffect(() => {
		if (atLocations) return;
		setSearch('');
		setPreview(null);
		setShareResult(null);
		setRenaming(null);
		clearSelection();
		setMenu(null);
		setPendingDelete(null);
		setMoveCopy(null);
		load(storageId, path, null, true);
	}, [storageId, path, atLocations, load]);

	const navigate = (targetStorage: string, targetPath: string) => {
		if (busy) return;
		// Staying on the exact same view does nothing, but the locations list always
		// counts as a different view: entering the already-selected storage from there
		// must still open it (otherwise the selected storage is unclickable).
		if (!atLocations && storageId === targetStorage && path === targetPath) return;
		reset();
		setPreview(null);
		setShareResult(null);
		setMessage(null);
		clearSelection();
		setMenu(null);
		setStorageId(targetStorage);
		setPath(targetPath);
		setAtLocations(false);
		onNavigate?.(targetStorage, targetPath);
	};
	const goTo = (target: string) => navigate(storageId, target);
	const goUp = () => goTo(segments.slice(0, -1).join('/'));
	const goToLocations = () => {
		if (busy) return;
		setAtLocations(true);
		setMessage(null);
		setSelected([]);
		onNavigate?.(null, '');
	};
	const enterStorage = (targetStorage: string) => navigate(targetStorage, '');

	const openEntry = useCallback(
		(entry: FileEntry) => {
			if (entry.kind === 'directory') {
				goTo(entry.path);
				return;
			}
			setPreview({ entry, kind: previewKindFor(entry.name, entry.mimeType) });
		},
		[goTo],
	);

	// Images and media step through the files of their own kind in the listing that is on screen
	const gallery = useMemo(() => {
		if (!preview || (preview.kind !== 'image' && preview.kind !== 'media')) return undefined;
		const same = visible.filter((entry) => entry.kind !== 'directory' && previewKindFor(entry.name, entry.mimeType) === preview.kind);
		const index = same.findIndex((entry) => entry.path === preview.entry.path);
		if (index < 0) return undefined;
		const go = (entry: FileEntry | undefined) => (entry ? () => setPreview({ entry, kind: preview.kind }) : undefined);
		return { index, total: same.length, onPrevious: go(same[index - 1]), onNext: go(same[index + 1]) };
	}, [preview, visible]);

	const childPath = (name: string) => (path === '' ? name : `${path}/${name}`);

	// A name already used in this folder is refused up front: the engine never overwrites silently
	const nameProblem = (name: string): string | null => {
		if (name.includes('/') || name === '.' || name === '..') return t('myfiles.invalidName');
		return entries?.some((entry) => entry.name === name) ? t('myfiles.nameExists') : null;
	};

	const createEntry = async (kind: 'folder' | 'file', name: string) => {
		setNaming(null);
		setBusy(true);
		try {
			if (kind === 'folder') await filesApi.mkdir(csrfToken, storageId, childPath(name));
			else await filesApi.upload(csrfToken, storageId, path, [new File([], name, { type: 'text/plain' })]);
			setMessage({ kind: 'ok', text: t(kind === 'folder' ? 'myfiles.folderCreated' : 'myfiles.fileCreated') });
			await reload(storageId, path);
		} catch (error) {
			setMessage({ kind: 'error', text: failure(error) });
		} finally {
			setBusy(false);
		}
	};

	const upload = async (files: FileList | null) => {
		const picked = files ? [...files] : [];
		if (uploadRef.current) uploadRef.current.value = '';
		await uploadTree({ dirs: [], files: picked.map((file) => ({ dir: '', file })) });
	};

	// "Upload folder" in the New menu: the picker reports each file's relative path, which is the same
	// tree the drop traversal produces (empty folders are not reported by browsers, so they are not recreated)
	const uploadFolder = async (files: FileList | null) => {
		const picked = files ? [...files] : [];
		if (folderUploadRef.current) folderUploadRef.current.value = '';
		const tree = picked.map((file) => {
			const relative = file.webkitRelativePath || file.name;
			const cut = relative.lastIndexOf('/');
			return { dir: cut < 0 ? '' : relative.slice(0, cut), file };
		});
		await uploadTree({ dirs: [], files: tree });
	};

	const runUpload = async (files: DroppedFile[], folder?: FolderUpload) => {
		if (uploadTarget === null || currentUploadTarget.current !== uploadTarget) return;
		const planned = folder
			? folder.plan.filter(({ directory }) => folder.results.get(directory)?.status !== 'success').flatMap(({ files: group }) => group)
			: files.map(({ file }) => file);
		const id = crypto.randomUUID();
		const signal = beginManagedUpload({
			id,
			provider: storage?.name ?? storageId,
			storageId,
			path,
			directory: path,
			label: planned[0]?.name ?? folder?.plan[0]?.directory.split('/').pop() ?? '',
			fileCount: planned.length,
			total: planned.reduce((sum, file) => sum + file.size, 0),
			loaded: 0,
			committedFiles: 0,
			phase: 'starting',
		});
		if (!signal) return;
		startedUpload.current = id;
		setFolderUpload(folder ?? null);
		setBusy(true);
		setMessage({ kind: 'ok', text: t('myfiles.uploading') });
		let committedBytes = 0;
		let committedFiles = 0;
		let outcome: UploadHistoryRecord['status'] = 'failed';
		const uploadGroup = async (directory: string, groupFiles: File[]) => {
			let groupCommitted = 0;
			try {
				await filesApi.upload(csrfToken, storageId, directory, groupFiles, signal, (progress) => {
					groupCommitted = progress.committedFiles;
					updateManagedUpload({
						...progress,
						directory,
						loaded: committedBytes + progress.loaded,
						committedFiles: committedFiles + groupCommitted,
					});
				});
			} catch (error) {
				signal.throwIfAborted();
				throw error;
			} finally {
				committedBytes += groupFiles.slice(0, groupCommitted).reduce((sum, file) => sum + file.size, 0);
				committedFiles += groupCommitted;
			}
		};
		try {
			if (folder) {
				const results = await runDroppedUpload(
					folder.plan,
					folder.results,
					async (directory) => {
						updateManagedUpload({ phase: 'starting', directory, loaded: committedBytes, committedFiles });
						try {
							await filesApi.mkdir(csrfToken, storageId, directory);
						} catch (error) {
							if (error instanceof FilesRequestError && error.status < 500 && error.status !== 409) throw error;
							// A directory can be reused, but a conflicting file must never be mistaken for it.
							if ((await filesApi.stat(storageId, directory))?.kind !== 'directory') throw error;
						}
					},
					uploadGroup,
					async ({ directory, files: groupFiles }) => {
						try {
							for (const file of groupFiles) {
								signal.throwIfAborted();
								const target = directory === '' ? file.name : `${directory}/${file.name}`;
								if ((await filesApi.stat(storageId, target)) !== null) return false;
							}
							return true;
						} catch {
							return false;
						}
					},
					signal,
				);
				setFolderUpload({ ...folder, results });
				const failed = [...results.values()].some((result) => result.status === 'failed');
				outcome = failed
					? committedFiles > 0 || [...results.values()].some((result) => result.status === 'success')
						? 'partial'
						: 'failed'
					: 'success';
				if (!signal.aborted) setMessage(failed ? null : { kind: 'ok', text: t('myfiles.uploaded') });
			} else {
				await uploadGroup(path, planned);
				outcome = 'success';
				setMessage({ kind: 'ok', text: t('myfiles.uploaded') });
			}
		} catch (error) {
			if (committedFiles > 0) outcome = 'partial';
			if (!signal.aborted) setMessage({ kind: 'error', text: `${failure(error)} ${t('myfiles.uploadPartialHint')}` });
		} finally {
			if (signal.aborted) setMessage({ kind: 'ok', text: t('myfiles.uploadCancelledHint') });
			finishManagedUpload(signal.aborted ? 'cancelled' : outcome);
			try {
				await reload(storageId, path);
			} finally {
				setBusy(false);
			}
		}
	};

	const uploadTree = async ({ dirs, files }: { dirs: string[]; files: DroppedFile[] }) => {
		if (dirs.length === 0 && files.every(({ dir }) => dir === '')) {
			if (files.length > 0) await runUpload(files);
			return;
		}
		await runUpload([], { path, storageId, providersVersion, plan: planDroppedUpload(path, dirs, files), results: new Map() });
	};

	const osDrop = useOsFileDrop(uploadTarget !== null, uploadTree);
	const folderReport =
		folderUpload?.path === path && folderUpload.storageId === storageId && folderUpload.providersVersion === providersVersion
			? folderUpload
			: null;
	const distinctions = folderReport ? [...folderReport.results.values()] : [];
	const uploadedFolders = distinctions.filter((result) => result.status === 'success').length;
	const failedFolders = distinctions.length - uploadedFolders;

	const confirmDeleteEntries = (targets: FileEntry[]) => {
		if (targets.length === 0 || busy || loading) return;
		setPendingDelete(targets);
	};

	// A sibling with the same name refuses up front; the server re-checks with 409.
	const renameProblem = (name: string): string | null => {
		if (!renaming || name.includes('/') || name === '.' || name === '..') return t('myfiles.invalidName');
		const parent = renaming.path.includes('/') ? renaming.path.slice(0, renaming.path.lastIndexOf('/')) : '';
		const clash = flatEntries.some(
			(entry) =>
				entry.path !== renaming.path &&
				entry.name === name &&
				(entry.path.includes('/') ? entry.path.slice(0, entry.path.lastIndexOf('/')) : '') === parent,
		);
		return clash ? t('myfiles.nameExists') : null;
	};

	const runRename = async (name: string) => {
		if (!renaming || busy) return;
		const target = renaming;
		setRenaming(null);
		if (name === target.name) return;
		setBusy(true);
		try {
			await filesApi.rename(csrfToken, storageId, target.path, name, target.kind === 'file' ? target.version : undefined);
			setMessage({ kind: 'ok', text: t('myfiles.renamed') });
			clearSelection();
			await reload(storageId, path);
		} catch (error) {
			setMessage({ kind: 'error', text: failure(error) });
			await reload(storageId, path);
		} finally {
			setBusy(false);
		}
	};

	// One folder zips as itself; several files zip under the current folder's name.
	// A mixed selection zips its files and skips folders (only files can be bundled);
	// several folders at once are refused with a hint instead of a partial surprise.
	const bundleSelected = (targets: FileEntry[] = selectedEntries) => {
		if (targets.length === 0 || busy || loading) return;
		if (targets.length === 1 && targets[0].kind === 'directory') {
			downloadDir(targets[0]);
			return;
		}
		const files = targets.filter((entry) => entry.kind === 'file');
		if (files.length === 0) {
			setMessage({ kind: 'error', text: t('myfiles.bundleNeedsFiles') });
			return;
		}
		const folder = path === '' ? storageId : (segments[segments.length - 1] ?? storageId);
		setBusy(true);
		void filesApi
			.bundleDownload(
				csrfToken,
				storageId,
				{ files: files.map((entry) => ({ path: entry.path, name: entry.name })), filename: folder },
				`${folder}.zip`,
			)
			.catch((error: unknown) => {
				setMessage({ kind: 'error', text: failure(error) });
			})
			.finally(() => {
				setBusy(false);
			});
	};

	const runDelete = async () => {
		if (!pendingDelete || pendingDelete.length === 0) return;
		const targets = pendingDelete;
		setBusy(true);
		try {
			for (const entry of targets) {
				await filesApi.remove(csrfToken, storageId, entry);
			}
			setPendingDelete(null);
			clearSelection();
			setMessage({ kind: 'ok', text: t('myfiles.deleted') });
			await reload(storageId, path);
		} catch (error) {
			setMessage({ kind: 'error', text: failure(error) });
			// Some targets may already be deleted: close the dialog and reload so the list matches the
			// server, instead of retrying an already-deleted path forever.
			setPendingDelete(null);
			clearSelection();
			await reload(storageId, path);
		} finally {
			setBusy(false);
		}
	};

	const shareEntries = async (targets: FileEntry[]) => {
		const files = targets;
		if (files.length === 0 || !canShare || busy || loading) return;
		setBusy(true);
		try {
			const result = await filesApi.share(
				csrfToken,
				storageId,
				files.map((entry) => entry.path),
			);
			setShareResult({
				title: files.length === 1 ? files[0].name : t('myfiles.shareMultiple', { count: files.length }),
				code: result.retrievalCode,
			});
			setMessage({ kind: 'ok', text: t('myfiles.shareCreated') });
		} catch (error) {
			setMessage({ kind: 'error', text: failure(error) });
		} finally {
			setBusy(false);
		}
	};

	// Hands the selection to the share composer when there is one; otherwise shares the
	// selected files and directories immediately (single storage).
	const shareTargets = useCallback(
		(targets: FileEntry[]) => {
			if (targets.length === 0 || !canShare || busy || loading) return;
			if (onShareTargets) {
				onShareTargets(
					storageId,
					targets.map((entry) => ({ path: entry.path, name: entry.name, kind: entry.kind })),
				);
				return;
			}
			void shareEntries(targets);
		},
		[canShare, busy, loading, onShareTargets, storageId, shareEntries],
	);

	const operationRecords = useOperationRecords();
	const transferActive = operationRecords.some((record) => record.active);
	const previousTransferActive = useRef(false);
	useEffect(() => {
		const wasActive = previousTransferActive.current;
		previousTransferActive.current = transferActive;
		if (wasActive && !transferActive && !atLocations) {
			void reload(storageId, path);
		}
	}, [transferActive, atLocations, storageId, path, reload]);
	const doMoveCopy = async (
		destStorageId: string,
		destDir: string,
		name: string | null,
		overwrite: boolean,
		move: boolean,
	): Promise<void> => {
		if (!moveCopy || transferActive) return;
		const { entries } = moveCopy;
		const kind = move ? 'move' : 'copy';
		const target = storages.find((candidate) => candidate.id === destStorageId);
		if (!target?.available || target.readOnly || !target.capabilities.writable) {
			setMessage({ kind: 'error', text: t('myfiles.targetNotWritable') });
			return;
		}
		if (
			destStorageId === storageId &&
			entries.some((entry) => entry.kind === 'directory' && (destDir === entry.path || destDir.startsWith(`${entry.path}/`)))
		) {
			setMessage({ kind: 'error', text: t('myfiles.actionFailed') });
			return;
		}
		const jobs = rootItems(entries, storageId, destStorageId, destDir, name, kind, target.capabilities.nativeDirectoryMove === true);
		setMessage(null);
		setMoveCopy(null);
		clearSelection();
		setBusy(true);
		try {
			const record = await appendRecord(csrfToken, {
				kind,
				sourceStorageId: storageId,
				destStorageId,
				destDir,
				name,
				overwrite,
				files: jobs,
			});
			const completed = await runOperation(csrfToken, record.id);
			if (getRunnerMode() === 'server') {
				// The server carries on without this tab; the list refreshes itself when the batch ends
				setMessage({ kind: 'ok', text: t('myfiles.opStarted') });
			} else {
				const status = completed && summarizeRecord(completed).status;
				setMessage(
					status === 'done'
						? { kind: 'ok', text: t(kind === 'move' ? 'myfiles.moved' : 'myfiles.copied') }
						: { kind: 'error', text: t('myfiles.opCheckHistory') },
				);
			}
		} catch (error) {
			setMessage({ kind: 'error', text: failure(error) });
		} finally {
			setBusy(false);
		}
	};

	const downloadDir = useCallback(
		(entry: FileEntry, knownEmpty = false) => {
			if (knownEmpty) {
				setMessage({ kind: 'error', text: t('retrieve.folderEmpty') });
				return;
			}
			if (busy || loading) return;
			setBusy(true);
			void filesApi
				.bundleDownload(csrfToken, storageId, { dir: entry.path }, `${entry.name}.zip`)
				.catch((error: unknown) => {
					setMessage({ kind: 'error', text: failure(error) });
				})
				.finally(() => {
					setBusy(false);
				});
		},
		[busy, loading, csrfToken, storageId, failure, t],
	);

	const openMenuFor = (x: number, y: number, targets: FileEntry[], label: string, returnFocus: HTMLElement | null) => {
		setMenu({ x, y, paths: targets.map((entry) => entry.path), label, returnFocus });
	};

	const menuTargets = useMemo(
		() => (menu ? menu.paths.map((p) => flatByPath.get(p) ?? entries?.find((e) => e.path === p)).filter((e): e is FileEntry => !!e) : []),
		[menu, flatByPath, entries],
	);

	// The one "create / bring in" vocabulary: the New button and the empty-area context menu share it
	const newItems = useCallback(
		(): MenuItem[] => [
			{
				id: 'upload',
				label: t('myfiles.upload'),
				icon: <UploadCloudIcon width={16} height={16} />,
				onSelect: () => uploadRef.current?.click(),
			},
			{
				id: 'upload-folder',
				label: t('myfiles.uploadFolder'),
				icon: <FolderIcon width={16} height={16} />,
				onSelect: () => folderUploadRef.current?.click(),
			},
			{ id: 'new-folder', label: t('myfiles.newFolder'), icon: <PlusIcon width={16} height={16} />, onSelect: () => setNaming('folder') },
			{ id: 'new-file', label: t('myfiles.newFile'), icon: <FileIcon width={16} height={16} />, onSelect: () => setNaming('file') },
		],
		[t],
	);

	// Two icon buttons, one menu: the sort glyph opens the field picker (the active
	// field carries the check), the arrow flips the direction in place. Tooltips
	// always name the current state, so nothing needs a second row of controls.
	const [sortMenu, setSortMenu] = useState<{ x: number; y: number; from: HTMLElement | null } | null>(null);
	const openSortMenu = () => {
		const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
		const rect = trigger?.getBoundingClientRect();
		setSortMenu({
			x: rect ? Math.min(rect.left, window.innerWidth - MENU_WIDTH - 8) : window.innerWidth / 2,
			y: rect ? rect.bottom + 4 : window.innerHeight / 2,
			from: trigger,
		});
	};
	const sortKeyLabel = sortKey === 'name' ? t('myfiles.sortName') : sortKey === 'size' ? t('myfiles.sortSize') : t('myfiles.sortModified');
	const sortItems = useCallback(
		(): MenuItem[] => [
			{
				id: 'sort-name',
				label: t('myfiles.sortName'),
				icon: sortKey === 'name' ? <CheckIcon width={16} height={16} /> : undefined,
				onSelect: () => setSortKey('name'),
			},
			{
				id: 'sort-size',
				label: t('myfiles.sortSize'),
				icon: sortKey === 'size' ? <CheckIcon width={16} height={16} /> : undefined,
				onSelect: () => setSortKey('size'),
			},
			{
				id: 'sort-modified',
				label: t('myfiles.sortModified'),
				icon: sortKey === 'modified' ? <CheckIcon width={16} height={16} /> : undefined,
				onSelect: () => setSortKey('modified'),
			},
		],
		[t, sortKey],
	);

	const buildItems = useCallback(
		(targets: FileEntry[]): MenuItem[] => {
			if (targets.length === 0) {
				const items: MenuItem[] = writable ? newItems() : [];
				items.push({
					id: 'select-all',
					label: t('myfiles.selectAll'),
					icon: <ListIcon width={16} height={16} />,
					disabled: flatEntries.length === 0,
					onSelect: selectAllVisible,
				});
				items.push({
					id: 'refresh',
					label: t('myfiles.refresh'),
					icon: <RefreshIcon width={16} height={16} />,
					onSelect: () => {
						setMessage(null);
						void load(storageId, path, null, true);
					},
				});
				return items;
			}
			if (targets.length === 1) {
				const entry = targets[0];
				if (entry.kind === 'directory') {
					const dirState = expanded[entry.path];
					const dirEmpty = !!dirState && !dirState.loading && dirState.entries.length === 0;
					const items: MenuItem[] = [
						{
							id: 'open',
							label: t('myfiles.openItem'),
							icon: <FolderIcon width={16} height={16} />,
							onSelect: () => openEntry(entry),
						},
						{
							id: 'download',
							label: t('myfiles.download'),
							icon: <DownloadIcon width={16} height={16} />,
							disabled: dirEmpty,
							onSelect: () => downloadDir(entry, dirEmpty),
						},
					];
					if (canShare) {
						items.push({
							id: 'share',
							label: t('myfiles.share'),
							icon: <LinkIcon width={16} height={16} />,
							onSelect: () => shareTargets([entry]),
						});
					}
					if (writable) {
						items.push(
							{
								id: 'copy',
								label: t('myfiles.copy'),
								icon: <CopyIcon width={16} height={16} />,
								onSelect: () => setMoveCopy({ kind: 'copy', entries: [entry] }),
							},
							{
								id: 'rename',
								label: t('myfiles.rename'),
								icon: <RenameIcon width={16} height={16} />,
								onSelect: () => setRenaming(entry),
							},
							{
								id: 'delete',
								label: t('myfiles.delete'),
								icon: <TrashIcon width={20} height={20} className="text-red-600" />,
								danger: true,
								onSelect: () => confirmDeleteEntries([entry]),
							},
						);
					}
					return items;
				}
				const items: MenuItem[] = [];
				items.push({
					id: 'preview',
					label: t('myfiles.preview'),
					icon: <FileIcon width={16} height={16} />,
					onSelect: () => openEntry(entry),
				});
				items.push({
					id: 'download',
					label: t('myfiles.download'),
					icon: <DownloadIcon width={16} height={16} />,
					href: filesApi.contentUrl(storageId, entry.path),
					download: entry.name,
				});
				if (canShare) {
					items.push({
						id: 'share',
						label: t('myfiles.share'),
						icon: <LinkIcon width={16} height={16} />,
						onSelect: () => shareTargets([entry]),
					});
				}
				if (writable) {
					items.push({
						id: 'copy',
						label: t('myfiles.copy'),
						icon: <CopyIcon width={16} height={16} />,
						onSelect: () => setMoveCopy({ kind: 'copy', entries: [entry] }),
					});
					items.push({
						id: 'rename',
						label: t('myfiles.rename'),
						icon: <RenameIcon width={16} height={16} />,
						onSelect: () => setRenaming(entry),
					});
					items.push({
						id: 'delete',
						label: t('myfiles.delete'),
						icon: <TrashIcon width={20} height={20} className="text-red-600" />,
						danger: true,
						onSelect: () => confirmDeleteEntries([entry]),
					});
				}
				return items;
			}
			const items: MenuItem[] = [];
			if (canShare) {
				items.push({
					id: 'share',
					label: t('myfiles.share'),
					icon: <LinkIcon width={16} height={16} />,
					onSelect: () => shareTargets(targets),
				});
			}
			if (targets.length > 0) {
				items.push({
					id: 'download',
					label: t('myfiles.download'),
					icon: <DownloadIcon width={16} height={16} />,
					onSelect: () => bundleSelected(targets),
				});
			}
			if (writable) {
				items.push(
					{
						id: 'copy',
						label: t('myfiles.copy'),
						icon: <CopyIcon width={16} height={16} />,
						onSelect: () => setMoveCopy({ kind: 'copy', entries: targets }),
					},
					{
						id: 'delete',
						label: t('myfiles.delete'),
						icon: <TrashIcon width={20} height={20} className="text-red-600" />,
						danger: true,
						onSelect: () => confirmDeleteEntries(targets),
					},
				);
			}
			return items;
		},
		[
			storageId,
			path,
			flatEntries.length,
			writable,
			canShare,
			t,
			busy,
			loading,
			load,
			openEntry,
			confirmDeleteEntries,
			shareTargets,
			selectAllVisible,
			downloadDir,
			expanded,
		],
	);

	const openRowMenu = (clientX: number, clientY: number, entry: FileEntry, returnFocus: HTMLElement | null) => {
		const targets = selectedSet.has(entry.path) && selectedEntries.length > 1 ? selectedEntries : [entry];
		if (!selectedSet.has(entry.path)) {
			const index = flatEntries.findIndex((candidate) => candidate.path === entry.path);
			selectOnly(entry.path, index >= 0 ? index : 0);
		}
		openMenuFor(
			clientX,
			clientY,
			targets,
			targets.length === 1 ? entry.name : t('myfiles.selectedCount', { count: targets.length }),
			returnFocus,
		);
	};

	const onBackgroundContextMenu = (event: React.MouseEvent) => {
		if ((event.target as HTMLElement).closest('[data-entry-row]')) return;
		event.preventDefault();
		openMenuFor(event.clientX, event.clientY, [], t('myfiles.actions'), event.currentTarget as HTMLElement);
	};

	const onListKeyDown = (event: React.KeyboardEvent) => {
		const target = event.target as HTMLElement;
		const inField = !!target.closest('input, textarea, select');
		if ((event.ctrlKey || event.metaKey) && (event.key === 'a' || event.key === 'A') && !inField) {
			event.preventDefault();
			selectAllVisible();
			return;
		}
		if (inField) return;
		if (event.key === 'Delete' || event.key === 'Backspace') {
			if (selectedEntries.length > 0 && !busy && !loading) {
				event.preventDefault();
				confirmDeleteEntries(selectedEntries);
			}
			return;
		}
		if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
			const container = listRef.current;
			if (!container) return;
			const primaries = [...container.querySelectorAll<HTMLElement>('[data-row-primary]')];
			if (primaries.length === 0) return;
			const current = primaries.indexOf(document.activeElement as HTMLElement);
			if (current === -1) return;
			const next = event.key === 'ArrowDown' ? Math.min(primaries.length - 1, current + 1) : Math.max(0, current - 1);
			if (next !== current) {
				event.preventDefault();
				primaries[next]?.focus();
			}
		}
	};

	const handlePreviewSaved = (version: string, size: number) => {
		setPreview((current) => (current ? { ...current, entry: { ...current.entry, version, size } } : current));
		// Update the row in place so an expanded tree stays open; the version is authoritative.
		const update = (entry: FileEntry): FileEntry => (entry.path === preview?.entry.path ? { ...entry, version, size } : entry);
		setEntries((current) => (current ? current.map(update) : current));
		setExpanded((current) => {
			let changed = false;
			const next: Record<string, ExpandedDir> = {};
			for (const [dir, state] of Object.entries(current)) {
				const entries = state.entries.map((entry) => {
					if (entry.path !== preview?.entry.path) return entry;
					changed = true;
					return { ...entry, version, size };
				});
				next[dir] = entries === state.entries && !changed ? state : { ...state, entries };
			}
			return next;
		});
		setMessage({ kind: 'ok', text: t('myfiles.saved') });
	};

	const rowApi: FileRowApi = {
		toggleCheck: (entryPath, index, checked, shiftKey) => {
			if (shiftKey) {
				selectRangeTo(index);
				return;
			}
			if (checked) {
				if (!selectedSet.has(entryPath)) togglePath(entryPath, index);
			} else {
				setSelected((current) => current.filter((p) => p !== entryPath));
			}
		},
		// Single click on a row never selects: a directory enters it, a file does
		// nothing. Selection lives on the checkbox (and select-all) alone.
		rowClick: (entry, index, event) => {
			if ((event.target as HTMLElement).closest('button, a, input, select')) return;
			if (entry.kind === 'directory') goTo(entry.path);
		},
		rowDoubleClick: (entry, event) => {
			if ((event.target as HTMLElement).closest('button, a, input, select')) return;
			openEntry(entry);
		},
		rowMenu: (clientX, clientY, entry, returnFocus) => {
			openRowMenu(clientX, clientY, entry, returnFocus);
		},
		touchShare: (entry, index) => {
			if (!selectedSet.has(entry.path)) selectOnly(entry.path, index);
			shareTargets(selectedSet.has(entry.path) && selectedEntries.length > 1 ? selectedEntries : [entry]);
		},
		dragCount: (entry) => (selectedSet.has(entry.path) && selectedEntries.length > 1 ? selectedEntries.length : 1),
		dragGhost: () => ghostRef.current,
		dragStartEntry: (entry, event) => {
			if (!shareDrag) return;
			const targets = selectedSet.has(entry.path) && selectedEntries.length > 1 ? selectedEntries : [entry];
			event.dataTransfer.setData(
				'application/x-filego-entries',
				JSON.stringify({
					storageId,
					canShare,
					paths: targets.map((target) => ({ path: target.path, name: target.name, kind: target.kind })),
				}),
			);
			event.dataTransfer.effectAllowed = 'copy';
			// The drag ghost: without one the browser snapshots whatever is under the cursor, which on a
			// text-selectable list becomes the whole list. It is shown for just the frame the browser copies it.
			const ghost = ghostRef.current;
			if (ghost) {
				configureGhost(ghost, entry.kind, targets.length);
				ghost.style.transform = 'translate3d(0,0,0)';
				ghost.style.opacity = '1';
				event.dataTransfer.setDragImage(ghost, GHOST_SIZE / 2, GHOST_SIZE / 2);
				window.setTimeout(() => {
					ghost.style.opacity = '0';
					ghost.style.transform = 'translate3d(-200px,-200px,0)';
				}, 0);
			}
		},
		goTo,
		selectOnly,
		openEntry,
		downloadDir,
	};

	const renderTreeNode = (node: TreeNode): React.ReactNode => {
		const checked = selectedSet.has(node.entry.path);
		const isDir = node.entry.kind === 'directory';
		const exp = expanded[node.entry.path];
		const isOpen = !!exp;
		const toggle =
			isDir && !query ? <FolderToggleButton open={isOpen} name={node.entry.name} onToggle={() => toggleDir(node.entry.path)} /> : null;
		// Inline expansion renders as following sibling rows at one deeper level, never
		// as a nested list: the checkbox column stays put while the icon-plus-text block
		// indents, exactly like the retrieval listing lines its levels up.
		const childDepth = node.depth + 1;
		return (
			<Fragment key={node.entry.path}>
				<FileRow
					entry={node.entry}
					index={node.index}
					checked={checked}
					busy={busy}
					listLoading={loading}
					storageId={storageId}
					shareDrag={shareDrag}
					toggle={toggle}
					depth={node.depth}
					dirEmpty={isDir && isOpen && !query && !!exp && !exp.loading && node.children.length === 0}
					t={t}
					locale={locale}
					api={rowApi}
				/>
				{isDir && isOpen && !query && exp && (
					<>
						{node.children.map((child) => renderTreeNode(child))}
						{exp.loading && (
							<TreeRow
								depth={childDepth}
								guide
								leading={<span className="h-4 w-4 shrink-0" aria-hidden="true" />}
								body={<span className="text-xs text-gray-500">{t('common.loading')}</span>}
							/>
						)}
						{!exp.loading && node.children.length === 0 && (
							<TreeRow
								depth={childDepth}
								guide
								leading={<span className="h-4 w-4 shrink-0" aria-hidden="true" />}
								body={<span className="text-xs text-gray-500">{t('myfiles.empty')}</span>}
							/>
						)}
						{exp.cursor && !exp.loading && (
							<TreeRow
								depth={childDepth}
								guide
								leading={<span className="h-4 w-4 shrink-0" aria-hidden="true" />}
								body={
									<InlineLoadMore onClick={() => loadMoreDir(node.entry.path)} disabled={busy}>
										{t('myfiles.loadMore')}
									</InlineLoadMore>
								}
							/>
						)}
					</>
				)}
			</Fragment>
		);
	};

	return (
		<>
			{message && <Toast kind={message.kind} text={message.text} onClose={() => setMessage(null)} position="top" />}

			{folderReport && folderReport.results.size > 0 && (
				<section aria-label={t('myfiles.folderUploadResults')} className="mb-3 space-y-2 rounded-lg border border-gray-200 p-3 text-sm">
					<p role="status" className="font-medium text-gray-900">
						{t('myfiles.folderUploadSummary', {
							done: uploadedFolders,
							failed: failedFolders,
							pending: folderReport.plan.length - distinctions.length,
						})}
					</p>
					<details open={failedFolders > 0}>
						<summary className="cursor-pointer">{t('myfiles.folderUploadResults')}</summary>
						<ul className="mt-2 max-h-40 space-y-1 overflow-auto">
							{folderReport.plan.map(({ directory }) => {
								const result = folderReport.results.get(directory);
								const status = result?.status;
								return (
									<li key={directory} className="break-all">
										{directory ? `/${directory}` : '/'} —{' '}
										{t(
											status === 'success'
												? 'myfiles.folderUploadDone'
												: status === 'failed'
													? 'myfiles.folderUploadFailed'
													: 'myfiles.folderUploadPending',
										)}
										{result?.status === 'failed' &&
											`: ${result.error instanceof Error && result.error.name === 'AbortError' ? t('myfiles.uploadCancelled') : failure(result.error)}`}
									</li>
								);
							})}
						</ul>
					</details>
					{failedFolders > 0 && <p className="text-gray-700">{t('myfiles.folderUploadRetryHint')}</p>}
					<div className="flex flex-wrap gap-2">
						{uploadedFolders < folderReport.plan.length && (
							<Button disabled={uploadTarget === null} onClick={() => void runUpload([], folderReport)}>
								{t('myfiles.folderUploadRetry')}
							</Button>
						)}
						<Button disabled={busy} onClick={() => setFolderUpload(null)}>
							{t('common.close')}
						</Button>
					</div>
				</section>
			)}

			<div className="mb-3 flex items-center gap-2">
				<IconButton
					label={t('myfiles.refresh')}
					onClick={() => {
						setMessage(null);
						if (atLocations) void reloadStorages();
						else void load(storageId, path, null, true);
					}}
					disabled={loading || busy}
				>
					<RefreshIcon />
				</IconButton>
				<Breadcrumbs
					label="breadcrumb"
					className="flex min-w-0 flex-1 flex-wrap items-center gap-1 text-sm"
					truncate
					home={
						<button type="button" className="text-blue-700 hover:underline" disabled={busy} onClick={goToLocations}>
							{t('myfiles.title')}
						</button>
					}
					items={
						!atLocations
							? [
									...(storage ? [{ key: '', label: storage.name, onPress: () => goTo(''), disabled: busy }] : []),
									...segments.map((segment, index) => {
										const target = crumbPath(segments, index);
										return { key: target, label: segment, onPress: () => goTo(target), disabled: busy };
									}),
								]
							: []
					}
				/>
				{(activeUploadId || uploadHistory.length > 0) && (
					<span className="relative inline-flex shrink-0">
						<IconButton
							label={t(activeUploadId ? 'myfiles.activeUpload' : 'myfiles.uploadHistory')}
							onClick={() => setShowUploadActivity(true)}
							align="right"
						>
							<UploadCloudIcon />
						</IconButton>
						{activeUploadId && <RunningTransferBadge label={t('myfiles.activeUpload')} />}
					</span>
				)}
			</div>
			{showUploadActivity && <ManagedUploadDialog onClose={() => setShowUploadActivity(false)} />}
			{atLocations && (
				<div>
					<p className="mb-2 text-sm text-gray-600">{t('myfiles.locationsHint')}</p>
					<ul className="grid grid-cols-1 gap-2 sm:grid-cols-2">
						{storages.map((candidate) => (
							<li key={candidate.id}>
								<button
									type="button"
									disabled={busy || !candidate.available}
									onClick={() => enterStorage(candidate.id)}
									aria-label={candidate.name}
									className="flex w-full items-center gap-3 rounded-xl border border-gray-200 bg-white px-3 py-2.5 text-left hover:bg-gray-50 focus-visible:ring-2 focus-visible:ring-blue-600 disabled:opacity-60"
								>
									<FolderIcon width={20} height={20} className="text-gray-400" />
									<span className="min-w-0 flex-1">
										<span className="block truncate text-sm font-medium text-gray-900">{candidate.name}</span>
										<span className="block truncate text-xs text-gray-500">
											{storageTypeLabel(candidate, t)}
											{candidate.readOnly ? ` · ${t('myfiles.readOnly')}` : ''}
											{candidate.available ? '' : ` · ${t('myfiles.providerUnavailable')}`}
										</span>
									</span>
								</button>
							</li>
						))}
					</ul>
				</div>
			)}
			{!atLocations && (
				<div
					className="relative rounded-xl"
					data-testid="myfiles-dropzone"
					onDragEnter={osDrop.onDragEnter}
					onDragOver={osDrop.onDragOver}
					onDragLeave={osDrop.onDragLeave}
					onDrop={(event) => void osDrop.onDrop(event)}
				>
					{osDrop.isDragOver && (
						<div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-xl border-2 border-dashed border-blue-500 bg-blue-50/70">
							<p className="text-sm font-medium text-blue-700">{t('myfiles.dropFilesHere')}</p>
						</div>
					)}
					<div className="mb-3 flex flex-wrap items-center gap-2">
						<input
							type="search"
							value={search}
							onChange={(event) => {
								clearSelection();
								if (event.target.value.trim() === '') directorySearch.clear();
								setSearch(event.target.value);
							}}
							aria-label={t('myfiles.search')}
							placeholder={t('myfiles.searchShort')}
							className="min-w-0 flex-1 rounded-md border border-gray-300 px-2 py-1.5 text-sm"
						/>
						<IconButton
							label={`${t('myfiles.sort')}: ${sortKeyLabel}`}
							onClick={openSortMenu}
							disabled={busy || loading}
							align="right"
							className="[--iconbtn-size:1.9rem]"
						>
							<SortIcon width={18} height={18} />
						</IconButton>
						<IconButton
							label={t(sortDir === 'asc' ? 'myfiles.sortAsc' : 'myfiles.sortDesc')}
							onClick={() => setSortDir((dir) => (dir === 'asc' ? 'desc' : 'asc'))}
							disabled={busy || loading}
							align="right"
							className="[--iconbtn-size:1.9rem]"
						>
							{sortDir === 'asc' ? <ArrowUpIcon width={18} height={18} /> : <ArrowDownIcon width={18} height={18} />}
						</IconButton>
						{sortMenu && (
							<Menu
								label={t('myfiles.sort')}
								items={sortItems()}
								position={sortMenu}
								returnFocus={sortMenu.from}
								onClose={() => setSortMenu(null)}
							/>
						)}
						{writable && (
							<>
								<input type="file" multiple ref={uploadRef} className="hidden" onChange={(event) => void upload(event.target.files)} />
								<input
									type="file"
									ref={folderUploadRef}
									className="hidden"
									// @ts-expect-error webkitdirectory is a de-facto standard missing from the DOM typings
									webkitdirectory=""
									onChange={(event) => void uploadFolder(event.target.files)}
								/>
								<MenuButton
									label={
										<span className="inline-flex items-center gap-1">
											<PlusIcon width={16} height={16} />
											{t('myfiles.new')}
										</span>
									}
									menuLabel={t('myfiles.new')}
									items={newItems()}
									disabled={busy || loading || !!activeUploadId}
								/>
							</>
						)}
					</div>

					<div
						role="toolbar"
						aria-label={t('myfiles.actions')}
						className="mb-3 flex flex-wrap items-center gap-2 rounded-xl border border-gray-200 bg-gray-50 px-3 py-2"
					>
						<label className="mr-1 flex cursor-pointer items-center gap-2 text-sm font-medium text-gray-700">
							<input
								type="checkbox"
								checked={allVisibleSelected}
								ref={(node) => {
									if (node) node.indeterminate = !allVisibleSelected && someVisibleSelected;
								}}
								disabled={busy || loading || flatEntries.length === 0}
								onChange={() => {
									if (allVisibleSelected) setSelected([]);
									else selectAllVisible();
								}}
								aria-label={t('myfiles.selectAll')}
								className="h-4 w-4 shrink-0 rounded border-gray-300"
							/>
							<span aria-live="polite">
								{selectedEntries.length > 0 ? t('myfiles.selectedCount', { count: selectedEntries.length }) : t('myfiles.selectAll')}
							</span>
						</label>
						{/* Checkbox selection only offers the multi-capable actions. Opening, previewing
							and renaming stay on the row (click / More menu), and the copy dialog itself
							offers the move switch. */}
						{selectedEntries.length > 0 && canShare && (
							<Button size="sm" disabled={busy || loading} onClick={() => shareTargets(selectedEntries)}>
								{t('myfiles.share')}
							</Button>
						)}
						{selectedEntries.length > 0 && writable && (
							<Button size="sm" disabled={busy || loading} onClick={() => setMoveCopy({ kind: 'copy', entries: selectedEntries })}>
								{t('myfiles.copy')}
							</Button>
						)}
						{selectedEntries.length > 0 && (
							<Button size="sm" disabled={busy || loading} onClick={() => bundleSelected()}>
								{t('myfiles.download')}
							</Button>
						)}
						{selectedEntries.length > 0 && writable && (
							<Button variant="danger" size="sm" disabled={busy || loading} onClick={() => confirmDeleteEntries(selectedEntries)}>
								{t('myfiles.delete')}
							</Button>
						)}
					</div>

					<div onContextMenu={onBackgroundContextMenu} onKeyDown={onListKeyDown}>
						<ul ref={listRef} aria-label={t('myfiles.title')} className="divide-y divide-gray-100">
							{path !== '' && (
								<TreeRow
									leading={<span className="h-4 w-4 shrink-0" aria-hidden="true" />}
									glyph={
										<button
											type="button"
											disabled={busy}
											onClick={goUp}
											title={t('myfiles.up')}
											aria-label={t('myfiles.up')}
											className="flex rounded-md hover:bg-gray-50 focus-visible:outline-2 focus-visible:outline-blue-500 disabled:opacity-50"
										>
											<TreeRowGlyph kind="directory" />
										</button>
									}
									body={
										<button
											type="button"
											disabled={busy}
											onClick={goUp}
											title={t('myfiles.up')}
											className="block w-full truncate text-left text-base font-semibold text-blue-700 hover:underline disabled:opacity-50"
										>
											..
										</button>
									}
								/>
							)}
							{flatTree.map((node) => renderTreeNode(node))}
						</ul>
					</div>
					{query ? (
						directorySearch.failed || (!loading && entries === null) ? (
							<div className="flex flex-wrap items-center gap-2 py-3 text-sm">
								<p role="status">{t('myfiles.searchFailed')}</p>
								<Button size="sm" onClick={() => (entries === null ? void reload(storageId, path) : directorySearch.retry())}>
									{t('myfiles.searchRetry')}
								</Button>
							</div>
						) : (
							<p role="status" className="py-3 text-sm text-gray-700">
								{directorySearch.entries
									? directorySearch.entries.length === 0
										? t('myfiles.searchEmpty')
										: t('myfiles.searchMatches', { count: directorySearch.entries.length })
									: t('myfiles.searching')}
							</p>
						)
					) : (
						<ListState
							loading={entries === null && loading}
							loadingLabel={t('common.loading')}
							empty={entries !== null && flatEntries.length === 0}
							emptyLabel={t('myfiles.empty')}
							cursor={cursor}
							onMore={(next) => load(storageId, path, next, false)}
							moreLabel={t('myfiles.loadMore')}
							loadingMore={loading}
							disabled={busy}
						/>
					)}
					{/* Current folder at a glance: counts and bytes of what is already on screen. */}
					{!query && !atLocations && entries !== null && entries.length > 0 && (
						<p className="mt-2 text-xs tabular-nums text-gray-500">
							{t('myfiles.summary', {
								items: entries.length,
								files: entries.filter((entry) => entry.kind === 'file').length,
								total: formatBytes(
									entries.reduce((sum, entry) => sum + (entry.size ?? 0), 0),
									locale,
									{ zero: t('size.zero'), bytes: t('size.bytes') },
								),
							})}
						</p>
					)}
				</div>
			)}

			{shareResult && (
				<div className="mt-4 rounded-xl border border-gray-200 p-3">
					<div className="mb-2 flex items-center justify-between">
						<p className="truncate text-sm font-medium text-gray-900">
							{t('myfiles.share')} · {shareResult.title}
						</p>
						<button type="button" onClick={() => setShareResult(null)} className="text-sm text-gray-500 hover:text-gray-800">
							{t('common.close')}
						</button>
					</div>
					<p className="mb-1 text-xs text-gray-500">{t('myfiles.shareCode')}</p>
					<div className="flex items-center gap-2">
						<code className="flex-1 rounded-md bg-gray-100 px-2 py-1.5 font-mono text-sm tracking-widest">{shareResult.code}</code>
						<Button
							size="sm"
							onClick={() => {
								void copyText(shareResult.code).then((ok) =>
									setMessage(ok ? { kind: 'ok', text: t('myfiles.copied') } : { kind: 'error', text: t('share.copyFailed') }),
								);
							}}
						>
							{t('myfiles.copyCode')}
						</Button>
					</div>
					<p className="mt-2 text-xs text-gray-500">{t('myfiles.shareNote')}</p>
				</div>
			)}

			{preview && (
				<Suspense fallback={null}>
					<FilePreviewModal
						key={preview.entry.path}
						csrfToken={csrfToken}
						storageId={storageId}
						entry={preview.entry}
						kind={preview.kind}
						gallery={gallery}
						onClose={() => setPreview(null)}
						onSaved={handlePreviewSaved}
						onSignedOut={onSignedOut}
					/>
				</Suspense>
			)}

			{menu && (
				<Menu
					label={menu.label}
					items={buildItems(menuTargets)}
					position={{ x: menu.x, y: menu.y }}
					returnFocus={menu.returnFocus}
					onClose={() => setMenu(null)}
				/>
			)}

			{shareDrag && <DragGhost ref={ghostRef} />}

			{naming && (
				<PromptDialog
					title={t(naming === 'folder' ? 'myfiles.newFolder' : 'myfiles.newFile')}
					label={t(naming === 'folder' ? 'myfiles.folderName' : 'myfiles.fileName')}
					initial={naming === 'file' ? t('myfiles.defaultFileName') : ''}
					confirmLabel={t('myfiles.create')}
					validate={nameProblem}
					onSubmit={(name) => void createEntry(naming, name)}
					onCancel={() => setNaming(null)}
				/>
			)}

			{renaming && (
				<PromptDialog
					title={t('myfiles.rename')}
					label={t(renaming.kind === 'directory' ? 'myfiles.folderName' : 'myfiles.fileName')}
					initial={renaming.name}
					confirmLabel={t('myfiles.rename')}
					validate={renameProblem}
					onSubmit={(name) => void runRename(name)}
					onCancel={() => setRenaming(null)}
				/>
			)}

			{pendingDelete && (
				<ConfirmDialog
					title={t('myfiles.delete')}
					message={
						pendingDelete.length === 1
							? t('myfiles.deleteConfirm', { name: pendingDelete[0].name })
							: t('myfiles.deleteConfirmMultiple', { count: pendingDelete.length })
					}
					confirmLabel={t('myfiles.delete')}
					cancelLabel={t('common.cancel')}
					danger
					busy={busy}
					onConfirm={runDelete}
					onCancel={() => setPendingDelete(null)}
				/>
			)}

			{moveCopy && (
				<MoveCopyDialog
					storageId={storageId}
					storages={storages}
					csrfToken={csrfToken}
					kind={moveCopy.kind}
					entries={moveCopy.entries}
					initialPath={path}
					busy={busy || transferActive}
					onClose={() => setMoveCopy(null)}
					onSubmit={({ destStorageId, destDir, name, overwrite, move }) => {
						void doMoveCopy(destStorageId, destDir, name, overwrite, move);
					}}
				/>
			)}
		</>
	);
}

// The modal presentation of the file manager. The owner app embeds <FileManager>
// directly as its main view instead.
export function FileManagerModal({ csrfToken, onClose, onSignedOut }: FileManagerModalProps) {
	const { t } = useI18n();
	return (
		<Dialog title={t('myfiles.title')} icon={<FolderIcon width={18} height={18} />} onClose={onClose}>
			<FileManager csrfToken={csrfToken} onSignedOut={onSignedOut} />
		</Dialog>
	);
}
