import { useState } from 'react';
import { Dialog } from '@/components/Dialog';
import { Button, fieldInputRelaxedClass, fieldLabelClass, fieldTextareaMonoClass, fieldWarnClass } from '@/components/ui';
import { filesApi, rcApi, FilesRequestError, type StorageInfo } from '@/lib/files-api';
import { authApi } from '@/lib/auth-api';
import { downloadTextFile } from '@/lib/download';
import { useI18n } from '@/i18n/I18nProvider';
import { useProviderShareConfirmation, type KeepShares } from './ProviderShareConfirmation';

// Edit dialog for an rclone provider (was disabled). Lightweight fields (name /
// root / access) save via the provider API; auth import/export uses the
// universal rclone.conf text so the same snippet works in any other rclone client.
// Conversational wizard remains available in the add flow.
export function RcloneEditDialog({
	csrfToken,
	storage,
	revision,
	onDone,
	onCancel,
	onError,
}: {
	csrfToken: string;
	storage: StorageInfo;
	revision?: number;
	onDone: () => Promise<void> | void;
	onCancel: () => void;
	onError: (message: string | null) => void;
}) {
	const { t } = useI18n();
	const shareConfirmation = useProviderShareConfirmation(csrfToken);
	const [name, setName] = useState(storage.name);
	const [root, setRoot] = useState(storage.root ?? '');
	const [readOnly, setReadOnly] = useState(storage.readOnly);
	const [busy, setBusy] = useState(false);
	const [confText, setConfText] = useState('');
	const [confError, setConfError] = useState<string | null>(null);
	const [confOk, setConfOk] = useState<string | null>(null);
	const [reauthPassword, setReauthPassword] = useState('');
	const [pendingReauth, setPendingReauth] = useState<null | (() => Promise<void>)>(null);

	const backend = storage.remote ?? '';

	const doReauthAndRetry = async (retry: () => Promise<void>) => {
		setConfError(null);
		setBusy(true);
		try {
			await authApi.reauthPassword(csrfToken, reauthPassword);
			setReauthPassword('');
			const run = pendingReauth ?? retry;
			setPendingReauth(null);
			await run();
		} catch {
			setConfError(t('myfiles.actionFailed'));
		} finally {
			setBusy(false);
		}
	};

	const save = async (decision?: KeepShares) => {
		onError(null);
		setBusy(true);
		try {
			await filesApi.updateProvider(csrfToken, storage.id, {
				name: name.trim(),
				root: root.trim().replace(/^\/+/, '').replace(/\/+$/, ''),
				readOnly,
				...(revision !== undefined ? { expectedRevision: revision } : {}),
				...decision,
			});
			await onDone();
		} catch (error) {
			if (shareConfirmation.handle(error, (choice) => void save(choice))) return;
			onError(t('myfiles.providerUpdateFailed'));
		} finally {
			setBusy(false);
		}
	};

	const doExportConf = async () => {
		setConfError(null);
		setConfOk(null);
		setBusy(true);
		try {
			const { filename, content } = await rcApi.export(csrfToken, storage.id);
			downloadTextFile(filename, content);
			setConfOk(t('myfiles.copied'));
		} catch (e) {
			if (e instanceof FilesRequestError && e.code === 'REAUTH_REQUIRED') {
				setPendingReauth(() => doExportConf);
				setConfError(`(${e.code})`);
				return;
			}
			setConfError(e instanceof FilesRequestError ? `(${e.code})` : t('myfiles.exportFailed'));
		} finally {
			setBusy(false);
		}
	};

	const doImportConf = async (decision?: KeepShares) => {
		setConfError(null);
		setConfOk(null);
		if (!confText.trim()) return;
		setBusy(true);
		try {
			await rcApi.import(csrfToken, {
				content: confText,
				displayName: name.trim() || undefined,
				root: root.trim().replace(/^\/+/, '').replace(/\/+$/, ''),
				readOnly,
				storageId: storage.id,
				...(revision !== undefined ? { expectedRevision: revision } : {}),
				...decision,
			});
			setConfText('');
			await onDone();
		} catch (e) {
			if (shareConfirmation.handle(e, (choice) => void doImportConf(choice))) return;
			if (e instanceof FilesRequestError && e.code === 'REAUTH_REQUIRED') {
				setPendingReauth(() => () => doImportConf(decision));
				setConfError(`(${e.code})`);
				return;
			}
			setConfError(e instanceof FilesRequestError ? `(${e.code}) ${t('myfiles.confInvalidHint')}` : t('myfiles.confInvalidHint'));
		} finally {
			setBusy(false);
		}
	};

	return (
		<Dialog title={t('myfiles.providerFormTitleEdit', { id: storage.id })} onClose={onCancel}>
			<div className="space-y-3">
				<p className="text-xs text-gray-500">rclone/{backend || '?'}</p>
				<label className={fieldLabelClass}>
					{t('myfiles.providerName')}
					<input value={name} onChange={(e) => setName(e.target.value)} maxLength={100} className={'mt-1 ' + fieldInputRelaxedClass} />
				</label>
				<label className={fieldLabelClass}>
					{t('myfiles.providerRoot')}
					<input value={root} onChange={(e) => setRoot(e.target.value)} placeholder="/" className={'mt-1 ' + fieldInputRelaxedClass} />
				</label>
				<div className="flex gap-4 text-sm text-gray-700">
					<label className="flex items-center gap-1.5">
						<input type="radio" checked={!readOnly} onChange={() => setReadOnly(false)} />
						{t('myfiles.writable')}
					</label>
					<label className="flex items-center gap-1.5">
						<input type="radio" checked={readOnly} onChange={() => setReadOnly(true)} />
						{t('myfiles.readOnly')}
					</label>
				</div>
				<p className="text-xs text-amber-700">{t('myfiles.providerEditWarning')}</p>
				<div className="flex gap-2">
					<Button variant="primary" disabled={busy || !name.trim()} onClick={() => void save()}>
						{t('myfiles.providerSave')}
					</Button>
					<Button disabled={busy} onClick={onCancel}>
						{t('myfiles.providerCancel')}
					</Button>
					<Button disabled={busy} onClick={() => void doExportConf()} className="ml-auto">
						{t('myfiles.confExport')}
					</Button>
				</div>
				<details open className="rounded-md bg-gray-50 px-2 py-1.5 text-xs">
					<summary className="cursor-pointer font-medium text-gray-700">{t('myfiles.confImport')} · rclone.conf</summary>
					<div className="mt-2 space-y-2">
						<p className="text-gray-600">{t('myfiles.confInvalidHint')}</p>
						<textarea
							value={confText}
							onChange={(e) => {
								setConfText(e.target.value);
								setConfError(null);
								setConfOk(null);
							}}
							placeholder="[myremote]&#10;type = s3&#10;…"
							rows={6}
							spellCheck={false}
							className={fieldTextareaMonoClass}
						/>
						<div className="flex flex-wrap items-center gap-2">
							<button
								type="button"
								disabled={busy || !confText.trim()}
								onClick={() => void doImportConf()}
								className="rounded-md border border-gray-300 bg-white px-3 py-1.5 text-xs hover:bg-gray-50 disabled:text-gray-400"
							>
								{t('myfiles.fromConfFill')}
							</button>
							<label className="rounded-md border border-gray-300 bg-white px-3 py-1.5 text-xs hover:bg-gray-50">
								{t('myfiles.providerBrowse')}
								<input
									type="file"
									accept=".conf,.ini,.txt"
									className="hidden"
									onChange={async (e) => {
										const file = e.target.files?.[0];
										if (!file) return;
										setConfText(await file.text());
										e.target.value = '';
									}}
								/>
							</label>
							{confError && (
								<p role="alert" className="text-xs text-red-700">
									{t('myfiles.actionFailed')} {confError}
								</p>
							)}
							{confOk && (
								<p role="status" className="text-xs text-green-700">
									{confOk}
								</p>
							)}
							{pendingReauth && (
								<form
									className="flex gap-2"
									onSubmit={(e) => {
										e.preventDefault();
										void doReauthAndRetry(async () => undefined);
									}}
								>
									<input
										type="password"
										value={reauthPassword}
										onChange={(e) => setReauthPassword(e.target.value)}
										placeholder={t('auth.password')}
										aria-label={t('auth.password')}
										className={fieldWarnClass}
									/>
									<button
										type="submit"
										disabled={busy || !reauthPassword}
										className="rounded-md bg-amber-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-amber-700 disabled:opacity-50"
									>
										{t('security.confirmPassword')}
									</button>
								</form>
							)}
						</div>
						<p className="text-xs text-gray-500">{t('myfiles.confExportWarning')}</p>
					</div>
				</details>
				{shareConfirmation.dialog}
			</div>
		</Dialog>
	);
}
