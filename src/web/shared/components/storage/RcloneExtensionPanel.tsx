import { useEffect, useState } from 'react';
import { rcApi, FilesRequestError, type RcStatus } from '@/lib/files-api';
import { authApi } from '@/lib/auth-api';
import { Button, fieldWarnClass } from '@/components/ui';
import { useI18n } from '@/i18n/I18nProvider';

const labels = {
	en: {
		title: 'Rclone extension',
		note: 'Optional. Deployment opt-in. Use headless authorization.',
		install: 'Install pinned version',
		enable: 'Enable',
		disable: 'Disable',
		check: 'Check updates',
		refresh: 'Refresh',
		failed: 'Operation failed',
		pending: 'Working…',
	},
	ja: {
		title: 'Rclone 拡張',
		note: 'オプション。デプロイ時の明示的な有効化が必要です。ヘッドレス認証を使用します。',
		install: '固定バージョンをインストール',
		enable: '有効化',
		disable: '無効化',
		check: '更新を確認',
		refresh: '状態更新',
		failed: '操作に失敗しました',
		pending: '処理中…',
	},
	'zh-Hant': {
		title: 'Rclone 擴充',
		note: '選用功能。需部署端明確啟用。請使用無頭授權。',
		install: '安裝固定版本',
		enable: '啟用',
		disable: '停用',
		check: '檢查更新',
		refresh: '重新整理',
		failed: '操作失敗',
		pending: '處理中…',
	},
};

// Status-only panel: install / enable / disable / check. Adding a provider lives
// next to Add provider on the providers page (RcloneWizardDialog).
export function RcloneExtensionPanel({ csrfToken, onChanged }: { csrfToken: string; onChanged: () => void | Promise<void> }) {
	const { locale, t } = useI18n();
	const lt = labels[locale];
	const [status, setStatus] = useState<RcStatus>();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState('');
	const [reauthPassword, setReauthPassword] = useState('');
	const [pendingAction, setPendingAction] = useState<null | (() => Promise<void>)>(null);
	const refresh = async () => setStatus(await rcApi.status());
	useEffect(() => {
		let active = true;
		void rcApi
			.status()
			.then((next) => {
				if (active) setStatus(next);
			})
			.catch(() => {
				if (active) setError('STORAGE_UNAVAILABLE');
			});
		return () => {
			active = false;
		};
	}, []);
	const run = async (task: () => Promise<void>) => {
		setBusy(true);
		setError('');
		try {
			await task();
		} catch (e) {
			if (e instanceof FilesRequestError && e.code === 'REAUTH_REQUIRED') {
				setPendingAction(() => task);
				setError('REAUTH_REQUIRED');
			} else {
				setError(e instanceof FilesRequestError ? e.code : 'STORAGE_UNAVAILABLE');
			}
		} finally {
			setBusy(false);
		}
	};
	const doReauthAndRetry = async () => {
		if (!reauthPassword || !pendingAction) return;
		setBusy(true);
		setError('');
		try {
			await authApi.reauthPassword(csrfToken, reauthPassword);
			setReauthPassword('');
			const retry = pendingAction;
			setPendingAction(null);
			await retry();
		} catch (e) {
			setError(e instanceof FilesRequestError ? e.code : 'STORAGE_UNAVAILABLE');
		} finally {
			setBusy(false);
		}
	};
	const change = (action: 'install' | 'enable' | 'disable' | 'check-update') =>
		run(async () => {
			const next = await rcApi.change(csrfToken, action);
			if (action === 'check-update') setStatus(next);
			else await refresh();
			await onChanged();
		});
	return (
		<section className="space-y-2 text-xs" aria-label={lt.title}>
			<p>{lt.note}</p>
			<p>
				{status?.version ?? '—'} · {status?.phase ?? '—'} {status?.latest ? ` · ${status.latest}` : ''}
			</p>
			{error && (
				<p role="alert" className="text-red-700">
					{lt.failed} ({error})
				</p>
			)}
			{pendingAction && (
				<form
					className="flex gap-2"
					onSubmit={(e) => {
						e.preventDefault();
						void doReauthAndRetry();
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
						className="rounded-md border border-gray-300 border-amber-400 bg-amber-50 px-2 py-1 text-xs hover:bg-gray-100 disabled:opacity-50"
					>
						{t('security.confirmPassword')}
					</button>
				</form>
			)}
			<div className="flex flex-wrap gap-1">
				<Button size="sm" disabled={busy} onClick={() => void run(refresh)}>
					{lt.refresh}
				</Button>
				<Button size="sm" disabled={busy || !status?.supported || status.enabled} onClick={() => void change('install')}>
					{lt.install}
				</Button>
				<Button
					size="sm"
					disabled={busy || !status?.installed || !status.permitted || status.enabled}
					onClick={() => void change('enable')}
				>
					{lt.enable}
				</Button>
				<Button size="sm" disabled={busy || !(status?.enabled || status?.desired)} onClick={() => void change('disable')}>
					{lt.disable}
				</Button>
				<Button size="sm" disabled={busy || !status?.supported} onClick={() => void change('check-update')}>
					{lt.check}
				</Button>
			</div>
			{busy && <p role="status">{lt.pending}</p>}
		</section>
	);
}
