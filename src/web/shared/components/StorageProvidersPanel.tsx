import { useEffect, useState } from 'react';
import { filesApi, rcApi, FilesRequestError, type RcStatus, type StorageInfo } from '@/lib/files-api';
import { RcloneExtensionPanel } from './storage/RcloneExtensionPanel';
import { RcloneWizardDialog } from './storage/RcloneWizardDialog';
import { RcloneEditDialog } from './storage/RcloneEditDialog';
import { ProviderForm } from './storage/ProviderForm';
import { IconButton } from '@/components/IconButton';
import { Dialog } from '@/components/Dialog';
import { EditIcon, RefreshIcon, SettingsIcon, TrashIcon } from '@/components/Icons';
import { Toast } from '@/components/Toast';
import { Button, SplitButton } from '@/components/ui';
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
					title={
						editing.id === null
							? t('myfiles.providerFormTitle')
							: t('myfiles.providerFormTitleEdit', { id: storages.find((storage) => storage.id === editing.id)?.name ?? editing.id })
					}
					onClose={() => setEditing(null)}
				>
					<ProviderForm
						csrfToken={csrfToken}
						editingId={editing.id}
						runtime={runtime}
						existingIds={storages.map((storage) => storage.id)}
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
