import { Fragment, useEffect, useState } from 'react';
import { FolderToggleButton, RowBody, RowRemoveButton, TreeRow, TreeRowGlyph } from '@/components/ShareFileTree';
import { InlineLoadMore } from '@/components/status';
import { filesApi, type FileEntry } from '@/lib/files-api';
import { useI18n } from '@/i18n/I18nProvider';

export interface RefItem {
	storageId: string;
	path: string;
	display: string;
	kind: 'file' | 'directory';
}

// Expandable preview of live reference roots on the share composer.
// Uses the same TreeRow/FolderToggleButton/indent family as My Files inline
// expansion and the retrieval listing, so directory scaling looks identical.
export function ReferencePreviewList({ items, onRemove }: { items: RefItem[]; onRemove: (storageId: string, path: string) => void }) {
	return (
		<ul className="divide-y divide-gray-100 rounded-lg border border-gray-200">
			{items.map((ref) => (
				<Fragment key={`${ref.storageId}:${ref.path}`}>
					<ReferenceNode storageId={ref.storageId} path={ref.path} display={ref.display} kind={ref.kind} depth={0} onRemove={onRemove} />
				</Fragment>
			))}
		</ul>
	);
}

function ReferenceNode({
	storageId,
	path,
	display,
	kind,
	size,
	modifiedAt,
	depth,
	onRemove,
}: {
	storageId: string;
	path: string;
	display: string;
	kind: 'file' | 'directory';
	size?: number;
	modifiedAt?: string | null;
	depth: number;
	onRemove?: (storageId: string, path: string) => void;
}) {
	const { t } = useI18n();
	const [open, setOpen] = useState(false);
	const [entries, setEntries] = useState<FileEntry[] | null>(kind === 'directory' ? null : []);
	const [cursor, setCursor] = useState<string | null>(null);
	const [loading, setLoading] = useState(false);
	const [failed, setFailed] = useState(false);
	const [fileEntry, setFileEntry] = useState<FileEntry | null>(null);

	// Top-level roots arrive as bare paths; stat once for size/date display.
	// Nested rows already carry the parent listing's entry, so no extra request.
	const needMeta = depth === 0 && (size === undefined || modifiedAt === undefined);
	useEffect(() => {
		if (!needMeta) return;
		let live = true;
		void filesApi
			.stat(storageId, path)
			.then((entry) => {
				if (live) setFileEntry(entry);
			})
			.catch(() => undefined);
		return () => {
			live = false;
		};
	}, [storageId, path, needMeta]);

	const shownSize = size ?? fileEntry?.size;
	const shownModifiedAt = modifiedAt ?? fileEntry?.modifiedAt ?? null;

	useEffect(() => {
		if (kind !== 'directory' || !open) return;
		let live = true;
		setLoading(true);
		setFailed(false);
		void filesApi
			.list(storageId, path)
			.then((page) => {
				if (!live) return;
				setEntries(page.entries);
				setCursor(page.cursor);
			})
			.catch(() => {
				if (live) setFailed(true);
			})
			.finally(() => {
				if (live) setLoading(false);
			});
		return () => {
			live = false;
		};
	}, [storageId, path, kind, open]);

	const loadMore = () => {
		if (!cursor || loading) return;
		setLoading(true);
		void filesApi
			.list(storageId, path, cursor)
			.then((page) => {
				setEntries((current) => [...(current ?? []), ...page.entries]);
				setCursor(page.cursor);
			})
			.catch(() => setFailed(true))
			.finally(() => setLoading(false));
	};

	if (kind === 'file') {
		return (
			<TreeRow
				depth={depth}
				guide={depth > 0}
				glyph={<TreeRowGlyph kind="file" />}
				body={<RowBody name={display} title={path} kind="file" meta={{ size: shownSize, modifiedAt: shownModifiedAt }} />}
				actions={
					onRemove ? (
						<RowRemoveButton
							label={t('files.remove', { name: display })}
							title={t('files.remove', { name: display })}
							onPress={() => onRemove(storageId, path)}
						/>
					) : undefined
				}
			/>
		);
	}

	return (
		<Fragment>
			<TreeRow
				depth={depth}
				guide={depth > 0}
				glyph={
					<TreeRowGlyph kind="directory" toggle={<FolderToggleButton open={open} name={display} onToggle={() => setOpen((v) => !v)} />} />
				}
				body={
					<RowBody name={display} title={path} kind="directory" meta={{ modifiedAt: shownModifiedAt }} onPress={() => setOpen((v) => !v)} />
				}
				actions={
					onRemove ? (
						<RowRemoveButton
							label={t('files.remove', { name: display })}
							title={t('files.remove', { name: display })}
							onPress={() => onRemove(storageId, path)}
						/>
					) : undefined
				}
			/>
			{open && (
				<Fragment>
					{loading && !entries ? (
						<TreeRow
							depth={depth + 1}
							guide
							glyph={<TreeRowGlyph kind="directory" />}
							body={<span className="text-xs text-gray-500">{t('common.loading')}</span>}
						/>
					) : failed ? (
						<TreeRow
							depth={depth + 1}
							guide
							glyph={<TreeRowGlyph kind="directory" />}
							body={<span className="text-xs text-red-700">{t('myfiles.loadFailed')}</span>}
						/>
					) : (entries ?? []).length === 0 ? (
						<TreeRow
							depth={depth + 1}
							guide
							glyph={<TreeRowGlyph kind="directory" />}
							body={<span className="text-xs text-gray-500">{t('myfiles.empty')}</span>}
						/>
					) : (
						(entries ?? []).map((entry) => (
							<ReferenceNode
								key={`${storageId}:${entry.path}`}
								storageId={storageId}
								path={entry.path}
								display={entry.name}
								kind={entry.kind}
								size={entry.size}
								modifiedAt={entry.modifiedAt ?? null}
								depth={depth + 1}
							/>
						))
					)}
					{cursor && !loading && (
						<TreeRow depth={depth + 1} guide body={<InlineLoadMore onClick={loadMore}>{t('myfiles.loadMore')}</InlineLoadMore>} />
					)}
				</Fragment>
			)}
		</Fragment>
	);
}
