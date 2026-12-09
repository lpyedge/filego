import { useCallback, useEffect, useRef, useState, Fragment } from 'react';
import { filesApi, rcApi, FilesRequestError, type RcStatus, type StorageInfo } from '@/lib/files-api';
import { RcloneExtensionPanel } from './storage/RcloneExtensionPanel';
import { RcloneWizardDialog } from './storage/RcloneWizardDialog';
import { RcloneEditDialog } from './storage/RcloneEditDialog';
import { IconButton } from '@/components/IconButton';
import { Dialog } from '@/components/Dialog';
import { DirectoryPickerDialog } from '@/components/DirectoryPickerDialog';
import { EditIcon, RefreshIcon, SettingsIcon, TrashIcon } from '@/components/Icons';
import { HelpTip } from '@/components/HelpTip';
import { Toast } from '@/components/Toast';
import { SelectableDirRow, TreeStatusRow } from '@/components/ShareFileTree';
import { Button, SplitButton, fieldInputClass, fieldLabelClass } from '@/components/ui';
import { useI18n } from '@/i18n/I18nProvider';

interface ProviderProbe {
	state: 'idle' | 'testing' | 'ok' | 'failed';
	entries?: number;
	latencyMs?: number;
	code?: string;
}

const TYPE_BADGE: Record<string, string> = {
	local: 'bg-amber-100 text-amber-900',
	r2: 'bg-orange-100 text-orange-900',
	s3: 'bg-sky-100 text-sky-900',
	webdav: 'bg-violet-100 text-violet-900',
	rclone: 'bg-emerald-100 text-emerald-900',
	'rclone-rc': 'bg-emerald-100 text-emerald-900',
};

const RCLONE_DOWN_BADGE = 'bg-red-100 text-red-900';

function FieldLabel({ text, help }: { text: string; help: string }) {
	const { t } = useI18n();
	return (
		<span className="mb-0.5 block">
			{text}
			<HelpTip label={t('myfiles.helpLabel', { field: text })} text={help} />
		</span>
	);
}

/**
 * The configured file providers (My Files mounts). Definitions are Owner-managed here;
 * credentials are typed inline (sealed server-side, inline wins over deployment variables),
 * and OAuth refresh tokens stay sealed — the browser only carries what the operator pastes
 * in, or copies out through explicit export/reveal actions.
 */
export function StorageProvidersPanel({
	csrfToken,
	storages,
	runtime,
	onChanged,
}: {
	csrfToken: string;
	storages: StorageInfo[];
	/** Workers has no local filesystem: the local provider type is not offered there. */
	runtime: 'node' | 'worker';
	onChanged: () => Promise<void> | void;
}) {
	const { t } = useI18n();
	const [probes, setProbes] = useState<Record<string, ProviderProbe>>({});
	const [editing, setEditing] = useState<{ id: string } | { id: null } | null>(null);
	const [rcloneEditing, setRcloneEditing] = useState<{ storage: StorageInfo; revision?: number } | null>(null);
	const [formError, setFormError] = useState<string | null>(null);
	const [pendingDelete, setPendingDelete] = useState<string | null>(null);

	const openEdit = (storage: StorageInfo) => {
		setFormError(null);
		if (storage.type === 'rclone-rc') {
			// Revision guards concurrent edits; missing revision still allows save.
			void filesApi
				.getProvider(storage.id)
				.then(({ revision }) => setRcloneEditing({ storage, revision }))
				.catch(() => setRcloneEditing({ storage }));
			return;
		}
		setEditing({ id: storage.id });
	};

	// Rclone gateway state: Connect storage is only usable when installed + enabled.
	const [rcStatus, setRcStatus] = useState<RcStatus | undefined>(undefined);
	const [showRcloneWizard, setShowRcloneWizard] = useState(false);
	const [showRcloneSettings, setShowRcloneSettings] = useState(false);
	// Refresh gateway availability after installs, enables and provider changes:
	// the parent hands a new storages array on every reload, so track the array
	// itself instead of its length (length alone misses enable/disable, which
	// add no provider but flip readiness and would leave Connect rclone stale).
	useEffect(() => {
		if (runtime !== 'node') return;
		let live = true;
		void rcApi
			.status()
			.then((s) => {
				if (live) setRcStatus(s);
			})
			.catch(() => undefined);
		return () => {
			live = false;
		};
	}, [runtime, storages]);
	const rcloneReady = runtime === 'node' && !!rcStatus?.enabled;
	const rcloneHint = runtime !== 'node' ? t('myfiles.rcloneUnsupported') : rcloneReady ? '' : t('myfiles.rcloneNeedEnable');

	const test = async (storage: StorageInfo) => {
		setProbes((current) => ({ ...current, [storage.id]: { state: 'testing' } }));
		try {
			const result = await filesApi.testStorage(csrfToken, storage.id);
			setProbes((current) => ({
				...current,
				[storage.id]: { state: 'ok', entries: result.entries, latencyMs: result.latencyMs },
			}));
		} catch (error) {
			setProbes((current) => ({
				...current,
				[storage.id]: {
					state: 'failed',
					code: error instanceof FilesRequestError ? error.code : 'INTERNAL_ERROR',
				},
			}));
		}
	};

	const remove = async (storage: StorageInfo) => {
		if (pendingDelete !== storage.id) {
			setPendingDelete(storage.id);
			return;
		}
		setPendingDelete(null);
		await filesApi.deleteProvider(csrfToken, storage.id);
		await onChanged();
	};

	const connectRclone = () => {
		setFormError(null);
		setShowRcloneWizard(true);
	};

	return (
		<section aria-label={t('myfiles.providers')}>
			<div className="mt-3 flex flex-wrap items-center gap-2">
				<p className="text-sm font-medium text-gray-800">{t('myfiles.providerListTitle')}</p>
				<span className="ml-auto flex gap-2">
					{runtime === 'node' && (
						<SplitButton
							label={t('myfiles.providerAddRclone')}
							onMain={connectRclone}
							mainDisabled={!rcloneReady}
							mainTitle={!rcloneReady ? rcloneHint : undefined}
							sideLabel={t('myfiles.rcloneSettings')}
							sideIcon={<SettingsIcon width={16} height={16} />}
							onSide={() => setShowRcloneSettings(true)}
						/>
					)}
					<Button
						size="sm"
						onClick={() => {
							setEditing({ id: null });
							setFormError(null);
						}}
					>
						{t('myfiles.providerAdd')}
					</Button>
				</span>
			</div>
			{showRcloneSettings && runtime === 'node' && (
				<Dialog title={t('myfiles.rcloneSettings')} onClose={() => setShowRcloneSettings(false)}>
					<RcloneExtensionPanel csrfToken={csrfToken} onChanged={onChanged} />
				</Dialog>
			)}
			{showRcloneWizard && (
				<RcloneWizardDialog
					csrfToken={csrfToken}
					onClose={() => setShowRcloneWizard(false)}
					onChanged={async () => {
						setShowRcloneWizard(false);
						await onChanged();
						// Refresh gateway availability after a new mount.
						try {
							setRcStatus(await rcApi.status());
						} catch {
							/* keep previous status */
						}
					}}
				/>
			)}
			{editing && (
				<Dialog
					title={editing.id === null ? t('myfiles.providerFormTitle') : t('myfiles.providerFormTitleEdit', { id: editing.id })}
					onClose={() => setEditing(null)}
				>
					<ProviderForm
						csrfToken={csrfToken}
						editingId={editing.id}
						runtime={runtime}
						onDone={async () => {
							setEditing(null);
							await onChanged();
						}}
						onCancel={() => setEditing(null)}
						onError={setFormError}
					/>
				</Dialog>
			)}
			{rcloneEditing && (
				<RcloneEditDialog
					csrfToken={csrfToken}
					storage={rcloneEditing.storage}
					revision={rcloneEditing.revision}
					onDone={async () => {
						setRcloneEditing(null);
						await onChanged();
					}}
					onCancel={() => setRcloneEditing(null)}
					onError={setFormError}
				/>
			)}
			{formError && <Toast kind="error" text={formError} onClose={() => setFormError(null)} position="top" />}
			<ul className="mt-2 space-y-2">
				{storages.map((storage) => {
					const probe = probes[storage.id] ?? { state: 'idle' as const };
					const isRclone = storage.type === 'rclone-rc';
					const rcloneDown = isRclone && !rcloneReady;
					const badge = rcloneDown ? RCLONE_DOWN_BADGE : (TYPE_BADGE[storage.type] ?? 'bg-gray-200 text-gray-800');
					// Rclone mounts show the backend; when the gateway is down they get a
					// distinct badge and only Delete stays enabled.
					return (
						<li key={storage.id} className="rounded-lg border border-gray-200 bg-white px-3 py-2">
							<div className="flex flex-wrap items-center gap-2">
								<span className={`rounded px-1.5 py-0.5 text-xs font-medium ${badge}`}>
									{isRclone
										? rcloneDown
											? `rclone/${storage.remote ?? '?'} · ${t('myfiles.providerUnavailable')}`
											: `rclone/${storage.remote ?? '?'}`
										: storage.type === 'r2' && runtime === 'node'
											? t('myfiles.providerType.local')
											: t(`myfiles.providerType.${storage.type}` as 'myfiles.providerType.local')}
								</span>
								<span className="text-sm font-medium text-gray-900">{storage.name}</span>
								<span className="text-xs text-gray-500">
									{storage.readOnly ? t('myfiles.readOnly') : t('myfiles.writable')}
									{storage.available ? '' : ` · ${t('myfiles.providerUnavailable')}`}
								</span>
								<span className="ml-auto flex items-center gap-1">
									<IconButton
										label={
											probe.state === 'testing'
												? t('myfiles.providerTesting')
												: rcloneDown
													? rcloneHint || t('myfiles.rcloneNotInstalled')
													: t('myfiles.providerTest')
										}
										onClick={() => void test(storage)}
										disabled={!storage.available || probe.state === 'testing' || rcloneDown}
										align="right"
										className="[--iconbtn-size:1.75rem]"
									>
										<RefreshIcon />
									</IconButton>
									<IconButton
										label={rcloneDown ? rcloneHint || t('myfiles.rcloneNotInstalled') : t('myfiles.providerEdit')}
										onClick={() => openEdit(storage)}
										disabled={rcloneDown}
										align="right"
										className="[--iconbtn-size:1.75rem]"
									>
										<EditIcon />
									</IconButton>
									<IconButton
										label={pendingDelete === storage.id ? t('myfiles.providerConfirmDelete') : t('myfiles.providerDelete')}
										onClick={() => void remove(storage).catch(() => setFormError(t('myfiles.actionFailed')))}
										align="right"
										className="[--iconbtn-size:1.75rem]"
									>
										<TrashIcon width={20} height={20} className="text-red-600" />
									</IconButton>
								</span>
							</div>
							{pendingDelete === storage.id && <p className="mt-1 text-xs text-amber-700">{t('myfiles.providerDeleteWarning')}</p>}
							<p className="mt-1 text-xs text-gray-600">
								{storage.type === 'local'
									? t('myfiles.providerMountLocal')
									: storage.remote
										? t('myfiles.providerRemote', { remote: storage.remote })
										: t('myfiles.providerMountRoot', { root: storage.root === '' ? '/' : storage.root })}
								{storage.hasCredentials ? ` · ${t('myfiles.providerCredsSet')}` : ''}
								{probe.state === 'ok'
									? ` · ${t('myfiles.providerOk', { entries: String(probe.entries ?? 0), latency: String(probe.latencyMs ?? 0) })}`
									: ''}
								{probe.state === 'failed' ? ` · ${probe.code ?? 'STORAGE_UNAVAILABLE'}` : ''}
							</p>
						</li>
					);
				})}
			</ul>
			<p className="mt-2 text-xs text-gray-500">{t('myfiles.providerSetupHint')}</p>
		</section>
	);
}

type AccessChoice = 'ro' | 'rw';

/** One form for adding and editing: the id doubles as the name; auth lives in its own required section, extras live in Advanced. */
interface ServerDirPage {
	path: string;
	parent: string | null;
	entries: { name: string; path: string }[];
	truncated: boolean;
}

// Clickable tree of the server's own filesystem for picking a local provider root.
// Directories load lazily as they are expanded; clicking a name selects it and the
// footer confirms it into the form. Unavailable runtimes fall back to manual input.
function LocalDirBrowser({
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

function ProviderForm({
	csrfToken,
	editingId,
	runtime,
	onDone,
	onCancel,
	onError,
}: {
	csrfToken: string;
	editingId: string | null;
	/** Workers has no local filesystem: the local provider type is not offered there. */
	runtime: 'node' | 'worker';
	onDone: () => Promise<void>;
	onCancel: () => void;
	onError: (message: string | null) => void;
}) {
	const { t } = useI18n();
	const [type, setType] = useState(runtime === 'node' ? 'local' : 'r2');
	const [revision, setRevision] = useState<number | undefined>();
	const [fields, setFields] = useState<Record<string, string>>({});
	const [secrets, setSecrets] = useState<Record<string, string>>({});
	const [credSet, setCredSet] = useState<string[]>([]);
	const [access, setAccess] = useState<AccessChoice>('ro');
	const [accessTouched, setAccessTouched] = useState(false);
	const [pathStyle, setPathStyle] = useState<'auto' | 'path' | 'virtual'>('auto');
	const [originalFields, setOriginalFields] = useState<Record<string, string>>({});
	const [originalPathStyle, setOriginalPathStyle] = useState<'auto' | 'path' | 'virtual'>('auto');

	const [caps, setCaps] = useState({ rangeRead: true, nativeCopy: false, nativeMove: false });

	const [loaded, setLoaded] = useState(editingId === null);
	const [busy, setBusy] = useState(false);
	const [browseOpen, setBrowseOpen] = useState(false);
	// Extra R2 buckets bound to the Worker (found by type); empty on Node and when none is bound
	const [r2Buckets, setR2Buckets] = useState<string[]>([]);

	useEffect(() => {
		if (runtime !== 'worker') return;
		let live = true;
		void filesApi
			.listR2Buckets()
			.then((bindings) => live && setR2Buckets(bindings))
			.catch(() => undefined);
		return () => {
			live = false;
		};
	}, [runtime]);

	useEffect(() => {
		if (editingId === null) return;
		let live = true;
		void filesApi
			.getProvider(editingId)
			.then(({ storage, definition, revision }) => {
				setRevision(revision);
				if (!live) return;
				const def = (definition ?? {}) as Record<string, unknown>;
				setType(typeof def.type === 'string' ? def.type : storage.type);
				const next: Record<string, string> = {};
				if (typeof storage.name === 'string' && storage.name !== '') next.name = storage.name;
				for (const key of ['endpoint', 'region', 'bucket', 'root', 'binding'] as const) {
					if (typeof def[key] === 'string') next[key] = def[key] as string;
				}
				setFields(next);
				setOriginalFields(next);
				const style = typeof def.pathStyle === 'boolean' ? (def.pathStyle ? 'path' : 'virtual') : 'auto';
				setPathStyle(style);
				setOriginalPathStyle(style);
				setAccess(storage.capabilities.writable ? 'rw' : 'ro');

				const declared = (def.capabilities ?? {}) as Record<string, unknown>;
				setCaps({
					rangeRead: declared.rangeRead === true,
					nativeCopy: declared.nativeCopy === true,
					nativeMove: declared.nativeMove === true,
				});
				setCredSet(Array.isArray(def.credentialsSet) ? (def.credentialsSet as string[]) : []);
				setLoaded(true);
			})
			.catch(() => {
				if (live) onError(t('myfiles.actionFailed'));
			});
		return () => {
			live = false;
		};
	}, [editingId, onError, t]);

	const set = (key: string, value: string) => setFields((current) => ({ ...current, [key]: value }));
	const setSecret = (key: string, value: string) => setSecrets((current) => ({ ...current, [key]: value }));
	const secretPlaceholder = (key: string) => (credSet.includes(key) ? t('myfiles.providerCredSet') : '');

	const secretKeys =
		type === 's3'
			? ['ACCESS_KEY_ID', 'SECRET_ACCESS_KEY', 'SESSION_TOKEN']
			: type === 'local' || type === 'r2'
				? []
				: ['USERNAME', 'PASSWORD', 'TOKEN'];

	const hasInlineS3Pair = type === 's3' && (secrets.ACCESS_KEY_ID?.trim() ?? '') !== '' && (secrets.SECRET_ACCESS_KEY?.trim() ?? '') !== '';
	const hasStoredS3Pair = type === 's3' && credSet.includes('ACCESS_KEY_ID') && credSet.includes('SECRET_ACCESS_KEY');

	const minimalOk =
		type === 'r2'
			? (fields.binding ?? '') !== '' || (fields.root?.trim() ?? '') !== ''
			: type === 'local'
				? (fields.root?.trim() ?? '') !== ''
				: type === 's3'
					? (fields.bucket?.trim() ?? '') !== '' && (hasInlineS3Pair || hasStoredS3Pair)
					: (fields.endpoint?.trim() ?? '') !== '';

	const nameOk = editingId === null || (fields.name?.trim() ?? '') !== '';
	const canSubmit = (editingId !== null || minimalOk) && nameOk;

	const buildBody = (): Record<string, unknown> => {
		const body: Record<string, unknown> = { type };
		if (editingId !== null) {
			body.name = (fields.name ?? '').trim();
			body.expectedRevision = revision;
			for (const key of ['endpoint', 'region', 'bucket', 'root', 'binding'] as const) {
				if ((fields[key] ?? '').trim() === (originalFields[key] ?? '').trim()) continue;
				body[key] = fields[key]?.trim() || (key === 'endpoint' || key === 'region' ? null : '');
			}
			if (type === 's3' && pathStyle !== originalPathStyle) body.pathStyle = pathStyle === 'auto' ? null : pathStyle === 'path';
		} else {
			for (const key of ['endpoint', 'region', 'bucket', 'root', 'binding'] as const)
				if (fields[key]?.trim()) body[key] = fields[key].trim();
			if (type === 's3' && pathStyle !== 'auto') body.pathStyle = pathStyle === 'path';
		}

		// The radio promises effective permission, not a mode label: read-only keeps the
		// stored kind and only locks writes, while writable always means FileGo-managed.
		if (access === 'rw') {
			body.readOnly = false;
		} else {
			body.readOnly = true;
		}
		if (editingId === null && type === 'webdav') {
			body.capabilities = { rangeRead: caps.rangeRead, nativeCopy: caps.nativeCopy, nativeMove: caps.nativeMove };
		}
		const inline: Record<string, string> = {};
		for (const key of secretKeys) {
			if ((secrets[key] ?? '').trim() !== '') inline[key] = secrets[key].trim();
		}
		if (Object.keys(inline).length > 0) body.credentials = inline;
		return body;
	};

	const submit = async () => {
		onError(null);
		setBusy(true);
		try {
			const body = buildBody();
			if (editingId === null) {
				if (!fields.id?.trim()) {
					onError(t('myfiles.providerIdRequired'));
					return;
				}
				await filesApi.createProvider(csrfToken, { ...body, id: fields.id.trim() });
			} else {
				// Leave mode/readOnly untouched when the access dropdown was never opened.
				if (!accessTouched) {
					delete body.readOnly;
				}
				await filesApi.updateProvider(csrfToken, editingId, body);
			}
			await onDone();
		} catch (error) {
			onError(
				error instanceof FilesRequestError
					? `${editingId === null ? t('myfiles.providerCreateFailed') : t('myfiles.providerUpdateFailed')} (${error.code})`
					: t('myfiles.actionFailed'),
			);
		} finally {
			setBusy(false);
		}
	};

	const clearSecrets = async () => {
		if (editingId === null) return;
		onError(null);
		setBusy(true);
		try {
			await filesApi.updateProvider(csrfToken, editingId, { expectedRevision: revision, credentials: { action: 'replace', value: {} } });
			setSecrets({});
			setCredSet([]);
			await onDone();
		} catch (error) {
			onError(error instanceof FilesRequestError ? `${t('myfiles.providerUpdateFailed')} (${error.code})` : t('myfiles.actionFailed'));
		} finally {
			setBusy(false);
		}
	};

	const credBadge = (required: boolean) => (
		<span className={`ml-1 rounded px-1 text-[10px] font-medium ${required ? 'bg-red-100 text-red-700' : 'bg-gray-100 text-gray-500'}`}>
			{t(required ? 'myfiles.providerCredRequired' : 'myfiles.providerCredOptional')}
		</span>
	);
	const credInput = (key: string, label: string, required: boolean) => (
		<label key={key} className={fieldLabelClass}>
			<span className="mb-0.5 block">
				{label}
				{credBadge(required)}
			</span>
			<input
				className={fieldInputClass}
				type={key === 'USERNAME' ? 'text' : 'password'}
				autoComplete="off"
				value={secrets[key] ?? ''}
				placeholder={secretPlaceholder(key)}
				onChange={(event) => setSecret(key, event.target.value)}
			/>
		</label>
	);

	if (!loaded) return <p className="mt-2 text-xs text-gray-500">{t('common.loading')}</p>;

	return (
		<div className="mt-2 rounded-lg border border-gray-200 bg-white px-3 py-2">
			<p className="text-sm font-medium text-gray-800">
				{editingId === null ? t('myfiles.providerFormTitle') : t('myfiles.providerFormTitleEdit', { id: editingId })}
			</p>
			<p className="mt-2 text-xs font-semibold uppercase tracking-wide text-gray-500">{t('myfiles.providerSectionBasic')}</p>
			<div className="mt-1 grid grid-cols-1 gap-2 sm:grid-cols-2">
				<label className={fieldLabelClass}>
					<FieldLabel text={t('myfiles.providerIdName')} help={t('myfiles.helpProviderId')} />
					<input
						className={fieldInputClass}
						value={editingId ?? fields.id ?? ''}
						disabled={editingId !== null}
						onChange={(event) => set('id', event.target.value)}
						placeholder="photos"
					/>
				</label>
				{editingId !== null && (
					<label className={fieldLabelClass}>
						<FieldLabel text={t('myfiles.providerName')} help={t('myfiles.helpProviderName')} />
						<input
							className={fieldInputClass}
							value={fields.name ?? ''}
							onChange={(event) => set('name', event.target.value)}
							maxLength={100}
						/>
					</label>
				)}
				<label className={fieldLabelClass}>
					<FieldLabel text={t('myfiles.providerType')} help={t('myfiles.helpProviderType')} />
					<select
						className={fieldInputClass}
						value={type}
						disabled={editingId !== null}
						onChange={(event) => {
							setType(event.target.value);
							setCaps((current) => ({ ...current, rangeRead: event.target.value === 'rclone' }));
						}}
					>
						{(['local', 'r2', 's3', 'webdav'] as const)
							.filter((kind) => kind !== 'local' || runtime === 'node' || type === 'local')
							.filter((kind) => kind !== 'r2' || runtime === 'worker' || type === 'r2')
							.map((kind) => (
								<option key={kind} value={kind}>
									{kind === 'r2' ? t('myfiles.providerType.local') : t(`myfiles.providerType.${kind}` as 'myfiles.providerType.local')}
								</option>
							))}
					</select>
				</label>
			</div>
			<p className="mt-3 text-xs font-semibold uppercase tracking-wide text-gray-500">{t('myfiles.providerSectionConnection')}</p>
			<div className="mt-1 grid grid-cols-1 gap-2 sm:grid-cols-2">
				{type === 'r2' && (r2Buckets.length > 0 || (fields.binding ?? '') !== '') && (
					<label className={fieldLabelClass}>
						<span className="mb-0.5 block">{t('myfiles.providerR2Bucket')}</span>
						<select
							className={fieldInputClass}
							value={fields.binding ?? ''}
							disabled={editingId !== null}
							onChange={(event) => set('binding', event.target.value)}
						>
							<option value="">{t('myfiles.providerR2DefaultBucket')}</option>
							{[...new Set([...r2Buckets, ...(fields.binding ? [fields.binding] : [])])].map((name) => (
								<option key={name} value={name}>
									{name}
								</option>
							))}
						</select>
						{(fields.binding ?? '') !== '' && <p className="mt-1 text-xs text-gray-500">{t('myfiles.providerR2BoundNote')}</p>}
					</label>
				)}
				{(type === 'local' || type === 'r2') && (
					<label className={fieldLabelClass}>
						<FieldLabel text={t('myfiles.providerRoot')} help={t('myfiles.helpProviderRoot')} />
						{type === 'local' ? (
							<div className="flex gap-2">
								<input
									className={fieldInputClass}
									value={fields.root ?? ''}
									onChange={(event) => set('root', event.target.value)}
									placeholder="/mnt/files"
								/>
								<button
									type="button"
									onClick={() => setBrowseOpen(true)}
									className="shrink-0 rounded-md border border-gray-300 px-2 py-1 text-sm hover:bg-gray-50"
								>
									{t('myfiles.providerBrowse')}
								</button>
							</div>
						) : (
							<>
								<input
									className={fieldInputClass}
									value={fields.root ?? ''}
									onChange={(event) => set('root', event.target.value)}
									placeholder="photos/"
								/>
								{(fields.binding ?? '') === '' && <p className="mt-1 text-xs text-gray-500">{t('myfiles.providerR2Note')}</p>}
							</>
						)}
					</label>
				)}
				{type === 's3' && (
					<>
						<label className={fieldLabelClass}>
							<FieldLabel text={t('myfiles.providerBucket')} help={t('myfiles.helpProviderBucket')} />
							<input
								className={fieldInputClass}
								value={fields.bucket ?? ''}
								onChange={(event) => set('bucket', event.target.value)}
								required
							/>
						</label>
						<label className={fieldLabelClass}>
							<FieldLabel text={t('myfiles.providerEndpoint')} help={t('myfiles.helpProviderEndpoint')} />
							<input
								className={fieldInputClass}
								value={fields.endpoint ?? ''}
								onChange={(event) => set('endpoint', event.target.value)}
								placeholder="https://"
							/>
						</label>
						<label className={fieldLabelClass}>
							<FieldLabel text={t('myfiles.providerRegion')} help={t('myfiles.helpProviderRegion')} />
							<input
								className={fieldInputClass}
								value={fields.region ?? ''}
								onChange={(event) => set('region', event.target.value)}
								placeholder="auto"
							/>
						</label>
						<label className={fieldLabelClass}>
							<FieldLabel text={t('myfiles.providerRoot')} help={t('myfiles.helpProviderRoot')} />
							<input
								className={fieldInputClass}
								value={fields.root ?? ''}
								onChange={(event) => set('root', event.target.value)}
								placeholder="personal/"
							/>
						</label>
						<label className={fieldLabelClass}>
							{t('myfiles.providerPathStyle')}
							<select
								className={fieldInputClass}
								value={pathStyle}
								onChange={(event) => setPathStyle(event.target.value as 'auto' | 'path' | 'virtual')}
							>
								<option value="auto">{t('myfiles.providerPathStyleAuto')}</option>
								<option value="path">{t('myfiles.providerPathStylePath')}</option>
								<option value="virtual">{t('myfiles.providerPathStyleVirtual')}</option>
							</select>
						</label>
					</>
				)}
				{type === 'webdav' && (
					<>
						<label className={fieldLabelClass}>
							<FieldLabel text={t('myfiles.providerEndpoint')} help={t('myfiles.helpProviderEndpoint')} />
							<input
								className={fieldInputClass}
								value={fields.endpoint ?? ''}
								onChange={(event) => set('endpoint', event.target.value)}
								placeholder="https://"
								required
							/>
						</label>
						<label className={fieldLabelClass}>
							<FieldLabel text={t('myfiles.providerRoot')} help={t('myfiles.helpProviderRoot')} />
							<input
								className={fieldInputClass}
								value={fields.root ?? ''}
								onChange={(event) => set('root', event.target.value)}
								placeholder="personal/"
							/>
						</label>
					</>
				)}
			</div>
			<details className="mt-2 rounded-md bg-gray-50 px-2 py-1.5 text-xs">
				<summary className="cursor-pointer font-medium text-gray-700">{t('myfiles.providerAdvanced')}</summary>
				<div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2">
					<label className={fieldLabelClass}>
						<FieldLabel text={t('myfiles.providerAccess')} help={t('myfiles.helpProviderAccess')} />
						<div className="flex flex-wrap gap-4 py-1" role="radiogroup" aria-label={t('myfiles.providerAccess')}>
							{(
								[
									['ro', t('myfiles.readOnly')],
									['rw', t('myfiles.writable')],
								] as Array<[AccessChoice, string]>
							).map(([value, label]) => (
								<label key={value} className="flex cursor-pointer items-center gap-1.5 text-sm font-normal text-gray-700">
									<input
										type="radio"
										name="provider-access"
										value={value}
										checked={access === value}
										onChange={() => {
											setAccess(value);
											setAccessTouched(true);
										}}
										className="h-4 w-4 border-gray-300"
									/>
									{label}
								</label>
							))}
						</div>
					</label>
					{editingId === null && type === 'webdav' && (
						<fieldset>
							<legend className={fieldLabelClass}>
								{t('myfiles.providerCaps')}
								<HelpTip label={t('myfiles.providerCaps')} text={t('myfiles.helpProviderCaps')} />
							</legend>
							<div className="mt-1 flex flex-wrap gap-3 text-gray-700">
								{(['rangeRead', 'nativeCopy', 'nativeMove'] as const).map((key) => (
									<label key={key} className="flex items-center gap-1">
										<input
											type="checkbox"
											checked={caps[key]}
											onChange={(event) => setCaps((current) => ({ ...current, [key]: event.target.checked }))}
										/>
										{t(
											`myfiles.providerCap${key === 'rangeRead' ? 'Range' : key === 'nativeCopy' ? 'Copy' : 'Move'}` as 'myfiles.providerCapRange',
										)}
									</label>
								))}
							</div>
						</fieldset>
					)}
				</div>
			</details>
			{(type === 's3' || type === 'webdav') && (
				<>
					<p className="mt-3 text-xs font-semibold uppercase tracking-wide text-gray-500">
						{t('myfiles.providerSectionCredentials')}
						<HelpTip label={t('myfiles.providerSectionCredentials')} text={t('myfiles.helpProviderCredentials')} />
					</p>
					<div className="mt-1 space-y-3">
						{type === 's3' && (
							<div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
								{credInput('ACCESS_KEY_ID', t('myfiles.credAk'), true)}
								{credInput('SECRET_ACCESS_KEY', t('myfiles.credSk'), true)}
								{credInput('SESSION_TOKEN', t('myfiles.credSession'), false)}
							</div>
						)}
						{type === 'webdav' && (
							<div>
								<p className="text-xs text-gray-500">{t('myfiles.providerCredPublicNote')}</p>
								<div className="mt-1 grid grid-cols-1 gap-2 sm:grid-cols-2">
									{credInput('USERNAME', t('myfiles.credUser'), false)}
									{credInput('PASSWORD', t('myfiles.credPass'), false)}
									{credInput('TOKEN', t('myfiles.credToken'), false)}
								</div>
							</div>
						)}
						{editingId !== null && credSet.length > 0 && (
							<button
								type="button"
								disabled={busy}
								onClick={() => void clearSecrets()}
								className="rounded-md border border-red-200 px-2 py-1 text-xs text-red-700 hover:bg-red-50 disabled:text-gray-400"
							>
								{t('myfiles.providerClearCreds')}
							</button>
						)}
					</div>
					<p className="mt-2 text-xs text-gray-500">{t('myfiles.providerCredHint')}</p>
				</>
			)}
			{editingId !== null && <p className="mt-2 text-xs text-amber-700">{t('myfiles.providerEditWarning')}</p>}
			<div className="mt-2 flex gap-2">
				<Button variant="primary" disabled={busy || !canSubmit || (editingId === null && !fields.id?.trim())} onClick={() => void submit()}>
					{busy ? t('common.loading') : editingId === null ? t('myfiles.providerSubmit') : t('myfiles.providerSave')}
				</Button>
				<Button disabled={busy} onClick={onCancel}>
					{t('myfiles.providerCancel')}
				</Button>
			</div>
			{browseOpen && (
				<LocalDirBrowser
					initialPath={(fields.root ?? '').trim()}
					csrfToken={csrfToken}
					onPick={(picked) => {
						set('root', picked);
						setBrowseOpen(false);
					}}
					onClose={() => setBrowseOpen(false)}
				/>
			)}
		</div>
	);
}
