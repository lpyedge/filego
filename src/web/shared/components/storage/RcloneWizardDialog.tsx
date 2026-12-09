import { useEffect, useState } from 'react';
import { rcApi, FilesRequestError, type RcWizardStep } from '@/lib/files-api';
import { authApi } from '@/lib/auth-api';
import { Dialog } from '@/components/Dialog';
import { Button, fieldInputClass, fieldTextareaMonoClass, fieldWarnClass } from '@/components/ui';
import { useI18n } from '@/i18n/I18nProvider';

const labels = {
	en: {
		add: 'Connect storage',
		name: 'Display name',
		next: 'Next',
		def: 'Use default',
		cancel: 'Cancel',
		verify: 'Verify root',
		root: 'Relative root (empty = remote root)',
		commit: 'Activate storage',
		resume: 'Reload step',
		failed: 'Operation failed',
		unknown: 'Unknown outcome: reconcile the draft before retrying.',
		done: 'Connected',
		choose: 'Choose backend',
		pending: 'Working…',
		quickTitle: 'Quick import from rclone.conf',
		quickNote: 'Paste a working rclone.conf snippet to create directly, no step-by-step questions. The conversational flow stays above.',
		quickCreate: 'Create from rclone.conf',
		chooseFile: 'Choose file',
	},
	ja: {
		add: 'ストレージ接続',
		name: '表示名',
		next: '次へ',
		def: '既定値を使用',
		cancel: 'キャンセル',
		verify: 'ルート確認',
		root: '相対ルート（空欄はリモートルート）',
		commit: 'ストレージを登録',
		resume: 'ステップ再取得',
		failed: '操作に失敗しました',
		unknown: '結果が不明です。再試行前に下書きを確認してください。',
		done: '接続済み',
		choose: 'バックエンドを選択',
		pending: '処理中…',
		quickTitle: 'rclone.confから快捷导入',
		quickNote: '動作するrclone.confの断片を貼り付けて直接作成できます。対話式は上に残ります。',
		quickCreate: 'rclone.confから作成',
		chooseFile: 'ファイルを選択',
	},
	'zh-Hant': {
		add: '連接儲存空間',
		name: '顯示名稱',
		next: '下一步',
		def: '使用預設值',
		cancel: '取消',
		verify: '驗證根目錄',
		root: '相對根目錄（空白為遠端根目錄）',
		commit: '啟用儲存空間',
		resume: '重新取得步驟',
		failed: '操作失敗',
		unknown: '結果不明，請先核對草稿再重試。',
		done: '已連接',
		choose: '選擇後端',
		pending: '處理中…',
		quickTitle: 'rclone.conf快捷导入',
		quickNote: '粘贴别处可用的 rclone.conf 片段，直接创建，无需逐题问答。对话式仍保留在上方。',
		quickCreate: '从 rclone.conf 创建',
		chooseFile: '选择文件',
	},
};

// Conversational + quick-import wizard for adding an rclone provider.
// Rendered as a modal by the providers page next to Add provider.
export function RcloneWizardDialog({
	csrfToken,
	onClose,
	onChanged,
}: {
	csrfToken: string;
	onClose: () => void;
	onChanged: () => void | Promise<void>;
}) {
	const { locale, t: i18nT } = useI18n();
	const t = labels[locale];
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState('');
	const [reauthPassword, setReauthPassword] = useState('');
	const [pendingTask, setPendingTask] = useState<null | (() => Promise<void>)>(null);
	const [providers, setProviders] = useState<{ name: string }[]>([]);
	const [backend, setBackend] = useState('');
	const [name, setName] = useState('');
	const [step, setStep] = useState<RcWizardStep>();
	const [value, setValue] = useState('');
	const [root, setRoot] = useState('');
	const [confText, setConfText] = useState('');
	const [confError, setConfError] = useState('');

	useEffect(() => {
		let active = true;
		void rcApi
			.providers()
			.then((list) => {
				if (!active) return;
				setProviders(list.providers);
				setBackend(list.providers[0]?.name ?? '');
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
				setPendingTask(() => task);
				setError('REAUTH_REQUIRED');
			} else {
				setError(e instanceof FilesRequestError ? e.code : 'STORAGE_UNAVAILABLE');
			}
		} finally {
			setBusy(false);
		}
	};
	const doReauthAndRetry = async () => {
		if (!reauthPassword || !pendingTask) return;
		setBusy(true);
		setError('');
		try {
			await authApi.reauthPassword(csrfToken, reauthPassword);
			setReauthPassword('');
			const retry = pendingTask;
			setPendingTask(null);
			await retry();
		} catch (e) {
			setError(e instanceof FilesRequestError ? e.code : 'STORAGE_UNAVAILABLE');
		} finally {
			setBusy(false);
		}
	};
	const accept = (next: RcWizardStep) => {
		setStep(next);
		setValue('');
	};
	const answer = (useDefault: boolean) => {
		if (!step) return;
		const submitted = value;
		setValue('');
		return run(async () => {
			accept(
				await rcApi.advance(csrfToken, step.sessionId, 'answer', {
					expectedStep: step.step,
					revision: step.revision,
					requestId: crypto.randomUUID(),
					...(useDefault ? { useDefault: true } : { value: submitted }),
				}),
			);
		});
	};
	const action = (kind: 'verify' | 'commit' | 'cancel') => {
		if (!step) return;
		return run(async () => {
			const next = await rcApi.advance(csrfToken, step.sessionId, kind, {
				revision: step.revision,
				...(kind === 'verify' ? { root } : {}),
			});
			accept(next);
			if (next.phase === 'CONNECTED') await onChanged();
		});
	};
	const importConfAndCreate = () =>
		run(async () => {
			setConfError('');
			try {
				await rcApi.import(csrfToken, {
					content: confText,
					displayName: name.trim() || undefined,
					root: root.trim().replace(/^\/+/, '').replace(/\/+$/, ''),
				});
				onClose();
				await onChanged();
			} catch (e) {
				setConfError(e instanceof FilesRequestError ? e.code : 'STORAGE_UNAVAILABLE');
			}
		});
	const q = step?.question;
	return (
		<Dialog title={t.add} onClose={onClose}>
			{error && (
				<p role="alert" className="mb-2 text-xs text-red-700">
					{t.failed} ({error})
				</p>
			)}
			{pendingTask && (
				<form
					className="mb-2 flex gap-2 text-xs"
					onSubmit={(e) => {
						e.preventDefault();
						void doReauthAndRetry();
					}}
				>
					<input
						type="password"
						value={reauthPassword}
						onChange={(e) => setReauthPassword(e.target.value)}
						placeholder={i18nT('auth.password')}
						aria-label={i18nT('auth.password')}
						className={fieldWarnClass}
					/>
					<button
						type="submit"
						disabled={busy || !reauthPassword}
						className="rounded-md border border-gray-300 border-amber-400 bg-amber-50 px-2 py-1 text-xs hover:bg-gray-100 disabled:opacity-50"
					>
						{i18nT('security.confirmPassword')}
					</button>
				</form>
			)}
			{!step && (
				<div className="space-y-2 text-xs">
					<label>
						{t.choose}
						<select className={fieldInputClass} value={backend} onChange={(e) => setBackend(e.target.value)}>
							{providers.map((p) => (
								<option key={p.name}>{p.name}</option>
							))}
						</select>
					</label>
					<label>
						{t.name}
						<input className={fieldInputClass} value={name} onChange={(e) => setName(e.target.value)} maxLength={100} />
					</label>
					<Button
						size="sm"
						disabled={busy || !backend || !name.trim()}
						onClick={() => void run(async () => accept(await rcApi.start(csrfToken, backend, name)))}
					>
						{t.next}
					</Button>
					<details className="rounded-md bg-gray-50 px-2 py-1.5">
						<summary className="cursor-pointer font-medium">{t.quickTitle}</summary>
						<div className="mt-2 space-y-2">
							<p className="text-gray-600">{t.quickNote}</p>
							<textarea
								className={fieldTextareaMonoClass}
								rows={5}
								value={confText}
								onChange={(e) => {
									setConfText(e.target.value);
									setConfError('');
								}}
								placeholder="[myremote]&#10;type = s3&#10;…"
								spellCheck={false}
							/>
							<div className="flex flex-wrap items-center gap-2">
								<Button size="sm" disabled={busy || !confText.trim()} onClick={() => void importConfAndCreate()}>
									{t.quickCreate}
								</Button>
								<label className="rounded-md border border-gray-300 px-2 py-1 text-xs hover:bg-gray-100">
									{t.chooseFile}
									<input
										type="file"
										accept=".conf,.ini,.txt"
										className="hidden"
										onChange={async (e) => {
											const file = e.target.files?.[0];
											if (!file) return;
											setConfText(await file.text());
											setConfError('');
											e.target.value = '';
										}}
									/>
								</label>
								{confError && (
									<span role="alert" className="text-red-700">
										{t.failed} ({confError})
									</span>
								)}
							</div>
						</div>
					</details>
				</div>
			)}
			{step && (
				<div className="space-y-2 border-t pt-2 text-xs">
					<p className="font-medium">
						{step.step ?? ''} · {step.phase}
					</p>
					{step.error && <p role="alert">{step.error}</p>}
					{step.phase === 'QUESTION' && q && (
						<>
							<p className="whitespace-pre-wrap break-all">{q.help}</p>
							<label>
								{q.field}
								{q.exclusive || q.kind === 'boolean' ? (
									<select className={fieldInputClass} value={value} onChange={(e) => setValue(e.target.value)}>
										<option value="">—</option>
										{q.choices.map((c) => (
											<option key={c.value} value={c.value}>
												{c.label}
											</option>
										))}
									</select>
								) : (
									<input
										className={fieldInputClass}
										type={q.kind === 'password' ? 'password' : q.kind === 'number' ? 'number' : 'text'}
										autoComplete="off"
										value={value}
										onChange={(e) => setValue(e.target.value)}
									/>
								)}
							</label>
							{!q.exclusive && q.choices.length > 0 && (
								<select className={fieldInputClass} value="" onChange={(e) => setValue(e.target.value)}>
									<option value="">—</option>
									{q.choices.map((c) => (
										<option key={c.value} value={c.value}>
											{c.label}
										</option>
									))}
								</select>
							)}
							<Button size="sm" disabled={busy || (q.required && !value)} onClick={() => void answer(false)}>
								{t.next}
							</Button>{' '}
							{q.hasDefault && (
								<Button size="sm" disabled={busy} onClick={() => void answer(true)}>
									{t.def}
								</Button>
							)}
						</>
					)}
					{['VERIFY', 'READY'].includes(step.phase) && (
						<>
							<label>
								{t.root}
								<input className={fieldInputClass} value={root} onChange={(e) => setRoot(e.target.value)} />
							</label>
							<Button size="sm" disabled={busy} onClick={() => void action('verify')}>
								{t.verify}
							</Button>
							{step.phase === 'READY' && (
								<Button size="sm" disabled={busy || root.replace(/\/$/, '') !== (step.root ?? '')} onClick={() => void action('commit')}>
									{t.commit}
								</Button>
							)}
						</>
					)}
					{step.phase === 'UNKNOWN' && <p role="alert">{t.unknown}</p>}
					{step.phase === 'CONNECTED' && (
						<p>
							{t.done}: {step.storageId}
						</p>
					)}
					{!['CONNECTED', 'CANCELLED', 'UNKNOWN', 'COMMITTING'].includes(step.phase) && (
						<Button size="sm" disabled={busy} onClick={() => void action('cancel')}>
							{t.cancel}
						</Button>
					)}
					{['CONNECTED', 'CANCELLED'].includes(step.phase) ? (
						<Button size="sm" onClick={onClose}>
							{t.done}
						</Button>
					) : (
						<Button size="sm" disabled={busy} onClick={() => void run(async () => accept(await rcApi.step(step.sessionId)))}>
							{t.resume}
						</Button>
					)}
				</div>
			)}
			{busy && <p role="status">{t.pending}</p>}
		</Dialog>
	);
}
