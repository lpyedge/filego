import { useCallback, useEffect, useRef, useState, Fragment, type ReactNode } from 'react';
import { DirectoryPickerDialog } from '@/components/DirectoryPickerDialog';
import { Breadcrumbs, crumbPath as joinCrumb } from '@/components/Breadcrumbs';
import { HomeIcon } from '@/components/Icons';
import { SelectableDirRow, TreeRow, TreeStatusRow } from '@/components/ShareFileTree';
import { FilesRequestError, filesApi, type FileEntry, type StorageInfo } from '@/lib/files-api';
import { storageTypeLabel } from '@/lib/storage-label';
import { useI18n } from '@/i18n/I18nProvider';

function joinTarget(directory: string, name: string): string {
	return directory === '' ? name : `${directory}/${name}`;
}

interface DirNode {
	name: string;
	path: string;
}

export interface MoveCopySelection {
	destStorageId: string;
	destDir: string;
	/** Renamed entry name; only set when exactly one entry is moved or copied. */
	name: string | null;
	overwrite: boolean;
	/** Ticked "move" box: delete the sources after copying. Unticked means a plain copy. */
	move: boolean;
}

/**
 * One destination picker for copy and move: a lazily loaded storage tree with
 * an inline new-folder action, an optional rename field for single entries, a
 * force-overwrite checkbox that defaults off (unticked conflicts auto-rename with a
 * _1, _2, ... suffix instead of failing or clobbering), and a move box that turns
 * the same destination choice into a move by deleting the sources afterwards.
 */
export function MoveCopyDialog({
	storageId,
	storages,
	csrfToken,
	kind,
	entries,
	initialPath,
	busy,
	onSubmit,
	onClose,
}: {
	/** The storage the entries live on; the destination may be a different one. */
	storageId: string;
	/** Every configured provider, shown by name at the tree root. */
	storages: StorageInfo[];
	csrfToken: string;
	kind: 'move' | 'copy';
	entries: FileEntry[];
	initialPath: string;
	busy: boolean;
	onSubmit: (selection: MoveCopySelection) => void;
	onClose: () => void;
}) {
	const { t } = useI18n();
	const single = entries.length === 1 ? entries[0] : null;
	// null is the providers root: every mount is listed by name, and picking one
	// enters its own tree. Cross-provider destinations copy through the client.
	const [destStorageId, setDestStorageId] = useState<string | null>(storageId);
	const [dest, setDest] = useState(initialPath);
	const [name, setName] = useState(single?.name ?? '');
	const [overwrite, setOverwrite] = useState(false);
	// The entry button always says Copy: ticking this turns the confirmed run into a move.
	const [isMove, setIsMove] = useState(kind === 'move');
	const [open, setOpen] = useState<Record<string, boolean>>({});
	const [children, setChildren] = useState<Record<string, DirNode[]>>({});
	const [cursors, setCursors] = useState<Record<string, string | null>>({});
	const [pending, setPending] = useState<Record<string, boolean>>({});
	const [failed, setFailed] = useState(false);
	const [newFolder, setNewFolder] = useState('');
	const [creating, setCreating] = useState(false);
	const [mkdirFailed, setMkdirFailed] = useState(false);
	const live = useRef(true);
	useEffect(() => {
		live.current = true;
		return () => {
			live.current = false;
		};
	}, []);

	const load = useCallback(
		async (dirPath: string): Promise<void> => {
			if (destStorageId === null) return;
			setPending((current) => ({ ...current, [dirPath]: true }));
			try {
				const page = await filesApi.list(destStorageId, dirPath);
				if (!live.current) return;
				setChildren((current) => ({ ...current, [dirPath]: page.entries.filter((entry) => entry.kind === 'directory') }));
				setCursors((current) => ({ ...current, [dirPath]: page.cursor }));
				setFailed(false);
			} catch {
				if (live.current) setFailed(true);
			} finally {
				if (live.current) {
					setPending((current) => {
						const next = { ...current };
						delete next[dirPath];
						return next;
					});
				}
			}
		},
		[destStorageId],
	);

	const enterStorage = useCallback((id: string | null) => {
		setDestStorageId(id);
		setDest('');
		setOpen({});
		setChildren({});
		setCursors({});
		setPending({});
		setFailed(false);
	}, []);

	const loadMore = useCallback(
		async (dirPath: string): Promise<void> => {
			const cursor = cursors[dirPath];
			if (!cursor || pending[dirPath] || destStorageId === null) return;
			setPending((current) => ({ ...current, [dirPath]: true }));
			try {
				const page = await filesApi.list(destStorageId, dirPath, cursor);
				if (!live.current) return;
				setChildren((current) => ({
					...current,
					[dirPath]: [...(current[dirPath] ?? []), ...page.entries.filter((entry) => entry.kind === 'directory')],
				}));
				setCursors((current) => ({ ...current, [dirPath]: page.cursor }));
			} catch {
				if (live.current) setFailed(true);
			} finally {
				if (live.current) {
					setPending((current) => {
						const next = { ...current };
						delete next[dirPath];
						return next;
					});
				}
			}
		},
		[destStorageId, cursors, pending],
	);

	const toggle = useCallback(
		(dirPath: string): void => {
			setOpen((current) => {
				const next = { ...current, [dirPath]: !current[dirPath] };
				if (next[dirPath] && children[dirPath] === undefined && !pending[dirPath]) void load(dirPath);
				return next;
			});
		},
		[children, pending, load],
	);

	// Opens every ancestor of a path and loads the missing levels, so jumping to a
	// breadcrumb or revealing the initial folder always shows its context in the tree.
	const reveal = useCallback(
		async (dirPath: string): Promise<void> => {
			const parts = dirPath === '' ? [] : dirPath.split('/');
			let current = '';
			for (const part of parts) {
				current = current === '' ? part : `${current}/${part}`;
				setOpen((previous) => ({ ...previous, [current]: true }));
				await load(current);
			}
		},
		[load],
	);

	// Reveal the current folder on open so the default destination is visible, not hidden.
	// Only the source storage gets the initial-path reveal; other mounts start at their root.
	useEffect(() => {
		let cancelled = false;
		void (async () => {
			await load('');
			if (cancelled || initialPath === '' || destStorageId !== storageId) return;
			await reveal(initialPath);
		})();
		return () => {
			cancelled = true;
		};
		// The dialog mounts fresh for every move/copy; inputs never change under it.
	}, [initialPath, load, reveal]);

	const segments = dest === '' ? [] : dest.split('/');

	const destStorageName = storages.find((candidate) => candidate.id === destStorageId)?.name ?? destStorageId ?? '';

	const createFolder = async (): Promise<void> => {
		const trimmed = newFolder.trim().replace(/^\/+|\/+$/g, '');
		if (trimmed === '' || creating || destStorageId === null) return;
		// Only the leaf segment may be new; the parent must already exist and be listed.
		if (trimmed.includes('/')) return;
		setCreating(true);
		setMkdirFailed(false);
		try {
			await filesApi.mkdir(csrfToken, destStorageId, joinTarget(dest, trimmed));
			const created = joinTarget(dest, trimmed);
			setNewFolder('');
			await load(dest);
			setOpen((current) => ({ ...current, [created]: false }));
			setDest(created);
		} catch (error) {
			if (!(error instanceof FilesRequestError && error.status === 409)) setMkdirFailed(true);
			else {
				// A same-named folder is already there: bind it instead of failing.
				setNewFolder('');
				setDest(joinTarget(dest, trimmed));
			}
		} finally {
			setCreating(false);
		}
	};

	const renderTree = (key: string, depth: number): ReactNode => {
		const nodes = children[key];
		if (pending[key] || !nodes) {
			return <TreeStatusRow depth={depth} text={t('common.loading')} />;
		}
		return (
			<>
				{nodes.map((entry) => (
					<Fragment key={entry.path}>
						<SelectableDirRow
							depth={depth}
							name={entry.name}
							path={entry.path}
							selected={dest === entry.path}
							open={!!open[entry.path]}
							onSelect={() => setDest(entry.path)}
							onToggle={() => toggle(entry.path)}
						/>
						{open[entry.path] && renderTree(entry.path, depth + 1)}
						{open[entry.path] && cursors[entry.path] && (
							<TreeRow
								depth={depth + 1}
								body={
									<button
										type="button"
										onClick={() => void loadMore(entry.path)}
										disabled={!!pending[entry.path]}
										className="text-xs text-blue-700 hover:underline disabled:text-gray-400"
									>
										{t('myfiles.loadMore')}
									</button>
								}
							/>
						)}
					</Fragment>
				))}
			</>
		);
	};

	return (
		<DirectoryPickerDialog
			title={
				single
					? t(isMove ? 'myfiles.move' : 'myfiles.copy')
					: isMove
						? t('myfiles.moveItems', { count: entries.length })
						: t('myfiles.copyItems', { count: entries.length })
			}
			onClose={onClose}
			breadcrumb={
				<Breadcrumbs
					label={t('myfiles.destinationFolder')}
					className="mb-2 flex min-w-0 flex-wrap items-center gap-1 text-sm"
					truncate
					home={
						<>
							<button
								type="button"
								data-testid="movecopy-root"
								onClick={() => {
									enterStorage(null);
								}}
								title={t('myfiles.root')}
								aria-label={t('myfiles.root')}
								className={`inline-flex items-center gap-0.5 ${destStorageId === null && dest === '' ? 'font-semibold text-blue-700' : 'text-blue-700 hover:underline'}`}
							>
								<HomeIcon className="h-4 w-4" />
								<span aria-hidden="true">/</span>
							</button>
							{destStorageId !== null && (
								<button
									type="button"
									onClick={() => {
										setDest('');
									}}
									className={dest === '' ? 'font-semibold text-blue-700' : 'text-blue-700 hover:underline'}
								>
									{destStorageName}
								</button>
							)}
						</>
					}
					items={
						destStorageId !== null
							? segments.map((segment, index) => {
									const target = joinCrumb(segments, index);
									return {
										key: target,
										label: segment,
										current: dest === target,
										onPress: () => {
											setDest(target);
											void reveal(target);
										},
									};
								})
							: []
					}
				/>
			}
			tree={
				destStorageId === null ? (
					<ul aria-label={t('myfiles.destinationFolder')} data-testid="movecopy-providers" className="divide-y divide-gray-100">
						{storages.map((candidate) => (
							<li key={candidate.id}>
								<button
									type="button"
									disabled={!candidate.available}
									onClick={() => enterStorage(candidate.id)}
									className="flex w-full items-center justify-between gap-2 px-2 py-2 text-left text-sm text-gray-900 hover:bg-gray-50 disabled:opacity-60"
								>
									<span className="min-w-0 truncate font-medium">{candidate.name}</span>
									<span className="shrink-0 text-xs text-gray-500">
										{storageTypeLabel(candidate, t)}
										{candidate.readOnly ? ` · ${t('myfiles.readOnly')}` : ''}
										{candidate.available ? '' : ` · ${t('myfiles.providerUnavailable')}`}
									</span>
								</button>
							</li>
						))}
					</ul>
				) : failed && !children[''] ? (
					<p role="alert" className="py-6 text-center text-sm text-red-700">
						{t('myfiles.actionFailed')}
					</p>
				) : (
					<ul aria-label={t('myfiles.destinationFolder')} className="divide-y divide-gray-100">
						{renderTree('', 0)}
						{cursors[''] && (
							<li className="px-2 py-2">
								<button
									type="button"
									onClick={() => void loadMore('')}
									disabled={!!pending['']}
									className="text-xs text-blue-700 hover:underline disabled:text-gray-400"
								>
									{t('myfiles.loadMore')}
								</button>
							</li>
						)}
					</ul>
				)
			}
			extra={
				single ? (
					<label className="mt-3 block text-xs font-medium text-gray-700">
						{t('myfiles.name')}
						<input
							value={name}
							onChange={(event) => setName(event.target.value)}
							className="mt-1 w-full rounded-md border border-gray-300 px-2 py-1.5 text-sm"
						/>
					</label>
				) : undefined
			}
			newFolderValue={newFolder}
			onNewFolderChange={(value) => {
				setNewFolder(value);
				setMkdirFailed(false);
			}}
			onCreateFolder={() => void createFolder()}
			creating={creating}
			createDisabled={destStorageId === null || newFolder.trim() === ''}
			newFolderPlaceholder={t('myfiles.folderName')}
			newFolderAriaLabel={t('myfiles.folderName')}
			createLabel={t('myfiles.create')}
			newFolderAfter={
				<div className="space-y-1">
					<label className="flex items-center gap-1 text-xs text-gray-600">
						<input
							type="checkbox"
							checked={overwrite}
							onChange={(event) => setOverwrite(event.target.checked)}
							className="h-4 w-4 rounded border-gray-300"
						/>
						{t('myfiles.overwriteExisting')}
					</label>
					<label className="flex items-center gap-1 text-xs text-gray-600">
						<input
							type="checkbox"
							checked={isMove}
							onChange={(event) => setIsMove(event.target.checked)}
							className="h-4 w-4 rounded border-gray-300"
						/>
						{t('myfiles.moveDeleteSource')}
					</label>
				</div>
			}
			createError={
				mkdirFailed ? (
					<p role="alert" className="mt-1 text-xs text-red-700">
						{t('myfiles.actionFailed')}
					</p>
				) : undefined
			}
			footerStatus={
				<>
					{t('myfiles.destinationFolder')}: {destStorageId === null ? '/' : `${destStorageName}/${dest}`}
				</>
			}
			footerStatusTitle={destStorageId === null ? '/' : `${destStorageName}/${dest}`}
			cancelLabel={t('common.cancel')}
			confirmLabel={t(isMove ? 'myfiles.move' : 'myfiles.copy')}
			confirmDisabled={destStorageId === null || (single ? name.trim() === '' : false)}
			busy={busy}
			onConfirm={() =>
				destStorageId !== null && onSubmit({ destStorageId, destDir: dest, name: single ? name.trim() : null, overwrite, move: isMove })
			}
		/>
	);
}
