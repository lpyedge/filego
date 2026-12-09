import { useState } from 'react';
import { startAuthentication } from '@simplewebauthn/browser';
import { authApi, AuthMethodsStatus } from '@/lib/auth-api';
import { describeAuthError, warnPasskeyFailure } from '@/lib/auth-errors';
import { useI18n } from '@/i18n/I18nProvider';
import { Button } from '@/components/ui';

interface AuthMethodPickerProps {
	status: AuthMethodsStatus;
	onSignedIn: (csrfToken: string) => void;
}

// Explains a failed attempt in the current language. Lockouts show how long to wait, so the page never looks stuck.
// Server text is never shown: the code is looked up in the local table, and anything unknown gets a generic line.
// Passkey ceremonies get the plain sign-in failure line instead of technical verify messages:
// whether the authenticator, the browser or the check refused, the next step is always to try again.
export { describeAuthError } from '@/lib/auth-errors';

export function AuthMethodPicker({ status, onSignedIn }: AuthMethodPickerProps) {
	const { t } = useI18n();
	const [password, setPassword] = useState('');
	const [code, setCode] = useState('');
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const run = async (action: () => Promise<string>, errorContext?: 'passkey') => {
		setBusy(true);
		setError(null);
		try {
			onSignedIn(await action());
		} catch (caught) {
			if (errorContext === 'passkey') warnPasskeyFailure('sign-in', caught);
			setError(describeAuthError(caught, t, errorContext));
		} finally {
			setBusy(false);
		}
	};

	// No owner yet: the page says why, and never offers to create one
	if (status.setup !== 'ready') {
		const messages = {
			initializing: 'auth.setupInitializing',
			'password-missing': 'auth.setupPasswordMissing',
			'recovery-required': 'auth.setupRecoveryRequired',
			failed: 'auth.setupFailed',
		} as const;
		return (
			<div className="space-y-3">
				<p role="alert" className="text-sm text-gray-700">
					{t(messages[status.setup])}
				</p>
				{(status.setup === 'initializing' || status.setup === 'failed') && (
					<button
						type="button"
						onClick={() => window.location.reload()}
						className="w-full py-2 border border-gray-300 rounded-lg text-sm text-gray-800 hover:bg-gray-50"
					>
						{t('auth.setupRetry')}
					</button>
				)}
			</div>
		);
	}

	const { password: passwordOn, totp: totpOn, passkey: passkeyOn } = status.methods;
	if (!passwordOn.enabled && !totpOn.enabled && !passkeyOn.enabled) {
		// Fail closed: with no usable method the page never falls back to open uploads
		return <p className="text-sm text-gray-700">{t('auth.noMethod')}</p>;
	}

	return (
		<div className="space-y-6">
			{passwordOn.enabled && (
				<form
					className="space-y-3"
					onSubmit={(event) => {
						event.preventDefault();
						const entered = password;
						setPassword('');
						run(async () => (await authApi.loginPassword(entered)).csrfToken);
					}}
				>
					<label className="block text-sm font-medium text-gray-700">
						{t('auth.password')}
						<input
							type="password"
							autoComplete="current-password"
							value={password}
							onChange={(event) => setPassword(event.target.value)}
							className="mt-1 w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
							required
						/>
					</label>
					<Button variant="primary" size="lg" className="w-full" htmlType="submit" disabled={busy}>
						{t('auth.passwordSubmit')}
					</Button>
				</form>
			)}

			{totpOn.enabled && (
				<form
					className="space-y-3"
					onSubmit={(event) => {
						event.preventDefault();
						const entered = code;
						setCode('');
						run(async () => (await authApi.loginTotp(entered)).csrfToken);
					}}
				>
					<label className="block text-sm font-medium text-gray-700">
						{t('auth.code')}
						<input
							inputMode="numeric"
							autoComplete="one-time-code"
							maxLength={6}
							value={code}
							onChange={(event) => setCode(event.target.value)}
							className="mt-1 w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
							required
						/>
					</label>
					<Button variant="primary" size="lg" className="w-full" htmlType="submit" disabled={busy}>
						{t('auth.codeSubmit')}
					</Button>
				</form>
			)}

			{passkeyOn.enabled && (
				<Button
					variant="primary"
					size="lg"
					className="w-full"
					disabled={busy}
					onClick={() =>
						run(async () => {
							const options = await authApi.passkeyLoginOptions();
							const response = await startAuthentication({ optionsJSON: options });
							return (await authApi.passkeyLoginVerify(options.challenge, response)).csrfToken;
						}, 'passkey')
					}
				>
					{t('auth.passkeySubmit')}
				</Button>
			)}

			{error && <p className="text-red-700 text-sm">{error}</p>}
		</div>
	);
}
