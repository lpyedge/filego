import { Fragment, useEffect, useState } from 'react';
import { FileGoAPI } from '@/lib/api';
import { FileInfo, ReferenceLocation } from '@/lib/types';
import { messageKeyFor } from '@/lib/errors';
import { useI18n } from '@/i18n/I18nProvider';
import { DownloadIconButton, FolderToggleButton, RowBody, TreeRow, TreeRowGlyph } from '@/components/ShareFileTree';
import { InlineLoadMore } from '@/components/status';

const api = new FileGoAPI();

interface Props {
	code: string;
	root: FileInfo;
	onDownload: (file: FileInfo) => void;
	onBundle: (folder: ReferenceLocation, name: string) => void;
	bundleBusy: boolean;
	onToken: (token: string) => void;
}

/**
 * One live directory: the same TreeRow/FolderToggleButton row family as My Files
 * inline expansion and the share composer preview, only with download actions and
 * no checkbox, no name-click navigation and no more-menu. Subdirectories expand
 * in place through the toggle; there is no breadcrumb path text (the folder name
 * is already on its own row, exactly like My Files).
 */
export function LiveFolder({ code, root, onDownload, onBundle, bundleBusy, onToken }: Props) {
	const { t } = useI18n();
	const rootId = root.fileId;
	const dead = root.alive === false;
	if (dead) {
		return (
			<>
				<ul>
					<TreeRow glyph={<TreeRowGlyph kind="directory" />} body={<span className="text-sm text-gray-500">{root.filename}</span>} />
				</ul>
				<p className="px-2 pb-2 text-sm text-gray-500">{t('retrieve.fileDeleted')}</p>
			</>
		);
	}
	return (
		<ul>
			<LiveDirNode
				code={code}
				rootId={rootId}
				rootName={root.filename}
				path=""
				modifiedAt={root.modifiedAt ?? null}
				depth={0}
				defaultOpen={false}
				bundleName={root.filename.split('/').pop() || root.filename}
				onDownload={onDownload}
				onBundle={onBundle}
				bundleBusy={bundleBusy}
				onToken={onToken}
			/>
		</ul>
	);
}

function LiveDirNode({
	code,
	rootId,
	rootName,
	path,
	modifiedAt,
	depth,
	defaultOpen,
	bundleName,
	onDownload,
	onBundle,
	bundleBusy,
	onToken,
}: {
	code: string;
	rootId: string;
	rootName: string;
	path: string;
	modifiedAt?: string | null;
	depth: number;
	defaultOpen: boolean;
	bundleName: string;
	onDownload: (file: FileInfo) => void;
	onBundle: (folder: ReferenceLocation, name: string) => void;
	bundleBusy: boolean;
	onToken: (token: string) => void;
}) {
	const { t } = useI18n();
	const [open, setOpen] = useState(defaultOpen);
	const [pages, setPages] = useState<FileInfo[]>([]);
	const [cursor, setCursor] = useState<string | null>(null);
	const [next, setNext] = useState<string | undefined>();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const displayName = path === '' ? rootName : (path.split('/').pop() ?? path);

	useEffect(() => {
		if (!open) return;
		const controller = new AbortController();
		setBusy(true);
		setError(null);
		if (next === undefined) {
			setPages([]);
			setCursor(null);
		}
		api
			.retrieveChest(code, controller.signal, { rootId, path }, next)
			.then((result) => {
				if (controller.signal.aborted) return;
				setPages((current) =>
					next === undefined
						? result.files
						: [...current, ...result.files.filter((file) => !current.some((old) => old.fileId === file.fileId))],
				);
				setCursor(result.cursor ?? null);
				onToken(result.chestToken);
			})
			.catch((err: unknown) => {
				if (!controller.signal.aborted) setError(t(messageKeyFor(err)));
			})
			.finally(() => {
				if (!controller.signal.aborted) setBusy(false);
			});
		return () => controller.abort();
	}, [code, rootId, path, open, next, t, onToken]);

	const toggle = () => {
		setNext(undefined);
		setOpen((value) => !value);
	};

	return (
		<Fragment>
			<TreeRow
				depth={depth}
				guide={depth > 0}
				glyph={<TreeRowGlyph kind="directory" toggle={<FolderToggleButton open={open} name={displayName} onToggle={toggle} />} />}
				body={<RowBody name={displayName} kind="directory" meta={{ modifiedAt: modifiedAt ?? null }} onPress={toggle} />}
				actions={
					<DownloadIconButton
						label={t('retrieve.downloadDir')}
						disabled={bundleBusy}
						onPress={() => onBundle({ rootId, path }, bundleName)}
					/>
				}
			/>
			{open && (
				<Fragment>
					{error && (
						<TreeRow
							depth={depth + 1}
							guide
							glyph={<TreeRowGlyph kind="directory" />}
							body={
								<p role="alert" className="text-sm text-red-700">
									{error}
								</p>
							}
						/>
					)}
					{!busy && !error && pages.length === 0 && (
						<TreeRow
							depth={depth + 1}
							guide
							glyph={<TreeRowGlyph kind="directory" />}
							body={<span className="text-xs text-gray-500">{t('retrieve.folderEmpty')}</span>}
						/>
					)}
					{pages.map((file) =>
						file.kind === 'directory' ? (
							<LiveDirNode
								key={file.fileId}
								code={code}
								rootId={rootId}
								rootName={rootName}
								path={file.reference!.path}
								modifiedAt={file.modifiedAt ?? null}
								depth={depth + 1}
								defaultOpen={false}
								bundleName={file.filename}
								onDownload={onDownload}
								onBundle={onBundle}
								bundleBusy={bundleBusy}
								onToken={onToken}
							/>
						) : (
							<TreeRow
								key={file.fileId}
								depth={depth + 1}
								guide
								glyph={<TreeRowGlyph kind="file" />}
								body={<RowBody name={file.filename} kind="file" meta={{ size: file.size, modifiedAt: file.modifiedAt ?? null }} />}
								actions={<DownloadIconButton label={t('retrieve.download')} onPress={() => onDownload(file)} />}
							/>
						),
					)}
					{busy && (
						<TreeRow
							depth={depth + 1}
							guide
							glyph={<TreeRowGlyph kind="directory" />}
							body={<span className="text-xs text-gray-500">{t('common.loading')}</span>}
						/>
					)}
					{cursor && !busy && (
						<TreeRow
							depth={depth + 1}
							guide
							body={<InlineLoadMore onClick={() => setNext(cursor)}>{t('myfiles.loadMore')}</InlineLoadMore>}
						/>
					)}
				</Fragment>
			)}
		</Fragment>
	);
}
