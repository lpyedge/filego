import { PageCard } from '@/components/PageCard';
import { useCallback, useEffect, useState } from 'react';
import { Dialog } from '@/components/Dialog';
import { IconButton } from '@/components/IconButton';
import { Toast } from '@/components/Toast';
import { CheckCircleIcon, ClockIcon, HistoryIcon, ListIcon, RetryIcon, SkipIcon, SpinnerIcon, XCircleIcon } from '@/components/Icons';
import { RowRemoveButton } from '@/components/ShareFileTree';
import { Button } from '@/components/ui';
import { ProgressBar, StatusBadge } from '@/components/status';
import { filesApi, type StorageInfo } from '@/lib/files-api';
import { storageDisplayName } from '@/lib/storage-label';
import { codeKeyFor } from '@/lib/errors';
import { useFormatBytes } from '@/hooks/useFormatBytes';
import { useI18n } from '@/i18n/I18nProvider';
import type { MessageKey } from '@/i18n';
import {
	clearFinishedRecords,
	getRunnerMode,
	removeRecord,
	retryAllRecords,
	retryRecords,
	summarizeRecord,
	retryable,
	runOperation,
	stopOperation,
	type OperationFileStatus,
	type OperationRecord,
} from '@/lib/operation-records';
import { useOperationRecords, useOperationRecordsStatus } from '../hooks/useOperationRecords';

export function OperationHistoryButton({ onOpen, current = false }: { onOpen: () => void; current?: boolean }) {
	const { t } = useI18n();
	const records = useOperationRecords();
	const active = records.some((record) => record.active);
	const failed = records.reduce((total, record) => total + summarizeRecord(record).failed + summarizeRecord(record).skipped, 0);
	return (
		<span className="relative inline-flex">
			<IconButton label={t('myfiles.opHistory')} onClick={onOpen} current={current} align="right">
				<HistoryIcon />
			</IconButton>
			{/* Running: a spinning arc for as long as any batch is copying or moving */}
			{active && (
				<span
					role="status"
					aria-label={t('myfiles.opRunning')}
					className="pointer-events-none absolute right-0 top-0 flex h-4 w-4 items-center justify-center rounded-full bg-blue-600 text-white"
				>
					<SpinnerIcon width={11} height={11} strokeWidth={3} className="animate-spin" />
				</span>
			)}
			{/* Unfinished work to retry: the count, in red */}
			{failed > 0 && (
				<span
					aria-label={t('myfiles.opFailedTotal', { count: failed })}
					className="pointer-events-none absolute bottom-0 right-0 flex h-4 min-w-4 items-center justify-center rounded-full bg-red-600 px-1 text-[10px] font-bold leading-none text-white"
				>
					{failed > 99 ? '99+' : failed}
				</span>
			)}
		</span>
	);
}

// One look per file status, used by the filter chips, the group headings and every row, so a color always
// means the same thing: icon + text color for the glyph, a tinted chip, and the border that marks a chosen filter.
const STATUS_VISUAL: Record<
	OperationFileStatus,
	{ Icon: typeof CheckCircleIcon; text: string; chip: string; border: string; spin?: boolean }
> = {
	running: { Icon: SpinnerIcon, text: 'text-blue-600', chip: 'bg-blue-50 text-blue-800', border: 'border-blue-500', spin: true },
	pending: { Icon: ClockIcon, text: 'text-gray-500', chip: 'bg-gray-100 text-gray-700', border: 'border-gray-500' },
	failed: { Icon: XCircleIcon, text: 'text-red-600', chip: 'bg-red-50 text-red-800', border: 'border-red-500' },
	skipped: { Icon: SkipIcon, text: 'text-amber-600', chip: 'bg-amber-50 text-amber-800', border: 'border-amber-500' },
	done: { Icon: CheckCircleIcon, text: 'text-green-600', chip: 'bg-green-50 text-green-800', border: 'border-green-500' },
};

function StatusGlyph({ status, size = 18 }: { status: OperationFileStatus; size?: number }) {
	const { Icon, text, spin } = STATUS_VISUAL[status];
	return <Icon width={size} height={size} className={`shrink-0 ${text}${spin ? ' animate-spin' : ''}`} />;
}

// A record's overall state wears the color of the file status it stands for: running, red as soon as anything
// needs a retry, green when all is done
const recordVisual = (summary: ReturnType<typeof summarizeRecord>): OperationFileStatus =>
	summary.status === 'running' ? 'running' : summary.failed + summary.skipped > 0 ? 'failed' : 'done';

type StatusFilter = 'all' | OperationFileStatus;
const FILTERS: StatusFilter[] = ['all', 'running', 'pending', 'failed', 'skipped', 'done'];
const statusKeys = {
	all: 'myfiles.opAll',
	running: 'myfiles.opRunning',
	pending: 'myfiles.opPending',
	failed: 'myfiles.opFailed',
	skipped: 'myfiles.opSkipped',
	done: 'myfiles.opDone',
	partial: 'myfiles.opPartial',
} as const;
const actionKeys = {
	scan: 'myfiles.opScan',
	mkdir: 'myfiles.opMkdir',
	file: 'myfiles.opFile',
	rmdir: 'myfiles.opRmdir',
	directory: 'myfiles.opDirectory',
} as const;

// Two tabs racing one record answer 409: say what happened instead of the raw code.
const transferRaceKeys: Record<string, MessageKey> = {
	TRANSFER_BUSY: 'myfiles.opTransferBusy',
	TRANSFER_CONFLICT: 'myfiles.opTransferConflict',
	TRANSFER_ACTIVE: 'myfiles.opTransferActive',
};

// Copy / move history as a page. The list lives on the page; the detail is a modal on top.
export function HistoryPage({ csrfToken }: { csrfToken: string }) {
	const { t, locale } = useI18n();
	const records = useOperationRecords();
	const recordsStatus = useOperationRecordsStatus();
	const [storages, setStorages] = useState<StorageInfo[]>([]);
	const [selectedId, setSelectedId] = useState<string | null>(() => records.find((record) => record.active)?.id ?? null);
	const [filter, setFilter] = useState<StatusFilter>('all');
	const [actionError, setActionError] = useState(false);
	useEffect(() => {
		let cancelled = false;
		void filesApi
			.storages()
			.then((list) => {
				if (!cancelled) setStorages(list.storages);
			})
			.catch(() => undefined);
		return () => {
			cancelled = true;
		};
	}, []);
	const nameOf = useCallback(
		(id: string) => {
			const found = storages.find((candidate) => candidate.id === id);
			if (!found) return id;
			return storageDisplayName(found);
		},
		[storages],
	);
	const selected = records.find((record) => record.id === selectedId);
	const active = records.some((record) => record.active);
	// One click retries every unfinished file of every record, one record after another (the queue runs one batch at a time)
	const [retryingAll, setRetryingAll] = useState(false);
	const retryableTotal = records.reduce((total, record) => total + record.files.filter(retryable).length, 0);
	const retryEverything = async () => {
		setRetryingAll(true);
		try {
			await retryAllRecords(csrfToken);
		} catch {
			setActionError(true);
		} finally {
			setRetryingAll(false);
		}
	};
	const retry = (record: OperationRecord, indices?: number[]) => {
		void runOperation(csrfToken, record.id, indices).catch(() => setActionError(true));
	};
	const label = (record: OperationRecord) =>
		`${t(record.kind === 'move' ? 'myfiles.move' : 'myfiles.copy')} · ${nameOf(record.sourceStorageId)} → ${nameOf(record.destStorageId)}${record.destDir ? `/${record.destDir}` : ''}`;
	return (
		<PageCard title={t('myfiles.opHistory')} icon={<HistoryIcon width={20} height={20} />}>
			{actionError && <Toast kind="error" text={t('myfiles.actionFailed')} onClose={() => setActionError(false)} position="top" />}
			{recordsStatus === 'error' && (
				<div className="py-4 text-center text-sm text-red-700">
					<p>{t('myfiles.opLoadFailed')}</p>
					<Button onClick={() => void retryRecords()}>{t('upload.retry')}</Button>
				</div>
			)}
			{records.length === 0 && recordsStatus === 'loading' ? (
				<p className="py-6 text-center text-sm text-gray-500">{t('common.loading')}</p>
			) : records.length === 0 && recordsStatus === 'ready' ? (
				<p className="py-6 text-center text-sm text-gray-500">{t('myfiles.opHistoryEmpty')}</p>
			) : records.length > 0 ? (
				<>
					<div className="mb-2 flex items-center justify-between gap-2">
						<p className="text-xs text-gray-500" aria-live="polite">
							{t('myfiles.opFailedTotal', {
								count: records.reduce((total, record) => total + summarizeRecord(record).failed + summarizeRecord(record).skipped, 0),
							})}
						</p>
						<span className="flex items-center gap-1">
							{retryableTotal > 0 && (
								<IconButton
									label={t('myfiles.opRetryAll')}
									onClick={() => void retryEverything()}
									disabled={active || retryingAll}
									align="right"
									className="[--iconbtn-size:2rem]"
								>
									<RetryIcon />
								</IconButton>
							)}
							<Button variant="ghost" size="sm" onClick={() => void clearFinishedRecords(csrfToken).catch(() => setActionError(true))}>
								{t('myfiles.opClearFinished')}
							</Button>
						</span>
					</div>
					<ul className="divide-y divide-gray-100">
						{records.map((record) => {
							const summary = summarizeRecord(record);
							return (
								<li key={record.id} className="py-2">
									<div className="flex items-center gap-2">
										<StatusGlyph status={recordVisual(summary)} size={20} />
										<button
											type="button"
											onClick={() => {
												setSelectedId(record.id);
												setFilter('all');
											}}
											className="min-w-0 flex-1 text-left"
										>
											<span className="block truncate text-sm font-medium text-gray-900">{label(record)}</span>
											<span className="block text-xs text-gray-500">
												{new Date(record.createdAt).toLocaleString(locale)} · {t('myfiles.opSummary', { ...summary })}
											</span>
										</button>
										<StatusBadge
											tone={
												summary.status === 'running'
													? 'blue'
													: summary.status === 'done'
														? 'green'
														: summary.status === 'partial'
															? 'amber'
															: 'red'
											}
										>
											{t(statusKeys[summary.status])}
										</StatusBadge>
										<RowRemoveButton
											label={t('myfiles.opRemove')}
											title={t('myfiles.opRemove')}
											onPress={() => void removeRecord(csrfToken, record.id).catch(() => setActionError(true))}
											disabled={record.active}
											className="shrink-0"
										/>
									</div>
									{record.active && (
										<ProgressBar
											size="sm"
											className="mt-1"
											label={t('myfiles.opRunning')}
											value={summary.done + summary.failed}
											max={summary.total}
										/>
									)}
								</li>
							);
						})}
					</ul>
				</>
			) : null}
			{selected && (
				<Dialog title={label(selected)} onClose={() => setSelectedId(null)}>
					<OperationDetail
						record={selected}
						label={label(selected)}
						filter={filter}
						setFilter={setFilter}
						active={active}
						onStop={() => void stopOperation(csrfToken, selected.id).catch(() => setActionError(true))}
						onRetryOne={(index) => retry(selected, [index])}
						onRetryAll={() => retry(selected)}
					/>
				</Dialog>
			)}
		</PageCard>
	);
}

function OperationDetail({
	record,
	label,
	filter,
	setFilter,
	active,
	onStop,
	onRetryOne,
	onRetryAll,
}: {
	record: OperationRecord;
	label: string;
	filter: StatusFilter;
	setFilter: (filter: StatusFilter) => void;
	active: boolean;
	onStop: () => void;
	onRetryOne: (index: number) => void;
	onRetryAll: () => void;
}) {
	const { t } = useI18n();
	const summary = summarizeRecord(record);
	const items = record.files.map((file, index) => ({ file, index })).filter(({ file }) => filter === 'all' || file.status === filter);
	const bytes = useFormatBytes();
	return (
		<div>
			<p className="text-sm font-medium text-gray-900 break-all">{label}</p>
			<p className="mt-0.5 text-xs text-gray-500" aria-live="polite">
				{t('myfiles.opSummary', { ...summary })} · {t('myfiles.opWaiting', { count: summary.pending + summary.running })}
			</p>
			<ProgressBar
				className="mt-2"
				label={t('myfiles.opHistory')}
				value={summary.done + summary.failed + summary.skipped}
				max={summary.total}
			/>
			<p className="mt-1 text-xs text-gray-500">
				{t(record.active ? (getRunnerMode() === 'server' ? 'myfiles.opActiveHintServer' : 'myfiles.opActiveHint') : 'myfiles.opRetryHint')}
			</p>
			<div className="mt-2 flex flex-wrap gap-1" role="group" aria-label={t('myfiles.opFilter')}>
				{FILTERS.map((candidate) => {
					const chosen = filter === candidate;
					const visual = candidate === 'all' ? null : STATUS_VISUAL[candidate];
					const count = candidate === 'all' ? summary.total : summary[candidate];
					return (
						<button
							key={candidate}
							type="button"
							onClick={() => setFilter(candidate)}
							aria-pressed={chosen}
							className={`inline-flex items-center gap-1 rounded-full border-2 px-2 py-0.5 text-xs font-medium focus-visible:outline-2 focus-visible:outline-blue-500 ${
								visual ? visual.chip : 'bg-white text-gray-700'
							} ${chosen ? (visual ? visual.border : 'border-gray-700') : 'border-transparent hover:border-gray-200'}`}
						>
							{candidate === 'all' ? (
								<ListIcon width={14} height={14} className="text-gray-500" />
							) : (
								<StatusGlyph status={candidate} size={14} />
							)}
							{t(statusKeys[candidate])}
							<span className="tabular-nums opacity-70">{count}</span>
						</button>
					);
				})}
				{record.active ? (
					<Button variant="danger" size="sm" className="ml-auto border-red-300" onClick={onStop}>
						{t('myfiles.opStop')}
					</Button>
				) : (
					summary.failed + summary.skipped > 0 && (
						<span className="ml-auto">
							<IconButton
								label={t('myfiles.opRetryFailed')}
								onClick={onRetryAll}
								disabled={active}
								align="right"
								className="[--iconbtn-size:2rem]"
							>
								<RetryIcon />
							</IconButton>
						</span>
					)
				)}
			</div>
			<div className="mt-2 max-h-[48vh] space-y-3 overflow-y-auto">
				{(['running', 'failed', 'skipped', 'pending', 'done'] as const).map((status) => {
					const group = items.filter(({ file }) => file.status === status);
					return (
						group.length > 0 && (
							<section key={status} aria-label={t(statusKeys[status])}>
								<h4 className={`mb-1 flex items-center gap-1.5 text-xs font-semibold tracking-wide ${STATUS_VISUAL[status].text}`}>
									<StatusGlyph status={status} size={14} />
									{t(statusKeys[status])} ({group.length})
								</h4>
								<ul className="divide-y divide-gray-100 rounded-lg border border-gray-200">
									{group.map(({ file, index }) => (
										<li key={file.id ?? index} className="flex items-center gap-2 px-2 py-2">
											<StatusGlyph status={file.status} />
											<div className="min-w-0 flex-1">
												<p className="truncate text-sm text-gray-900" title={file.destPath}>
													{t(actionKeys[file.action ?? 'file'])} · {file.name}
												</p>
												<p className="break-all text-xs text-gray-500">
													{file.sourcePath} → {file.destPath}
												</p>
												{file.status === 'running' && file.action === 'file' && (
													<>
														<ProgressBar size="sm" label={file.name} value={file.copiedBytes ?? 0} max={file.size ?? 1} />
														<p className="text-xs text-gray-500">
															{file.copiedBytes !== undefined ? bytes(file.copiedBytes) : '—'} /{' '}
															{file.size !== undefined ? bytes(file.size) : '—'}
														</p>
													</>
												)}
												{file.resume && <p className="text-xs text-amber-700">{t('myfiles.opDeletePending')}</p>}
												{file.error && (
													<p className={`text-xs ${file.status === 'skipped' ? 'text-amber-700' : 'text-red-700'}`}>
														{t(transferRaceKeys[file.error] ?? codeKeyFor(file.error) ?? 'myfiles.actionFailed')}{' '}
														<span className="text-gray-500">({file.error})</span>
													</p>
												)}
											</div>
											{retryable(file) && (
												<IconButton
													label={t('myfiles.opRetry')}
													onClick={() => onRetryOne(index)}
													disabled={active}
													align="right"
													className="shrink-0 [--iconbtn-size:2rem]"
												>
													<RetryIcon />
												</IconButton>
											)}
										</li>
									))}
								</ul>
							</section>
						)
					);
				})}
			</div>
		</div>
	);
}
