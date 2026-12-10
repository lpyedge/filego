import { PageCard } from '@/components/PageCard';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { PromptDialog } from '@/components/PromptDialog';
import { ListState } from '@/components/status';
import { Button } from '@/components/ui';
import { IconButton } from '@/components/IconButton';
import { Toast } from '@/components/Toast';
import { CheckIcon, EditIcon, LinkIcon, ListIcon, RefreshIcon, SortIcon, TrashIcon } from '@/components/Icons';
import { Menu, MENU_WIDTH } from '@/components/Menu';
import { sharesApi, ShareRecord } from '@/lib/shares-api';
import { AuthRequestError } from '@/lib/auth-api';
import { codeKeyFor } from '@/lib/errors';
import { copyText } from '@/lib/clipboard';
import { formatBytes } from '@/lib/format';
import { getShareLink } from '@/lib/share';
import { useI18n } from '@/i18n/I18nProvider';
import { useCopyFeedback } from '@/hooks/useCopyFeedback';
import type { ValidityDays } from '@/lib/types';

interface SharesPageProps {
	csrfToken: string;
	// The Owner session is gone (expired or ended elsewhere): the page goes back to sign-in
	onSignedOut: () => void;
}

const EXTEND_OPTIONS: {
	value: ValidityDays;
	label: 'expiry.1d' | 'expiry.3d' | 'expiry.1w' | 'expiry.2w' | 'expiry.1m' | 'expiry.3m' | 'expiry.permanent';
}[] = [
	{ value: 1, label: 'expiry.1d' },
	{ value: 3, label: 'expiry.3d' },
	{ value: 7, label: 'expiry.1w' },
	{ value: 14, label: 'expiry.2w' },
	{ value: 30, label: 'expiry.1m' },
	{ value: 90, label: 'expiry.3m' },
	{ value: -1, label: 'expiry.permanent' },
];

// Share records as a full page (was a modal). The key icon + copy-code action were removed:
// only the link copy remains, alongside extend / revoke.
export function SharesPage({ csrfToken, onSignedOut }: SharesPageProps) {
	const { t, locale } = useI18n();
	const [shares, setShares] = useState<ShareRecord[] | null>(null);
	const [cursor, setCursor] = useState<string | null>(null);
	const [loading, setLoading] = useState(true);
	const [message, setMessage] = useState<{ kind: 'error' | 'ok'; text: string } | null>(null);
	const [busyId, setBusyId] = useState<string | null>(null);
	const [pendingRevoke, setPendingRevoke] = useState<ShareRecord | null>(null);
	const [pendingRename, setPendingRename] = useState<ShareRecord | null>(null);
	const { copied, flash } = useCopyFeedback<string>();
	const [extendDays, setExtendDays] = useState<Record<string, ValidityDays>>({});
	// Listing helpers only: searching and sorting never refetch, they filter what is on screen.
	const [query, setQuery] = useState('');
	type ShareSort = 'newest' | 'oldest' | 'expiring';
	const [shareSort, setShareSort] = useState<ShareSort>('newest');
	const [shareSortMenu, setShareSortMenu] = useState<{ x: number; y: number; from: HTMLElement | null } | null>(null);
	const openShareSortMenu = () => {
		const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
		const rect = trigger?.getBoundingClientRect();
		setShareSortMenu({
			x: rect ? Math.min(rect.left, window.innerWidth - MENU_WIDTH - 8) : window.innerWidth / 2,
			y: rect ? rect.bottom + 4 : window.innerHeight / 2,
			from: trigger,
		});
	};
	const displayed = useMemo(() => {
		const needle = query.trim().toLowerCase();
		const filtered = (shares ?? []).filter(
			(share) => needle === '' || share.retrievalCode.toLowerCase().includes(needle) || (share.title ?? '').toLowerCase().includes(needle),
		);
		const ordered = [...filtered];
		if (shareSort === 'newest') ordered.sort((left, right) => right.createdAt - left.createdAt);
		else if (shareSort === 'oldest') ordered.sort((left, right) => left.createdAt - right.createdAt);
		else
			ordered.sort((left, right) => {
				if (left.expiresAt === null && right.expiresAt === null) return right.createdAt - left.createdAt;
				if (left.expiresAt === null) return 1;
				if (right.expiresAt === null) return -1;
				return left.expiresAt - right.expiresAt;
			});
		return ordered;
	}, [shares, query, shareSort]);

	const failure = useCallback(
		(error: unknown) => {
			if (error instanceof AuthRequestError && error.status === 401) {
				onSignedOut();
				return t('error.signInRequired');
			}
			if (error instanceof AuthRequestError) {
				return t(codeKeyFor(error.code) ?? 'shares.actionFailed');
			}
			return t('shares.actionFailed');
		},
		[onSignedOut, t],
	);

	// Loads the first page (replace) or the next one (append). A failure keeps what is already on screen.
	const load = useCallback(
		async (from: string | null, replace: boolean) => {
			setLoading(true);
			try {
				const page = await sharesApi.list(from);
				setShares((current) => (replace || !current ? page.shares : [...current, ...page.shares]));
				setCursor(page.cursor);
				if (replace) setMessage(null);
			} catch (error) {
				setMessage({
					kind: 'error',
					text: error instanceof AuthRequestError && error.status !== 401 ? t('shares.loadFailed') : failure(error),
				});
			} finally {
				setLoading(false);
			}
		},
		[failure, t],
	);

	useEffect(() => {
		load(null, true);
	}, [load]);

	// Every row on screen was revoked but the server has more: keep going instead of showing an empty list. Not after a
	// failed load: nothing would change, so it would ask again at once, forever; "Load more" stays there to retry.
	useEffect(() => {
		if (shares !== null && shares.length === 0 && cursor && !loading && message?.kind !== 'error') load(cursor, false);
	}, [shares, cursor, loading, load, message]);

	const copy = async (id: string, text: string) => {
		if (!(await copyText(text))) {
			setMessage({ kind: 'error', text: t('share.copyFailed') });
			return;
		}
		flash(id);
	};

	const extend = async (share: ShareRecord) => {
		const days = extendDays[share.sessionId] ?? 7;
		setBusyId(share.sessionId);
		try {
			const { expiresAt } = await sharesApi.extend(csrfToken, share.sessionId, days);
			setShares((current) => current?.map((item) => (item.sessionId === share.sessionId ? { ...item, expiresAt } : item)) ?? null);
			setMessage({ kind: 'ok', text: t('shares.extended') });
		} catch (error) {
			setMessage({ kind: 'error', text: failure(error) });
		} finally {
			setBusyId(null);
		}
	};

	const revoke = async (share: ShareRecord) => {
		setBusyId(share.sessionId);
		try {
			await sharesApi.revoke(csrfToken, share.sessionId);
			setShares((current) => current?.filter((item) => item.sessionId !== share.sessionId) ?? null);
			setMessage({ kind: 'ok', text: t('shares.revoked') });
		} catch (error) {
			setMessage({ kind: 'error', text: failure(error) });
		} finally {
			setBusyId(null);
		}
	};

	const runRename = async (title: string) => {
		if (!pendingRename || busyId !== null) return;
		const target = pendingRename;
		setPendingRename(null);
		setBusyId(target.sessionId);
		try {
			const { title: saved } = await sharesApi.rename(csrfToken, target.sessionId, title);
			setShares((current) => current?.map((item) => (item.sessionId === target.sessionId ? { ...item, title: saved } : item)) ?? null);
			setMessage({ kind: 'ok', text: t('myfiles.renamed') });
		} catch (error) {
			setMessage({ kind: 'error', text: failure(error) });
		} finally {
			setBusyId(null);
		}
	};

	return (
		<PageCard
			title={t('shares.title')}
			icon={<ListIcon width={20} height={20} />}
			action={
				<IconButton label={t('shares.refresh')} onClick={() => load(null, true)} disabled={loading}>
					<RefreshIcon />
				</IconButton>
			}
		>
			{message && <Toast kind={message.kind} text={message.text} onClose={() => setMessage(null)} position="top" />}

			<div className="mb-3 flex flex-wrap items-center gap-2">
				<input
					type="search"
					value={query}
					onChange={(event) => setQuery(event.target.value)}
					placeholder={t('shares.search')}
					className="min-w-0 flex-1 rounded-md border border-gray-300 px-2 py-1.5 text-sm"
				/>
				<IconButton
					label={`${t('shares.sort')}: ${t(shareSort === 'newest' ? 'shares.sortNewest' : shareSort === 'oldest' ? 'shares.sortOldest' : 'shares.sortExpiring')}`}
					onClick={openShareSortMenu}
					disabled={loading && shares === null}
					className="[--iconbtn-size:1.9rem]"
				>
					<SortIcon width={18} height={18} />
				</IconButton>
				{shareSortMenu && (
					<Menu
						label={t('shares.sort')}
						items={[
							{
								id: 'sort-newest',
								label: t('shares.sortNewest'),
								icon: shareSort === 'newest' ? <CheckIcon width={16} height={16} /> : undefined,
								onSelect: () => setShareSort('newest'),
							},
							{
								id: 'sort-oldest',
								label: t('shares.sortOldest'),
								icon: shareSort === 'oldest' ? <CheckIcon width={16} height={16} /> : undefined,
								onSelect: () => setShareSort('oldest'),
							},
							{
								id: 'sort-expiring',
								label: t('shares.sortExpiring'),
								icon: shareSort === 'expiring' ? <CheckIcon width={16} height={16} /> : undefined,
								onSelect: () => setShareSort('expiring'),
							},
						]}
						position={shareSortMenu}
						returnFocus={shareSortMenu.from}
						onClose={() => setShareSortMenu(null)}
					/>
				)}
			</div>

			<ul className="space-y-2">
				{displayed.map((share) => {
					const dateFormat: Intl.DateTimeFormatOptions = { dateStyle: 'medium' };
					const fullFormat: Intl.DateTimeFormatOptions = { dateStyle: 'medium', timeStyle: 'short' };
					const createdFull = new Date(share.createdAt * 1000).toLocaleString(locale, fullFormat);
					const expiresFull = share.expiresAt === null ? null : new Date(share.expiresAt * 1000).toLocaleString(locale, fullFormat);
					const selectId = `extend-${share.sessionId}`;
					const chosen = extendDays[share.sessionId] ?? 7;
					const preview =
						chosen === -1
							? t('shares.newExpiryNever')
							: t('shares.newExpiry', {
									date: new Date(Date.now() + chosen * 86400 * 1000).toLocaleString(locale, dateFormat),
								});
					const remaining = share.expiresAt === null ? null : share.expiresAt - Date.now() / 1000;
					const expiryClass =
						share.expiresAt === null
							? 'text-emerald-700'
							: remaining !== null && remaining < 3 * 86400
								? 'font-medium text-amber-700'
								: 'text-gray-500';
					return (
						<li key={share.sessionId} data-testid="share-row" className="relative rounded-xl border border-gray-200 px-3 py-2 sm:px-4">
							<div className="absolute -top-2 -right-2 rounded-full bg-white/80 shadow-md ring-1 ring-black/10 backdrop-blur-sm">
								<IconButton
									label={t('shares.revoke')}
									onClick={() => setPendingRevoke(share)}
									disabled={busyId === share.sessionId}
									align="right"
									className="[--iconbtn-size:1.75rem]"
								>
									<TrashIcon width={20} height={20} className="text-red-600" />
								</IconButton>
							</div>
							<div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
								{/* Left: what the share is, and when it ends */}
								<div className="min-w-0 flex-1 pr-8 sm:pr-2">
									{share.title ? (
										<p className="truncate text-sm font-medium text-gray-900" title={share.title}>
											{share.title}
										</p>
									) : null}
									<div className="flex flex-wrap items-center gap-x-2 gap-y-1">
										<code className="font-mono text-base font-semibold tracking-wider text-gray-900">{share.retrievalCode}</code>
										<span className="text-xs text-gray-500">
											{(share.dirCount ?? 0) > 0 && (share.fileCount ?? 0) === 0
												? t('shares.foldersOnly', { count: share.dirCount })
												: (share.dirCount ?? 0) > 0
													? t('shares.mixed', {
															files: share.fileCount,
															dirs: share.dirCount,
															size: formatBytes(share.totalSize, locale, { zero: t('size.zero'), bytes: t('size.bytes') }),
														})
													: t('shares.summary', {
															count: share.fileCount,
															size: formatBytes(share.totalSize, locale, { zero: t('size.zero'), bytes: t('size.bytes') }),
														})}
										</span>
										<span className="-ml-1 inline-flex items-center">
											<IconButton
												label={copied === `${share.sessionId}:link` ? t('shares.copied') : t('shares.copyLink')}
												onClick={() => copy(`${share.sessionId}:link`, getShareLink(share.retrievalCode))}
												className="[--iconbtn-size:1.75rem]"
											>
												{copied === `${share.sessionId}:link` ? <CheckIcon className="text-green-600" /> : <LinkIcon />}
											</IconButton>
											<IconButton
												label={t('shares.rename')}
												onClick={() => setPendingRename(share)}
												disabled={busyId === share.sessionId}
												className="[--iconbtn-size:1.75rem]"
											>
												<EditIcon width={18} height={18} />
											</IconButton>
										</span>
									</div>
									<p
										className="mt-1 text-xs text-gray-500"
										title={
											expiresFull === null
												? t('shares.created', { date: createdFull })
												: `${t('shares.created', { date: createdFull })} · ${t('retrieve.expires', { date: expiresFull })}`
										}
									>
										{t('shares.created', { date: new Date(share.createdAt * 1000).toLocaleDateString(locale, dateFormat) })}
										<span className="mx-1.5 text-gray-300">·</span>
										<span className={expiryClass}>
											{share.expiresAt === null
												? t('retrieve.expiresNever')
												: t('retrieve.expires', { date: new Date(share.expiresAt * 1000).toLocaleDateString(locale, dateFormat) })}
										</span>
									</p>
								</div>
								{/* Right: set a new expiry */}
								<div className="shrink-0 border-t border-gray-100 pt-2 sm:w-64 sm:border-l sm:border-t-0 sm:pl-4 sm:pt-0">
									<label htmlFor={selectId} className="mb-1 block text-xs font-medium text-gray-500">
										{t('shares.extendTo')}
									</label>
									<div className="flex items-center gap-1.5">
										<select
											id={selectId}
											value={chosen}
											onChange={(event) =>
												setExtendDays((current) => ({ ...current, [share.sessionId]: Number(event.target.value) as ValidityDays }))
											}
											className="min-w-0 flex-1 rounded-md border border-gray-300 bg-white px-1.5 py-1 text-xs"
										>
											{EXTEND_OPTIONS.map((option) => (
												<option key={option.value} value={option.value}>
													{t(option.label)}
												</option>
											))}
										</select>
										<Button
											variant="primary"
											size="sm"
											className="shrink-0"
											disabled={busyId === share.sessionId}
											onClick={() => extend(share)}
										>
											{t('shares.extend')}
										</Button>
									</div>
									<p className="mt-1 text-xs leading-snug text-gray-500">{preview}</p>
								</div>
							</div>
						</li>
					);
				})}
			</ul>
			<ListState
				loading={shares === null && loading}
				loadingLabel={t('common.loading')}
				empty={shares !== null && shares.length === 0 && !cursor}
				emptyLabel={t('shares.empty')}
				cursor={cursor}
				onMore={(next) => load(next, false)}
				moreLabel={t('shares.loadMore')}
				loadingMore={loading}
			/>

			{pendingRename && (
				<PromptDialog
					title={t('shares.rename')}
					label={t('share.titleLabel')}
					initial={pendingRename.title ?? ''}
					maxLength={120}
					confirmLabel={t('shares.rename')}
					onSubmit={(title) => void runRename(title)}
					onCancel={() => setPendingRename(null)}
				/>
			)}

			{pendingRevoke && (
				<ConfirmDialog
					title={t('shares.revoke')}
					message={t('shares.revokeConfirm', { code: pendingRevoke.retrievalCode })}
					confirmLabel={t('shares.revoke')}
					cancelLabel={t('common.cancel')}
					danger
					busy={busyId !== null}
					onConfirm={() => {
						const target = pendingRevoke;
						setPendingRevoke(null);
						void revoke(target);
					}}
					onCancel={() => setPendingRevoke(null)}
				/>
			)}
		</PageCard>
	);
}
