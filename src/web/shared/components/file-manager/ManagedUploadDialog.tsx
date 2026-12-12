import { useState, useSyncExternalStore } from 'react';
import { Dialog } from '@/components/Dialog';
import { TransferStatusGlyph } from '@/components/TransferStatus';
import { useFormatBytes } from '@/hooks/useFormatBytes';
import { useI18n } from '@/i18n/I18nProvider';
import { cancelManagedUpload, clearManagedUploadHistory, getUploadActivity, subscribeToUploads } from '@/lib/upload-activity';
import { Button } from '@/components/ui';

export function ManagedUploadDialog({ onClose }: { onClose: () => void }) {
	const { t, locale } = useI18n();
	const { active, history } = useSyncExternalStore(subscribeToUploads, getUploadActivity);
	const [clearFailed, setClearFailed] = useState(false);
	const formatBytes = useFormatBytes();
	const phase = active?.cancelling
		? t('progress.cancelling')
		: active?.phase === 'saving'
			? t('progress.finishing')
			: t('progress.uploading');
	const percentage = active && active.total > 0 ? Math.floor((active.loaded / active.total) * 100) : undefined;
	const date = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' });

	return (
		<Dialog title={t('myfiles.uploadActivity')} size="sm" onClose={onClose}>
			{active && (
				<section aria-label={t('myfiles.activeUpload')} className="space-y-2">
					<div className="flex flex-wrap items-center justify-between gap-2">
						<p role="status" className="flex items-center gap-2 text-sm font-semibold text-gray-900">
							<TransferStatusGlyph status="running" size={16} />
							{phase}
						</p>
						<Button size="sm" disabled={active.cancelling || active.phase === 'saving'} onClick={cancelManagedUpload}>
							{t('myfiles.cancelUpload')}
						</Button>
					</div>
					{active.label && <p className="break-words text-sm text-gray-800">{active.label}</p>}
					<p className="break-all text-sm text-gray-700">
						{active.provider} · /{active.directory}
					</p>
					<progress aria-label={t('myfiles.activeUpload')} max={100} value={percentage} className="block h-2 w-full accent-blue-600" />
					<div className="flex flex-wrap justify-between gap-x-3 text-xs tabular-nums text-gray-700">
						<span>{t('myfiles.uploadSavedCount', { done: active.committedFiles, total: active.fileCount })}</span>
						{percentage !== undefined && <span>{`${formatBytes(active.loaded)} / ${formatBytes(active.total)} · ${percentage}%`}</span>}
					</div>
				</section>
			)}

			{history.length > 0 && (
				<section aria-label={t('myfiles.uploadHistory')} className={active ? 'mt-5 border-t border-gray-200 pt-4' : undefined}>
					<div className="flex flex-wrap items-center justify-between gap-2">
						<h3 className="text-sm font-semibold text-gray-900">{t('myfiles.uploadHistory')}</h3>
						<Button size="sm" onClick={() => setClearFailed(!clearManagedUploadHistory())}>
							{t('myfiles.clearUploadHistory')}
						</Button>
					</div>
					<p className="mt-1 text-xs text-gray-700">{t('myfiles.uploadHistoryLocal')}</p>
					{clearFailed && (
						<p role="alert" className="mt-2 text-sm text-red-700">
							{t('myfiles.clearUploadHistoryFailed')}
						</p>
					)}
					<ul className="mt-2 max-h-64 divide-y divide-gray-100 overflow-y-auto">
						{history.map((record) => {
							const glyph = record.status === 'success' ? 'done' : record.status === 'cancelled' ? 'skipped' : 'failed';
							const status =
								record.status === 'success'
									? t('myfiles.folderUploadDone')
									: record.status === 'partial'
										? t('myfiles.uploadPartiallyComplete')
										: record.status === 'cancelled'
											? t('myfiles.uploadCancelled')
											: t('myfiles.folderUploadFailed');
							return (
								<li key={record.id} className="flex items-start gap-2 py-2">
									<span className="mt-0.5">
										<TransferStatusGlyph status={glyph} size={16} />
									</span>
									<div className="min-w-0 space-y-0.5">
										{record.label && <p className="break-words text-sm font-medium text-gray-900">{record.label}</p>}
										<p className="break-all text-xs text-gray-700">
											{record.provider} · /{record.path}
										</p>
										<p className="text-xs text-gray-700">
											{status} · {t('progress.items', { count: record.fileCount })} · {date.format(record.finishedAt)}
										</p>
									</div>
								</li>
							);
						})}
					</ul>
				</section>
			)}
			{history.length === 0 && (
				<p role="status" className={`text-sm text-gray-700${active ? ' mt-5 border-t border-gray-200 pt-4' : ''}`}>
					{t('myfiles.uploadHistoryEmpty')}
				</p>
			)}
		</Dialog>
	);
}
