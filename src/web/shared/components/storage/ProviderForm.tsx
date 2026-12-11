import { useEffect, useState } from 'react';
import { filesApi, FilesRequestError } from '@/lib/files-api';
import { HelpTip } from '@/components/HelpTip';
import { Button, fieldInputClass, fieldLabelClass } from '@/components/ui';
import { useI18n } from '@/i18n/I18nProvider';
import { LocalDirBrowser, R2DirBrowser } from './DirBrowsers';
import { useProviderShareConfirmation } from './ProviderShareConfirmation';

type AccessChoice = 'ro' | 'rw';
type PathStyle = 'auto' | 'path' | 'virtual';

function FieldLabel({ text, help }: { text: string; help: string }) {
	const { t } = useI18n();
	return (
		<span className="mb-0.5 block">
			{text}
			<HelpTip label={t('myfiles.helpLabel', { field: text })} text={help} />
		</span>
	);
}

/** The technical id is made once from the name and never changes: lowercase letters, digits and dashes, unique. */
export function deriveProviderId(name: string, type: string, taken: readonly string[]): string {
	const slug = name
		.normalize('NFKD')
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.slice(0, 40)
		.replace(/-+$/g, '');
	const base = slug === '' ? type.replace(/[^a-z0-9]+/g, '') || 'storage' : slug;
	let id = base;
	for (let n = 2; taken.includes(id); n++) id = `${base}-${n}`;
	return id;
}

/**
 * One form for adding and editing a provider, the same fields in both. What the type needs is on the page: where it
 * is, how to sign in, and whether FileGo may change anything. Everything that has a sensible default sits in a
 * collapsed "Optional settings" section; the sign-in fields never do, because most servers need them.
 * The name is the only label; the technical id is made from it on creation and never changes.
 */
export function ProviderForm({
	csrfToken,
	editingId,
	runtime,
	existingIds,
	onDone,
	onCancel,
	onError,
}: {
	csrfToken: string;
	editingId: string | null;
	/** Workers has no local filesystem: the local provider type is not offered there. */
	runtime: 'node' | 'worker';
	/** Ids already in use, so a new id never collides. */
	existingIds: readonly string[];
	onDone: () => Promise<void>;
	onCancel: () => void;
	onError: (message: string | null) => void;
}) {
	const { t } = useI18n();
	const shareConfirmation = useProviderShareConfirmation();
	const [type, setType] = useState(runtime === 'node' ? 'local' : 'r2');
	const [revision, setRevision] = useState<number | undefined>();
	const [fields, setFields] = useState<Record<string, string>>({});
	const [secrets, setSecrets] = useState<Record<string, string>>({});
	const [credSet, setCredSet] = useState<string[]>([]);
	const [access, setAccess] = useState<AccessChoice>('ro');
	const [accessTouched, setAccessTouched] = useState(false);
	const [pathStyle, setPathStyle] = useState<PathStyle>('auto');
	const [originalFields, setOriginalFields] = useState<Record<string, string>>({});
	const [originalPathStyle, setOriginalPathStyle] = useState<PathStyle>('auto');
	const [loaded, setLoaded] = useState(editingId === null);
	const [busy, setBusy] = useState(false);
	const [browseOpen, setBrowseOpen] = useState(false);
	const [optionalOpen, setOptionalOpen] = useState(false);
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
				setCredSet(Array.isArray(def.credentialsSet) ? (def.credentialsSet as string[]) : []);
				setOptionalOpen(style !== 'auto' || (next.region ?? '') !== '' || (def.type !== 's3' ? false : (next.root ?? '') !== ''));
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
	const filled = (key: string) => (fields[key] ?? '').trim() !== '';
	const binding = fields.binding ?? '';

	const hasInlineS3Pair = (secrets.ACCESS_KEY_ID?.trim() ?? '') !== '' && (secrets.SECRET_ACCESS_KEY?.trim() ?? '') !== '';
	const hasStoredS3Pair = credSet.includes('ACCESS_KEY_ID') && credSet.includes('SECRET_ACCESS_KEY');
	const connectionOk =
		type === 'local'
			? filled('root')
			: type === 's3'
				? filled('bucket') && (hasInlineS3Pair || hasStoredS3Pair)
				: type === 'webdav'
					? filled('endpoint')
					: true;
	const canSubmit = filled('name') && (editingId !== null || connectionOk);

	const secretKeys =
		type === 's3' ? ['ACCESS_KEY_ID', 'SECRET_ACCESS_KEY', 'SESSION_TOKEN'] : type === 'webdav' ? ['USERNAME', 'PASSWORD', 'TOKEN'] : [];

	const buildBody = (id: string): Record<string, unknown> => {
		const body: Record<string, unknown> = { type, name: (fields.name ?? '').trim() };
		const keys = ['endpoint', 'region', 'bucket', 'root', 'binding'] as const;
		if (editingId !== null) {
			body.expectedRevision = revision;
			for (const key of keys) {
				if ((fields[key] ?? '').trim() === (originalFields[key] ?? '').trim()) continue;
				body[key] = fields[key]?.trim() || (key === 'endpoint' || key === 'region' ? null : '');
			}
			if (type === 's3' && pathStyle !== originalPathStyle) body.pathStyle = pathStyle === 'auto' ? null : pathStyle === 'path';
		} else {
			for (const key of keys) if (fields[key]?.trim()) body[key] = fields[key].trim();
			// An R2 folder of this deployment's own bucket is not typed or picked: it gets its own folder
			if (type === 'r2' && binding === '') body.root = `mounts/${id}/`;
			if (type === 's3' && pathStyle !== 'auto') body.pathStyle = pathStyle === 'path';
		}
		body.readOnly = access !== 'rw';
		const inline: Record<string, string> = {};
		for (const key of secretKeys) if ((secrets[key] ?? '').trim() !== '') inline[key] = secrets[key].trim();
		if (Object.keys(inline).length > 0) body.credentials = inline;
		return body;
	};

	const submit = async (decision?: { shareDecision: 'keep' | 'revoke'; shareIds: string[] }) => {
		onError(null);
		setBusy(true);
		try {
			if (editingId === null) {
				const id = deriveProviderId(fields.name ?? '', type, existingIds);
				await filesApi.createProvider(csrfToken, { ...buildBody(id), id, ...decision });
			} else {
				const body = buildBody(editingId);
				Object.assign(body, decision);
				// Leave the access untouched when it was never changed.
				if (!accessTouched) delete body.readOnly;
				await filesApi.updateProvider(csrfToken, editingId, body);
			}
			await onDone();
		} catch (error) {
			if (shareConfirmation.handle(error, (choice) => void submit(choice))) return;
			onError(
				error instanceof FilesRequestError
					? `${editingId === null ? t('myfiles.providerCreateFailed') : t('myfiles.providerUpdateFailed')} (${error.code})${error.detail ? `: ${error.detail}` : ''}`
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

	const credInput = (key: string, label: string, required: boolean) => (
		<label key={key} className={fieldLabelClass}>
			<span className="mb-0.5 block">
				{label}
				{required && (
					<span className="ml-1 rounded bg-red-100 px-1 text-[10px] font-medium text-red-700">{t('myfiles.providerCredRequired')}</span>
				)}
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

	const sectionTitle = (text: string) => <p className="mt-3 text-xs font-semibold uppercase tracking-wide text-gray-500">{text}</p>;

	// A folder that is chosen, never typed: the field shows it and a button opens the picker
	const pickedFolder = (display: string, onChoose: () => void, placeholder?: string) => (
		<div className="flex gap-2">
			<input className={fieldInputClass} value={display} readOnly placeholder={placeholder} />
			<button type="button" onClick={onChoose} className="shrink-0 rounded-md border border-gray-300 px-2 py-1 text-sm hover:bg-gray-50">
				{t('myfiles.providerBrowse')}
			</button>
		</div>
	);

	if (!loaded) return <p className="mt-2 text-xs text-gray-500">{t('common.loading')}</p>;

	const kinds = (runtime === 'node' ? ['local', 's3', 'webdav'] : ['r2', 's3', 'webdav']).filter((kind) => kind !== type);
	const showBucketPicker = type === 'r2' && (r2Buckets.length > 0 || binding !== '');
	const optionalFields = type === 's3' || type === 'webdav';

	return (
		<div className="mt-2 rounded-lg border border-gray-200 bg-white px-3 py-2">
			{sectionTitle(t('myfiles.providerSectionBasic'))}
			<div className="mt-1 grid grid-cols-1 gap-2 sm:grid-cols-2">
				<label className={fieldLabelClass}>
					<FieldLabel text={t('myfiles.providerName')} help={t('myfiles.helpProviderName')} />
					<input
						className={fieldInputClass}
						value={fields.name ?? ''}
						onChange={(event) => set('name', event.target.value)}
						placeholder="photos"
						maxLength={100}
					/>
					{editingId !== null && (
						<span className="mt-0.5 block text-[11px] font-normal text-gray-400">{t('myfiles.providerIdShown', { id: editingId })}</span>
					)}
				</label>
				<label className={fieldLabelClass}>
					<FieldLabel text={t('myfiles.providerType')} help={t('myfiles.helpProviderType')} />
					<select className={fieldInputClass} value={type} disabled={editingId !== null} onChange={(event) => setType(event.target.value)}>
						<option value={type}>{t(`myfiles.providerType.${type}` as 'myfiles.providerType.local')}</option>
						{kinds.map((kind) => (
							<option key={kind} value={kind}>
								{t(`myfiles.providerType.${kind}` as 'myfiles.providerType.local')}
							</option>
						))}
					</select>
				</label>
			</div>

			{sectionTitle(t('myfiles.providerSectionConnection'))}
			<div className="mt-1 grid grid-cols-1 gap-2 sm:grid-cols-2">
				{type === 'local' && (
					<label className={fieldLabelClass}>
						<FieldLabel text={t('myfiles.providerRoot')} help={t('myfiles.helpProviderRoot')} />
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
					</label>
				)}
				{type === 'r2' && (
					<>
						{showBucketPicker && (
							<label className={fieldLabelClass}>
								<span className="mb-0.5 block">{t('myfiles.providerR2Bucket')}</span>
								<select
									className={fieldInputClass}
									value={binding}
									disabled={editingId !== null}
									onChange={(event) => setFields((current) => ({ ...current, binding: event.target.value, root: '' }))}
								>
									<option value="">{t('myfiles.providerR2DefaultBucket')}</option>
									{[...new Set([...r2Buckets, ...(binding ? [binding] : [])])].map((name) => (
										<option key={name} value={name}>
											{name}
										</option>
									))}
								</select>
							</label>
						)}
						{binding !== '' ? (
							<label className={fieldLabelClass}>
								<FieldLabel text={t('myfiles.providerRoot')} help={t('myfiles.helpProviderR2Folder')} />
								{pickedFolder(fields.root ?? '', () => setBrowseOpen(true), t('myfiles.providerR2WholeBucket'))}
							</label>
						) : (
							<p className="self-end text-xs text-gray-500">
								{editingId !== null && (fields.root ?? '') !== '' ? `${fields.root} · ` : ''}
								{t('myfiles.providerR2Note')}
							</p>
						)}
					</>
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
							<FieldLabel text={t('myfiles.providerEndpoint')} help={t('myfiles.helpProviderEndpointS3')} />
							<input
								className={fieldInputClass}
								value={fields.endpoint ?? ''}
								onChange={(event) => set('endpoint', event.target.value)}
								placeholder="https://"
							/>
						</label>
					</>
				)}
				{type === 'webdav' && (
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
				)}
			</div>

			{(type === 's3' || type === 'webdav') && (
				<>
					<p className="mt-3 text-xs font-semibold uppercase tracking-wide text-gray-500">
						{t('myfiles.providerSectionCredentials')}
						<HelpTip label={t('myfiles.providerSectionCredentials')} text={t('myfiles.helpProviderCredentials')} />
					</p>
					{type === 'webdav' && <p className="mt-1 text-xs text-gray-500">{t('myfiles.providerCredPublicNote')}</p>}
					<div className="mt-1 grid grid-cols-1 gap-2 sm:grid-cols-2">
						{type === 's3' ? (
							<>
								{credInput('ACCESS_KEY_ID', t('myfiles.credAk'), true)}
								{credInput('SECRET_ACCESS_KEY', t('myfiles.credSk'), true)}
							</>
						) : (
							<>
								{credInput('USERNAME', t('myfiles.credUser'), false)}
								{credInput('PASSWORD', t('myfiles.credPass'), false)}
								{credInput('TOKEN', t('myfiles.credToken'), false)}
							</>
						)}
					</div>
					{editingId !== null && credSet.length > 0 && (
						<button
							type="button"
							disabled={busy}
							onClick={() => void clearSecrets()}
							className="mt-2 rounded-md border border-red-200 px-2 py-1 text-xs text-red-700 hover:bg-red-50 disabled:text-gray-400"
						>
							{t('myfiles.providerClearCreds')}
						</button>
					)}
					<p className="mt-2 text-xs text-gray-500">{t('myfiles.providerCredHint')}</p>
				</>
			)}

			{sectionTitle(t('myfiles.providerAccess'))}
			<div className="mt-1 flex flex-wrap items-center gap-4 py-1" role="radiogroup" aria-label={t('myfiles.providerAccess')}>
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
				<HelpTip label={t('myfiles.providerAccess')} text={t('myfiles.helpProviderAccess')} />
			</div>

			{optionalFields && (
				<details
					className="mt-2 rounded-md bg-gray-50 px-2 py-1.5 text-xs"
					open={optionalOpen}
					onToggle={(event) => setOptionalOpen(event.currentTarget.open)}
				>
					<summary className="cursor-pointer font-medium text-gray-700">{t('myfiles.providerOptional')}</summary>
					<div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2">
						{type === 's3' && (
							<>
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
									{t('myfiles.providerPathStyle')}
									<select className={fieldInputClass} value={pathStyle} onChange={(event) => setPathStyle(event.target.value as PathStyle)}>
										<option value="auto">{t('myfiles.providerPathStyleAuto')}</option>
										<option value="path">{t('myfiles.providerPathStylePath')}</option>
										<option value="virtual">{t('myfiles.providerPathStyleVirtual')}</option>
									</select>
								</label>
							</>
						)}
						<label className={fieldLabelClass}>
							<FieldLabel text={t('myfiles.providerRoot')} help={t('myfiles.helpProviderRoot')} />
							<input
								className={fieldInputClass}
								value={fields.root ?? ''}
								onChange={(event) => set('root', event.target.value)}
								placeholder="personal/"
							/>
						</label>
						{type === 's3' && credInput('SESSION_TOKEN', t('myfiles.credSession'), false)}
					</div>
				</details>
			)}

			{editingId !== null && <p className="mt-2 text-xs text-amber-700">{t('myfiles.providerEditWarning')}</p>}
			<div className="mt-3 flex gap-2">
				<Button variant="primary" disabled={busy || !canSubmit} onClick={() => void submit()}>
					{busy ? t('common.loading') : editingId === null ? t('myfiles.providerSubmit') : t('myfiles.providerSave')}
				</Button>
				<Button disabled={busy} onClick={onCancel}>
					{t('myfiles.providerCancel')}
				</Button>
			</div>
			{browseOpen && type === 'local' && (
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
			{browseOpen && type === 'r2' && binding !== '' && (
				<R2DirBrowser
					binding={binding}
					initialPath={(fields.root ?? '').trim()}
					onPick={(picked) => {
						set('root', picked);
						setBrowseOpen(false);
					}}
					onClose={() => setBrowseOpen(false)}
				/>
			)}
			{shareConfirmation.dialog}
		</div>
	);
}
