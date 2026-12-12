import { PageCard } from '@/components/PageCard';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { startRegistration, startAuthentication } from '@simplewebauthn/browser';
import { authApi, AuthRequestError, Rotation, SecurityStatus } from '@/lib/auth-api';
import { describeAuthError, warnPasskeyFailure } from '@/lib/auth-errors';
import { defaultPasskeyLabel } from '@/lib/passkey-label';
import { codeKeyFor } from '@/lib/errors';
import { copyText } from '@/lib/clipboard';
import { useI18n } from '@/i18n/I18nProvider';
import { useCopyFeedback } from '@/hooks/useCopyFeedback';
import { QrCode } from '@/components/QrCode';
import { totpSecretFrom } from '@/lib/qr';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { PromptDialog } from '@/components/PromptDialog';
import { IconButton } from '@/components/IconButton';
import { Button } from '@/components/ui';
import { Toast } from '@/components/Toast';
import { Toggle } from '@/components/Toggle';
import { CheckIcon, CopyIcon, EditIcon, FingerprintIcon, LockIcon, LogOutIcon, PhoneIcon, TrashIcon, UserIcon } from '@/components/Icons';

type Method = 'password' | 'totp' | 'passkey';

interface SecurityPageProps {
	csrfToken: string;
	onRotated: (csrfToken: string) => void;
	onSignedOut: () => void;
}

// An action waiting for a re-entry. `exclude` is the method the action switches off: it cannot confirm itself, because the
// confirmation also shows that a method which stays on still works.
interface PendingAction {
	run: () => Promise<void>;
	exclude: Method | null;
}

function statusLabel(
	item: { configured: boolean; enabled: boolean },
	t: (key: 'security.notSetUp' | 'security.on' | 'security.offSetUp') => string,
): string {
	if (!item.configured) return t('security.notSetUp');
	return item.enabled ? t('security.on') : t('security.offSetUp');
}

// The same seed as the QR code, for typing by hand. It only lives in this component's state: never stored.
function ManualKey({ otpauthUri }: { otpauthUri: string }) {
	const { t } = useI18n();
	const { copied, flash } = useCopyFeedback<boolean>();
	const key = totpSecretFrom(otpauthUri);

	if (!key) return null;
	return (
		<div className="space-y-1">
			<p className="text-sm text-gray-700">{t('security.orTypeKey')}</p>
			<div className="flex items-center gap-2">
				<code data-testid="totp-secret" className="block flex-1 rounded-lg bg-gray-100 p-2 text-sm tracking-wider break-all">
					{key.grouped}
				</code>
				<IconButton
					label={copied ? t('security.keyCopied') : t('security.copyKey')}
					align="right"
					onClick={async () => {
						const ok = await copyText(key.secret);
						flash(ok);
					}}
				>
					{copied ? <CheckIcon className="text-green-600" /> : <CopyIcon />}
				</IconButton>
			</div>
		</div>
	);
}

export function SecurityPage({ csrfToken, onRotated, onSignedOut }: SecurityPageProps) {
	const { t, locale } = useI18n();
	const [status, setStatus] = useState<SecurityStatus | null>(null);
	const [toast, setToast] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
	const [busy, setBusy] = useState(false);
	const [pending, setPending] = useState<PendingAction | null>(null);
	const [newPassword, setNewPassword] = useState('');
	const [confirmPassword, setConfirmPassword] = useState('');
	const [totpSetup, setTotpSetup] = useState<{ challenge: string; otpauthUri: string } | null>(null);
	const [totpCode, setTotpCode] = useState('');
	const [reauthPassword, setReauthPassword] = useState('');
	const [reauthCode, setReauthCode] = useState('');
	const [csrf, setCsrf] = useState(csrfToken);
	// The modal body scrolls on its own: when feedback or a next step appears somewhere else, bring it into view
	// instead of leaving the owner to discover it by scrolling
	const attentionRef = useRef<HTMLDivElement>(null);
	const totpRef = useRef<HTMLDivElement>(null);

	useEffect(() => {
		if (toast || pending) attentionRef.current?.scrollIntoView?.({ block: 'nearest' });
	}, [toast, pending]);

	useEffect(() => {
		if (totpSetup) totpRef.current?.scrollIntoView?.({ block: 'nearest' });
	}, [totpSetup]);

	const refresh = async () => {
		try {
			setStatus(await authApi.security());
		} catch (error) {
			if (error instanceof AuthRequestError && error.status === 401) {
				onSignedOut();
				return;
			}
			setToast({ kind: 'error', text: describeAuthError(error, t) });
		}
	};

	useEffect(() => {
		refresh();
	}, []);

	// Runs an action; a missing or old re-entry opens the re-entry panel, and the action then runs again
	const attempt = async (
		run: (token: string) => Promise<Rotation | void>,
		exclude: Method | null = null,
		success?: () => string,
		errorContext?: 'passkey',
	) => {
		setBusy(true);
		setToast(null);
		try {
			const result = await run(csrf);
			if (result && 'csrfToken' in result) {
				setCsrf(result.csrfToken);
				onRotated(result.csrfToken);
			}
			await refresh();
			if (success) setToast({ kind: 'ok', text: success() });
		} catch (error) {
			if (error instanceof AuthRequestError && error.status === 401) {
				onSignedOut();
				return;
			}
			if (
				error instanceof AuthRequestError &&
				(error.code === 'REAUTH_REQUIRED' || error.code === 'REAUTH_METHOD_REQUIRED' || error.code === 'REAUTH_OTHER_METHOD_REQUIRED')
			) {
				// Any method that is on can re-enter, except one the action itself switches off
				setPending({ run: () => attempt(run, exclude, success, errorContext), exclude });
			} else if (error instanceof AuthRequestError && error.status === 409 && !codeKeyFor(error.code)) {
				// A generic conflict only: a 409 with its own code (last method, not configured, already registered) keeps that message
				setToast({ kind: 'error', text: t('security.conflict') });
				await refresh();
			} else {
				if (errorContext === 'passkey') warnPasskeyFailure('register', error);
				setToast({ kind: 'error', text: describeAuthError(error, t, errorContext) });
			}
		} finally {
			setBusy(false);
		}
	};

	// Re-entry with a method that is switched on
	const reenter = async (method: Method, action: () => Promise<void>) => {
		setBusy(true);
		setToast(null);
		try {
			if (method === 'password') {
				await authApi.reauthPassword(csrf, reauthPassword);
				setReauthPassword('');
			} else if (method === 'totp') {
				await authApi.reauthTotp(csrf, reauthCode);
				setReauthCode('');
			} else {
				const options = await authApi.reauthPasskeyOptions(csrf);
				const response = await startAuthentication({ optionsJSON: options });
				await authApi.reauthPasskeyVerify(csrf, options.challenge, response);
			}
			setPending(null);
			await action();
		} catch (error) {
			if (method === 'passkey') warnPasskeyFailure('reauth', error);
			setToast({ kind: 'error', text: describeAuthError(error, t, method === 'passkey' ? 'passkey' : undefined) });
		} finally {
			setBusy(false);
		}
	};

	// A re-entry can only use a method that is switched on, and not one the action switches off
	const offeredMethods = (exclude: Method | null): Method[] => {
		if (!status) return [];
		const all: Method[] = ['password', 'totp', 'passkey'];
		return all.filter((method) => method !== exclude && status.methods[method].enabled);
	};

	const toggle = (method: Method, enabled: boolean) =>
		attempt((token) => authApi.setMethod(token, method, enabled), enabled ? null : method);

	const registerPasskey = (label: string) => {
		// Whether this is the first passkey (and so switches the method on) is known from what is on screen now
		const first = !status?.methods.passkey.configured;
		return attempt(
			async (token) => {
				const options = await authApi.passkeyRegisterOptions(token);
				const response = await startRegistration({ optionsJSON: options });
				const registered = await authApi.passkeyRegisterVerify(token, options.challenge, response, label);
				// The first passkey replaces the session: carry on with the new token the server sent with it
				if (registered.csrfToken && registered.security) return { csrfToken: registered.csrfToken, security: registered.security };
			},
			null,
			() => t(first ? 'security.passkeyDone' : 'security.passkeyAdded'),
			'passkey',
		);
	};

	// The label is chosen before the ceremony (add) or before the rename call, so the
	// value survives a re-entry round-trip through the pending action below.
	const [labelDialog, setLabelDialog] = useState<{ mode: 'add'; initial: string } | { mode: 'rename'; id: string; initial: string } | null>(
		null,
	);

	const openAddPasskey = (): void => setLabelDialog({ mode: 'add', initial: defaultPasskeyLabel() });

	const openRenamePasskey = (id: string, current: string): void => setLabelDialog({ mode: 'rename', id, initial: current });

	const confirmLabelDialog = (label: string): void => {
		if (!labelDialog) return;
		const target = labelDialog;
		setLabelDialog(null);
		if (target.mode === 'rename') {
			if (label === target.initial) return;
			attempt(
				async (token) => {
					await authApi.renamePasskey(token, target.id, label);
				},
				null,
				() => t('security.passkeyRenamed'),
			);
		} else {
			registerPasskey(label);
		}
	};

	const [pendingRemove, setPendingRemove] = useState<{ id: string; label: string } | null>(null);

	const removePasskey = (id: string) => {
		// Removing the last passkey switches the method off, so a passkey cannot be what confirms it
		const last = (status?.methods.passkey.credentials.length ?? 0) <= 1;
		attempt((token) => authApi.passkeyRemove(token, id), last ? 'passkey' : null);
	};

	const submitTotpCode = () => {
		const replacing = Boolean(status?.methods.totp.configured);
		return attempt(
			async (token) => {
				if (!totpSetup) return;
				try {
					const rotated = await authApi.totpConfirm(token, totpSetup.challenge, totpCode);
					setTotpSetup(null);
					setTotpCode('');
					return rotated;
				} catch (error) {
					if (error instanceof AuthRequestError && error.code === 'CHALLENGE_INVALID') {
						// Too many wrong codes, or the setup timed out: the QR on screen is dead, so it is removed
						// instead of being left to mislead; the message tells the owner to start again
						setTotpSetup(null);
					}
					// A wrong code keeps the same QR on screen: the key is still good, only the code has to be typed again
					setTotpCode('');
					throw error;
				}
			},
			null,
			() => t(replacing ? 'security.totpReplaced' : 'security.totpDone'),
		);
	};

	// Why a method's switch cannot be used: it was never set up, or it is the only way left to sign in
	const lockReason = (method: Method): string | null => {
		if (!status) return null;
		const item = status.methods[method];
		const enabledCount = Object.values(status.methods).filter((entry) => entry.enabled).length;
		if (item.enabled && enabledCount <= 1) return t('code.LAST_AUTH_METHOD');
		return null;
	};

	// A method that is not set up has nothing to switch: the one call to action is its "set up" button
	const methodToggle = (method: Method, label: string) =>
		!status || (!status.methods[method].enabled && !status.methods[method].configured) ? null : (
			<Toggle
				checked={status?.methods[method].enabled ?? false}
				onChange={(enabled) => toggle(method, enabled)}
				label={t('security.switchLabel', { name: label })}
				disabled={busy || lockReason(method) !== null}
				title={lockReason(method) ?? undefined}
			/>
		);

	if (!status) {
		return (
			<PageCard title={t('security.title')} icon={<UserIcon width={20} height={20} />}>
				<p className="text-gray-600">{toast?.text ?? t('common.loading')}</p>
			</PageCard>
		);
	}

	return (
		<PageCard title={t('security.title')} icon={<UserIcon width={20} height={20} />}>
			<div ref={attentionRef} className="scroll-mt-2">
				{toast && <Toast kind={toast.kind} text={toast.text} onClose={() => setToast(null)} position="top" />}
				<p className="mb-4 text-xs text-gray-600">{t('security.independentNote')}</p>

				{pending && (
					<section className="mb-4 space-y-3 rounded-xl border border-amber-300 bg-amber-50 p-4">
						<p className="text-sm text-gray-800">
							{pending.exclude ? t('security.confirmTitleOther', { method: t(`method.${pending.exclude}`) }) : t('security.confirmTitle')}
						</p>
						{offeredMethods(pending.exclude).map((method) => {
							if (method === 'password') {
								return (
									<form
										key={method}
										className="flex gap-2"
										onSubmit={(event) => {
											event.preventDefault();
											reenter('password', pending.run);
										}}
									>
										<input
											type="password"
											aria-label={t('auth.password')}
											value={reauthPassword}
											onChange={(event) => setReauthPassword(event.target.value)}
											className="flex-1 border border-gray-300 rounded-lg px-3 py-2 text-sm"
										/>
										<Button variant="primary" size="lg" htmlType="submit" disabled={busy}>
											{t('security.confirmPassword')}
										</Button>
									</form>
								);
							}
							if (method === 'totp') {
								return (
									<div key={method} className="space-y-1">
										<form
											className="flex gap-2"
											onSubmit={(event) => {
												event.preventDefault();
												reenter('totp', pending.run);
											}}
										>
											<input
												inputMode="numeric"
												aria-label={t('auth.code')}
												maxLength={6}
												value={reauthCode}
												onChange={(event) => setReauthCode(event.target.value)}
												className="flex-1 border border-gray-300 rounded-lg px-3 py-2 text-sm"
											/>
											<Button variant="primary" size="lg" htmlType="submit" disabled={busy}>
												{t('security.confirmAuthenticator')}
											</Button>
										</form>
										<p className="text-xs text-gray-600">{t('security.totpWait')}</p>
									</div>
								);
							}
							return (
								<Button variant="secondary" size="lg" disabled={busy} onClick={() => reenter('passkey', pending.run)}>
									{t('security.confirmPasskey')}
								</Button>
							);
						})}
						<button type="button" onClick={() => setPending(null)} className="text-sm text-gray-600 underline">
							{t('common.cancel')}
						</button>
					</section>
				)}
			</div>

			<Section
				title={t('auth.password')}
				icon={<LockIcon />}
				label={statusLabel(status.methods.password, t)}
				control={methodToggle('password', t('auth.password'))}
				hint={lockReason('password')}
			>
				<form
					className="space-y-2"
					onSubmit={(event) => {
						event.preventDefault();
						const next = newPassword;
						const confirm = confirmPassword;
						setNewPassword('');
						setConfirmPassword('');
						attempt((token) => authApi.changePassword(token, next, confirm));
					}}
				>
					<input
						type="password"
						aria-label={t('security.newPassword')}
						aria-describedby="new-password-help"
						placeholder={t('security.newPassword')}
						autoComplete="new-password"
						value={newPassword}
						onChange={(event) => setNewPassword(event.target.value)}
						className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
					/>
					<p id="new-password-help" className="text-xs text-gray-600">
						{t('security.newPasswordHelp')}
					</p>
					<input
						type="password"
						aria-label={t('security.confirmNewPassword')}
						placeholder={t('security.confirmNewPassword')}
						autoComplete="new-password"
						value={confirmPassword}
						onChange={(event) => setConfirmPassword(event.target.value)}
						className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
					/>
					<Button variant="secondary" size="lg" htmlType="submit" disabled={busy}>
						{t('security.changePassword')}
					</Button>
					<p className="text-xs text-gray-500">{t('security.changeNote')}</p>
				</form>
			</Section>

			<Section
				title={t('security.authenticatorSection')}
				icon={<PhoneIcon />}
				label={statusLabel(status.methods.totp, t)}
				control={methodToggle('totp', t('security.authenticatorSection'))}
				hint={lockReason('totp')}
			>
				<p className="mb-3 text-xs text-gray-600">{t('security.totpNote')}</p>
				{!totpSetup ? (
					<Button
						variant="secondary"
						size="lg"
						disabled={busy}
						onClick={() =>
							attempt(async (token) => {
								const prepared = await authApi.totpPrepare(token);
								setTotpSetup({ challenge: prepared.challenge, otpauthUri: prepared.otpauthUri });
							})
						}
					>
						{status.methods.totp.configured ? t('security.replaceAuthenticator') : t('security.setUpAuthenticator')}
					</Button>
				) : (
					<div ref={totpRef} className="scroll-mt-2 space-y-2">
						<p className="text-sm text-gray-700">{t('security.scanQr')}</p>
						<QrCode value={totpSetup.otpauthUri} label={t('security.qrLabel')} />
						<ManualKey otpauthUri={totpSetup.otpauthUri} />
						<p className="text-sm text-gray-700">{t('security.addKey')}</p>
						<form
							className="flex gap-2"
							onSubmit={(event) => {
								event.preventDefault();
								submitTotpCode();
							}}
						>
							<input
								inputMode="numeric"
								aria-label={t('security.newCode')}
								maxLength={6}
								value={totpCode}
								onChange={(event) => setTotpCode(event.target.value)}
								className="flex-1 border border-gray-300 rounded-lg px-3 py-2 text-sm"
							/>
							<Button variant="primary" size="lg" htmlType="submit" disabled={busy}>
								{t('security.confirmCode')}
							</Button>
						</form>
						<button type="button" onClick={() => setTotpSetup(null)} className="text-sm text-gray-600 underline">
							{t('security.cancelSetup')}
						</button>
					</div>
				)}
			</Section>

			<Section
				title={t('security.passkeysSection')}
				icon={<FingerprintIcon />}
				label={statusLabel(status.methods.passkey, t)}
				control={methodToggle('passkey', t('security.passkeysSection'))}
				hint={lockReason('passkey')}
			>
				<ul className="mb-3 space-y-2 empty:hidden">
					{status.methods.passkey.credentials.map((credential) => (
						<li key={credential.id} className="flex items-center justify-between gap-2 text-sm">
							<span>
								{credential.label}
								<span className="text-gray-500">
									{' '}
									· {t('security.added', { date: new Date(credential.createdAt * 1000).toLocaleDateString(locale) })}
									{credential.lastUsedAt
										? ` · ${t('security.lastUsed', { date: new Date(credential.lastUsedAt * 1000).toLocaleDateString(locale) })}`
										: ''}
								</span>
							</span>
							<span className="flex shrink-0 items-center">
								<IconButton
									label={t('security.renamePasskey')}
									onClick={() => openRenamePasskey(credential.id, credential.label)}
									disabled={busy}
									align="right"
									className="[--iconbtn-size:1.75rem]"
								>
									<EditIcon />
								</IconButton>
								<IconButton
									label={t('security.removePasskey')}
									onClick={() => setPendingRemove({ id: credential.id, label: credential.label })}
									disabled={busy}
									align="right"
									className="[--iconbtn-size:1.75rem]"
								>
									<TrashIcon width={20} height={20} className="text-red-600" />
								</IconButton>
							</span>
						</li>
					))}
				</ul>
				<Button variant="secondary" size="lg" disabled={busy} onClick={openAddPasskey}>
					{t('security.addPasskey')}
				</Button>
				<p className="mt-2 text-xs text-gray-500">{t('security.passkeyNote')}</p>
			</Section>

			<button
				type="button"
				onClick={async () => {
					try {
						await authApi.logout(csrf);
						onSignedOut();
					} catch (error) {
						setToast({ kind: 'error', text: describeAuthError(error, t) });
					}
				}}
				className="flex w-full items-center justify-center gap-2 rounded-lg border border-gray-300 py-2.5 text-sm font-medium text-gray-700 hover:bg-gray-50"
			>
				<LogOutIcon width={16} height={16} />
				{t('upload.signOut')}
			</button>
			{pendingRemove && (
				<ConfirmDialog
					title={t('security.removePasskey')}
					message={t('security.removeConfirm', { label: pendingRemove.label })}
					confirmLabel={t('common.remove')}
					cancelLabel={t('common.cancel')}
					danger
					busy={busy}
					onConfirm={() => {
						const target = pendingRemove;
						setPendingRemove(null);
						removePasskey(target.id);
					}}
					onCancel={() => setPendingRemove(null)}
				/>
			)}
			{labelDialog && (
				<PromptDialog
					title={t(labelDialog.mode === 'add' ? 'security.addPasskey' : 'security.renamePasskey')}
					label={t('security.passkeyLabel')}
					initial={labelDialog.initial}
					maxLength={64}
					busy={busy}
					onSubmit={confirmLabelDialog}
					onCancel={() => setLabelDialog(null)}
				/>
			)}
		</PageCard>
	);
}

function Section({
	title,
	icon,
	label,
	control,
	hint,
	children,
}: {
	title: string;
	icon: ReactNode;
	label: string;
	control: ReactNode;
	hint: string | null;
	children: ReactNode;
}) {
	return (
		<section className="mb-4 rounded-xl border border-gray-200 p-4">
			<div className="flex items-center gap-3">
				<span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-gray-100 text-gray-600">{icon}</span>
				<div className="min-w-0 flex-1">
					<h3 className="text-sm font-semibold text-gray-900">{title}</h3>
					<p className="text-xs text-gray-500">{label}</p>
				</div>
				{control}
			</div>
			{hint && <p className="mt-2 text-xs text-gray-500">{hint}</p>}
			<div className="mt-2 border-t border-gray-100 pt-3">{children}</div>
		</section>
	);
}
