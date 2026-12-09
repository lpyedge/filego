import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import { filesApi } from '@/lib/files-api';
import { DirectoryPickerDialog } from '@/components/DirectoryPickerDialog';
import { SelectableDirRow, TreeStatusRow } from '@/components/ShareFileTree';
import { useI18n } from '@/i18n/I18nProvider';

export interface ServerDirPage {
	path: string;
	parent: string | null;
	entries: { name: string; path: string }[];
	truncated: boolean;
}

// Clickable tree of the server's own filesystem for picking a local provider root.
// Directories load lazily as they are expanded; clicking a name selects it and the
// footer confirms it into the form. Unavailable runtimes fall back to manual input.
export function LocalDirBrowser({
	initialPath,
	csrfToken,
	onPick,
	onClose,
}: {
	initialPath: string;
	csrfToken: string;
	onPick: (path: string) => void;
	onClose: () => void;
}) {
	const { t } = useI18n();
	const [open, setOpen] = useState<Record<string, boolean>>({});
	const [cache, setCache] = useState<Record<string, ServerDirPage>>({});
	const [pending, setPending] = useState<Record<string, boolean>>({});
	const [failed, setFailed] = useState(false);
	const [truncated, setTruncated] = useState(false);
	const [selected, setSelected] = useState(initialPath);
	const [newName, setNewName] = useState('');
	const [creating, setCreating] = useState(false);
	const [createFailed, setCreateFailed] = useState(false);
	const live = useRef(true);
	useEffect(() => {
		live.current = true;
		return () => {
			live.current = false;
		};
	}, []);

	const load = useCallback(async (key: string, path: string | undefined): Promise<void> => {
		setPending((current) => ({ ...current, [key]: true }));
		try {
			const listing = await filesApi.browseServerDir(path);
			if (!live.current) return;
			setCache((current) => ({ ...current, [key]: listing }));
			if (listing.truncated) setTruncated(true);
		} catch {
			if (!live.current) return;
			setFailed(true);
			setOpen((current) => {
				const next = { ...current };
				delete next[key];
				return next;
			});
		} finally {
			if (live.current) {
				setPending((current) => {
					const next = { ...current };
					delete next[key];
					return next;
				});
			}
		}
	}, []);

	useEffect(() => {
		let cancelled = false;
		void (async () => {
			const opens: Record<string, ServerDirPage> = {};
			const openKeys: Record<string, boolean> = {};
			const roots = await filesApi.browseServerDir(undefined).catch(() => null);
			if (cancelled) return;
			if (!roots) {
				setFailed(true);
				return;
			}
			opens[''] = roots;
			// Reveal an already-typed path: expand each ancestor level so the edit form's
			// current root is visible and one click away instead of a manual drill-down.
			if (initialPath !== '') {
				const isWin = /^[A-Za-z]:[\\/]/.test(initialPath);
				const top = isWin ? `${initialPath.slice(0, 2)}\\` : '/';
				if (roots.entries.some((entry) => entry.path === top)) {
					openKeys[top] = true;
					let current = top;
					for (const part of initialPath
						.replace(/^[A-Za-z]:[\\/]/, '')
						.split(/[\\/]+/)
						.filter(Boolean)) {
						const listing = await filesApi.browseServerDir(current).catch(() => null);
						if (cancelled) return;
						if (!listing) break;
						opens[current] = listing;
						const next = listing.entries.find((entry) => entry.name === part);
						if (!next) break;
						openKeys[next.path] = true;
						current = next.path;
					}
				}
			}
			if (cancelled) return;
			setCache((current) => ({ ...current, ...opens }));
			setOpen((current) => ({ ...current, ...openKeys }));
		})();
		return () => {
			cancelled = true;
		};
	}, [initialPath]);

	const toggle = (dirPath: string): void => {
		if (open[dirPath]) {
			setOpen((current) => ({ ...current, [dirPath]: false }));
			return;
		}
		setOpen((current) => ({ ...current, [dirPath]: true }));
		if (!cache[dirPath] && !pending[dirPath]) void load(dirPath, dirPath);
	};

	// Creates the named folder inside the selected directory so a clean empty folder
	// can be bound without touching a terminal, then selects it for confirmation.
	const createDir = async (): Promise<void> => {
		const name = newName.trim();
		if (selected === '' || name === '' || creating) return;
		setCreating(true);
		setCreateFailed(false);
		try {
			const created = await filesApi.mkdirServerDir(csrfToken, selected, name);
			setNewName('');
			await load(selected, selected);
			setSelected(created.path);
		} catch {
			setCreateFailed(true);
		} finally {
			setCreating(false);
		}
	};

	const renderTree = (key: string, depth: number): React.ReactNode => {
		const page = cache[key];
		if (pending[key] || !page) {
			return <TreeStatusRow depth={depth} text={t('common.loading')} />;
		}
		return (
			<>
				{page.entries.map((entry) => (
					<Fragment key={entry.path}>
						<SelectableDirRow
							depth={depth}
							name={entry.name}
							path={entry.path}
							selected={selected === entry.path}
							open={!!open[entry.path]}
							onSelect={() => setSelected(entry.path)}
							onToggle={() => toggle(entry.path)}
						/>
						{open[entry.path] && renderTree(entry.path, depth + 1)}
					</Fragment>
				))}
			</>
		);
	};

	return (
		<DirectoryPickerDialog
			title={t('myfiles.providerBrowseTitle')}
			onClose={onClose}
			tree={
				failed && !cache[''] ? (
					<p role="alert" className="py-6 text-center text-sm text-red-700">
						{t('myfiles.actionFailed')}
					</p>
				) : (
					<ul aria-label={t('myfiles.providerBrowseTitle')} className="divide-y divide-gray-100">
						{renderTree('', 0)}
					</ul>
				)
			}
			treeMaxHeightClass="max-h-[50vh]"
			belowTree={truncated ? <p className="mt-1 text-xs text-gray-500">{t('myfiles.localTreeTruncated')}</p> : undefined}
			newFolderValue={newName}
			onNewFolderChange={(value) => {
				setNewName(value);
				setCreateFailed(false);
			}}
			onCreateFolder={() => void createDir()}
			creating={creating}
			createDisabled={selected === '' || newName.trim() === ''}
			newFolderPlaceholder={t('myfiles.folderName')}
			newFolderAriaLabel={t('myfiles.folderName')}
			createLabel={t('myfiles.create')}
			createError={
				createFailed ? (
					<p role="alert" className="mt-1 text-xs text-red-700">
						{t('myfiles.actionFailed')}
					</p>
				) : undefined
			}
			footerStatus={selected === '' ? t('myfiles.providerBrowseNone') : selected}
			footerStatusTitle={selected}
			cancelLabel={t('common.cancel')}
			confirmLabel={t('myfiles.providerUseDir')}
			confirmDisabled={selected === ''}
			onConfirm={() => onPick(selected)}
		/>
	);
}

/** The folder names an R2 key prefix may be made of: one path segment, nothing that escapes or splits it. */
// eslint-disable-next-line no-control-regex
const FOLDER_NAME = /^[^/\\\u0000-\u001f]{1,200}$/;

// Clickable tree of the folders (key prefixes) of one extra R2 bucket, for picking a provider's folder instead of
// typing it. The first row is the whole bucket. Prefixes only exist while something is stored under them, so a new
// folder is just a name appended to the selected one: it becomes real when the first file is written there.
export function R2DirBrowser({
	binding,
	initialPath,
	onPick,
	onClose,
}: {
	binding: string;
	initialPath: string;
	onPick: (path: string) => void;
	onClose: () => void;
}) {
	const { t } = useI18n();
	const [open, setOpen] = useState<Record<string, boolean>>({});
	const [cache, setCache] = useState<Record<string, ServerDirPage>>({});
	const [pending, setPending] = useState<Record<string, boolean>>({});
	const [failed, setFailed] = useState(false);
	const [selected, setSelected] = useState(initialPath);
	const [newName, setNewName] = useState('');
	const [nameError, setNameError] = useState(false);
	const live = useRef(true);
	useEffect(() => {
		live.current = true;
		return () => {
			live.current = false;
		};
	}, []);

	const load = useCallback(
		async (prefix: string): Promise<ServerDirPage | null> => {
			setPending((current) => ({ ...current, [prefix]: true }));
			try {
				const page = await filesApi.browseR2Tree(binding, prefix);
				if (live.current) setCache((current) => ({ ...current, [prefix]: page }));
				return page;
			} catch {
				if (live.current) setFailed(true);
				return null;
			} finally {
				if (live.current) {
					setPending((current) => {
						const next = { ...current };
						delete next[prefix];
						return next;
					});
				}
			}
		},
		[binding],
	);

	// Show the bucket's top level, and open every level down to the folder that is already chosen
	useEffect(() => {
		let cancelled = false;
		void (async () => {
			const opened: Record<string, boolean> = {};
			let prefix = '';
			if ((await load('')) === null) return;
			for (const part of initialPath.split('/').filter(Boolean)) {
				prefix = `${prefix}${part}/`;
				opened[prefix] = true;
				if (cancelled || (await load(prefix)) === null) break;
			}
			if (!cancelled) setOpen(opened);
		})();
		return () => {
			cancelled = true;
		};
	}, [initialPath, load]);

	const toggle = (prefix: string): void => {
		setOpen((current) => ({ ...current, [prefix]: !current[prefix] }));
		if (!open[prefix] && !cache[prefix] && !pending[prefix]) void load(prefix);
	};

	const addFolder = (): void => {
		const name = newName.trim();
		if (!FOLDER_NAME.test(name) || name === '.' || name === '..') {
			setNameError(true);
			return;
		}
		const folder = `${selected}${name}/`;
		setCache((current) => {
			const page = current[selected] ?? { path: selected, parent: null, entries: [], truncated: false };
			if (page.entries.some((entry) => entry.path === folder)) return current;
			return {
				...current,
				[selected]: { ...page, entries: [...page.entries, { name, path: folder }].sort((a, b) => a.name.localeCompare(b.name)) },
			};
		});
		setCache((current) =>
			current[folder] ? current : { ...current, [folder]: { path: folder, parent: selected, entries: [], truncated: false } },
		);
		setOpen((current) => ({ ...current, [selected]: true }));
		setSelected(folder);
		setNewName('');
		setNameError(false);
	};

	const renderTree = (prefix: string, depth: number): React.ReactNode => {
		const page = cache[prefix];
		if (pending[prefix] || !page) return <TreeStatusRow depth={depth} text={t('common.loading')} />;
		return (
			<>
				{page.entries.map((entry) => (
					<Fragment key={entry.path}>
						<SelectableDirRow
							depth={depth}
							name={entry.name}
							path={entry.path}
							selected={selected === entry.path}
							open={!!open[entry.path]}
							onSelect={() => setSelected(entry.path)}
							onToggle={() => toggle(entry.path)}
						/>
						{open[entry.path] && renderTree(entry.path, depth + 1)}
					</Fragment>
				))}
			</>
		);
	};

	return (
		<DirectoryPickerDialog
			title={t('myfiles.providerR2PickTitle')}
			onClose={onClose}
			tree={
				failed && !cache[''] ? (
					<p role="alert" className="py-6 text-center text-sm text-red-700">
						{t('myfiles.actionFailed')}
					</p>
				) : (
					<ul aria-label={t('myfiles.providerR2PickTitle')} className="divide-y divide-gray-100">
						<SelectableDirRow
							depth={0}
							name={t('myfiles.providerR2WholeBucket')}
							path=""
							selected={selected === ''}
							open
							onSelect={() => setSelected('')}
							onToggle={() => undefined}
						/>
						{renderTree('', 1)}
					</ul>
				)
			}
			treeMaxHeightClass="max-h-[50vh]"
			belowTree={
				(cache['']?.truncated ?? false) ? <p className="mt-1 text-xs text-gray-500">{t('myfiles.localTreeTruncated')}</p> : undefined
			}
			newFolderValue={newName}
			onNewFolderChange={(value) => {
				setNewName(value);
				setNameError(false);
			}}
			onCreateFolder={addFolder}
			creating={false}
			createDisabled={newName.trim() === ''}
			newFolderPlaceholder={t('myfiles.folderName')}
			newFolderAriaLabel={t('myfiles.folderName')}
			createLabel={t('myfiles.create')}
			createError={
				nameError ? (
					<p role="alert" className="mt-1 text-xs text-red-700">
						{t('myfiles.providerR2FolderNameInvalid')}
					</p>
				) : undefined
			}
			footerStatus={selected === '' ? t('myfiles.providerR2WholeBucket') : selected}
			footerStatusTitle={selected}
			cancelLabel={t('common.cancel')}
			confirmLabel={t('myfiles.providerUseDir')}
			onConfirm={() => onPick(selected)}
		/>
	);
}
