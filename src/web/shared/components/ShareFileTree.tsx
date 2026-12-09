import { Fragment, useState, type ReactNode } from 'react';
import { useI18n } from '@/i18n/I18nProvider';
import { formatBytes } from '@/lib/format';
import { DownloadIcon, FileIcon, FolderIcon, TrashIcon } from '@/components/Icons';

// One file of a folder tree. `path` is the relative display path (plans/notes.txt);
// grouping, nesting, toggling and whole-directory removal all derive from it, so staged
// uploads, dragged-in references and the retrieval listing all share one look.
export interface ShareTreeFile {
	key: string;
	path: string;
	/** Preformatted second line. Preferred: pass structured `size`/`modifiedAt`/`extra` instead. */
	subtitle?: string;
	/** Structured second line, rendered as `size · date · extra` (present parts only). */
	size?: number;
	modifiedAt?: string | null;
	extra?: string;
	/** Dead references (a moved or deleted original) render greyed out without actions. */
	dead?: boolean;
	onRemove?: () => void;
	removeLabel?: string;
}

interface ShareFileTreeProps {
	files: ShareTreeFile[];
	// A download action renders the same icon-button slot as remove, for read-only listings
	// such as the retrieval page. Remove wins when both are given.
	onDownload?: (file: ShareTreeFile) => void;
	downloadLabel?: (file: ShareTreeFile) => string;
	// Shown instead of attempting the download when the target is already known to be
	// unavailable (a dead reference, a folder with nothing downloadable left): the icon
	// renders disabled with the reason as its tooltip, and the reason is reported inline.
	onDownloadUnavailable?: (file: ShareTreeFile) => void;
	// When given, every directory level gets a delete button that removes the whole subtree.
	onRemoveDir?: (dirPath: string) => void;
	removeDirLabel?: (dirPath: string) => string;
	// When given, every directory level with downloadable content gets a button that
	// downloads the whole subtree as one zip.
	onDownloadDir?: (dirPath: string) => void;
	downloadDirLabel?: (dirPath: string) => string;
	// Same unavailable path for directory bundles. The label states why (a folder with
	// nothing downloadable left keeps a disabled icon instead of no icon at all).
	onDownloadDirUnavailable?: (dirPath: string) => void;
	downloadDirDisabledLabel?: (dirPath: string) => string;
	// Top-level directories start expanded; the share composer collapses them so a
	// fresh drop stays a one-line group until opened.
	expandTopLevel?: boolean;
}

interface TreeNode {
	name: string;
	fullPath: string;
	depth: number;
	children: Map<string, TreeNode>;
	files: ShareTreeFile[];
}

function buildTree(files: ShareTreeFile[]): TreeNode {
	const root: TreeNode = { name: '', fullPath: '', depth: -1, children: new Map(), files: [] };
	for (const file of files) {
		const segments = file.path.split('/');
		let node = root;
		for (const segment of segments.slice(0, -1)) {
			const childPath = node.fullPath === '' ? segment : `${node.fullPath}/${segment}`;
			let child = node.children.get(segment);
			if (!child) {
				child = { name: segment, fullPath: childPath, depth: node.depth + 1, children: new Map(), files: [] };
				node.children.set(segment, child);
			}
			node = child;
		}
		node.files.push(file);
	}
	return root;
}

function sortNodes(nodes: Iterable<TreeNode>): TreeNode[] {
	return [...nodes].sort((a, b) => a.name.localeCompare(b.name));
}

// The shared folder toggle: badge +/- centered on the folder icon, same look and
// behavior everywhere a folder tree appears (share composer, retrieval listing,
// the file manager's inline expansion).
export function FolderToggleButton({ open, name, onToggle }: { open: boolean; name: string; onToggle: () => void }) {
	const { t } = useI18n();
	return (
		<button
			type="button"
			onClick={(event) => {
				event.stopPropagation();
				onToggle();
			}}
			aria-expanded={open}
			aria-label={open ? t('files.collapseFolder', { name }) : t('files.expandFolder', { name })}
			title={open ? t('files.collapseFolder', { name }) : t('files.expandFolder', { name })}
			className="relative shrink-0 rounded-md p-0.5 hover:bg-gray-100 focus-visible:outline-2 focus-visible:outline-blue-500"
		>
			<span className={open ? 'text-blue-600' : 'text-gray-400'}>
				<FolderIcon width={20} height={20} />
				<span aria-hidden="true" className="absolute inset-0 flex translate-y-[1px] items-center justify-center">
					<svg width="8" height="8" viewBox="0 0 8 8" fill="none" stroke="currentColor" strokeWidth={2.5} strokeLinecap="round">
						{open ? (
							<path d="M1.5 4h5" />
						) : (
							<>
								<path d="M1.5 4h5" />
								<path d="M4 1.5v5" />
							</>
						)}
					</svg>
				</span>
			</span>
		</button>
	);
}

// The one download affordance for every file listing: an 18px download glyph in a
// fixed 28px box, matching the dense icon buttons beside it. Renders as a link
// for direct downloads (the file manager) or as a button for scripted ones
// (share composer, retrieval listing) — one look, one place.
export function DownloadIconButton({
	label,
	onPress,
	href,
	downloadName,
	disabled,
	disabledReason,
}: {
	label: string;
	onPress?: () => void;
	href?: string;
	downloadName?: string;
	/** Unavailable download: greyed out with the reason as its tooltip. Stays clickable
	 * (aria-disabled, never the disabled attribute) so the reason can also be shown
	 * inline on tap, where there is no hover. */
	disabled?: boolean;
	disabledReason?: string;
}) {
	const icon = <DownloadIcon width={18} height={18} />;
	if (disabled) {
		return (
			<button
				type="button"
				onClick={onPress}
				aria-label={disabledReason ?? label}
				title={disabledReason ?? label}
				aria-disabled="true"
				className="inline-flex h-7 w-7 cursor-not-allowed items-center justify-center rounded-md text-gray-300"
			>
				{icon}
			</button>
		);
	}
	const cls = 'inline-flex h-7 w-7 items-center justify-center rounded-md text-gray-400 hover:bg-blue-50 hover:text-blue-600';
	if (href !== undefined) {
		return (
			<a href={href} download={downloadName} aria-label={label} title={label} className={cls}>
				{icon}
			</a>
		);
	}
	return (
		<button type="button" onClick={onPress} aria-label={label} title={label} className={cls}>
			{icon}
		</button>
	);
}

// The one icon cell for every tree row in the product: a fixed 24px column holding
// the folder toggle (which is itself the directory glyph), the plain folder glyph
// where no toggle applies, or the file glyph — dimmed for dead references. Same-level
// icons, and the text after them, always line up: the retrieval listing, the share
// composer, the upload staging list and the file manager all render this component.
export function TreeRowGlyph({ kind, toggle, dimmed }: { kind: 'file' | 'directory'; toggle?: ReactNode; dimmed?: boolean }) {
	return (
		<span className="flex w-6 shrink-0">
			{kind === 'directory' ? (
				(toggle ?? <StaticFolderIcon />)
			) : dimmed ? (
				<span className="shrink-0 text-gray-300">
					<FileIcon width={18} height={18} />
				</span>
			) : (
				<TreeFileIcon />
			)}
		</span>
	);
}

// The one file glyph for every file listing. Directories use FolderToggleButton (or a
// plain folder glyph where no toggle applies) — never a second file-icon style.
export function TreeFileIcon() {
	return <FileIcon width={18} height={18} className="shrink-0 text-gray-400" />;
}

// Compact date for dense file rows: day plus hour/minute, no seconds.
function formatRowDate(iso: string, locale: string): string {
	return new Date(iso).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' });
}

export interface RowBodyMeta {
	size?: number;
	modifiedAt?: string | null;
	extra?: string;
}

// The one file/directory display block for every file listing in the product: the
// name plus one meta line, same type, size, color and truncation everywhere. My
// Files, the retrieval listing, the share composer preview and the share file tree
// all render this; only the leading checkbox, the name-click behavior and the
// trailing actions differ per place. `meta` builds the meta line as
// `size · date · extra` (present parts only); `subtitle` keeps the caller's own
// preformatted line for the few callers with nothing structured to show.
export function RowBody({
	name,
	title,
	kind,
	meta,
	subtitle,
	onPress,
	onDoublePress,
	disabled,
	dimmed,
	dataPrimary,
	selected,
}: {
	name: string;
	title?: string;
	kind: 'file' | 'directory';
	meta?: RowBodyMeta;
	subtitle?: ReactNode;
	onPress?: () => void;
	onDoublePress?: () => void;
	disabled?: boolean;
	dimmed?: boolean;
	dataPrimary?: boolean;
	/** Selected directory in a picker tree: semibold blue, like the move/copy destination. */
	selected?: boolean;
}) {
	const { t, locale } = useI18n();
	const sizeText = meta?.size !== undefined ? formatBytes(meta.size, locale, { zero: t('size.zero'), bytes: t('size.bytes') }) : null;
	const dateText = meta?.modifiedAt ? formatRowDate(meta.modifiedAt, locale) : null;
	const built = [sizeText, dateText, meta?.extra].filter(Boolean).join(' · ') || null;
	const line = subtitle !== undefined ? subtitle : built ? <>{built}</> : null;
	const nameClass = `block max-w-full truncate text-left text-sm ${kind === 'directory' ? 'font-medium' : ''} ${
		selected ? 'font-semibold text-blue-700' : dimmed ? 'text-gray-500' : 'text-gray-900 hover:text-blue-700'
	}`;
	if (onPress && !dimmed) {
		return (
			<>
				<button
					type="button"
					onClick={onPress}
					{...(onDoublePress ? { onDoubleClick: onDoublePress } : {})}
					disabled={disabled}
					title={title ?? name}
					{...(dataPrimary ? { 'data-row-primary': true } : {})}
					className={nameClass}
				>
					{name}
				</button>
				{line ? <p className="truncate text-xs text-gray-500">{line}</p> : null}
			</>
		);
	}
	return (
		<>
			<span className={nameClass} title={title ?? name}>
				{name}
			</span>
			{line ? <p className="truncate text-xs text-gray-500">{line}</p> : null}
		</>
	);
}

// The one delete action for inline file rows: the share composer preview, the
// share file tree and the history records use it; the file manager deletes
// from its more-menu instead.
export function RowRemoveButton({
	label,
	title,
	onPress,
	disabled = false,
	className,
}: {
	label: string;
	title: string;
	onPress: () => void;
	disabled?: boolean;
	className?: string;
}) {
	return (
		<button
			type="button"
			onClick={onPress}
			disabled={disabled}
			aria-label={label}
			title={title}
			className={`rounded p-1 text-gray-400 hover:bg-red-50 hover:text-red-600 disabled:opacity-50${className ? ` ${className}` : ''}`}
		>
			<TrashIcon width={20} height={20} className="text-red-600" />
		</button>
	);
}

// The one row template for every file listing in the product: an optional leading
// column (the manager checkbox; absent elsewhere, with no dead space left behind),
// the shared icon cell plus the name block (indented per depth), and a fixed actions
// column. Each place fills the slots it needs: the retrieval listing passes a download
// action, the share composer a delete action, and the file manager a checkbox plus
// download/more actions. `guide` draws the nesting guide bar inside the indent (the
// manager's flattened rows), while `framed` wraps nested children in the bordered
// container (the share/retrieval nested subtrees) — same component, same look.
export const TREE_DEPTH_INDENT_PX = 20;

const TREE_ROW_GRID_LEADING = 'grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-2 px-2 py-2';
const TREE_ROW_GRID_PLAIN = 'grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2 px-2 py-2';

export function TreeRow({
	depth = 0,
	leading,
	glyph,
	body,
	actions,
	dataEntryRow,
	grabbable,
	guide = false,
	framed = false,
	liProps,
	children,
}: {
	depth?: number;
	/** Left slot: the manager checkbox, or nothing elsewhere. */
	leading?: ReactNode;
	/** The shared icon cell (TreeRowGlyph). */
	glyph?: ReactNode;
	/** Name block: callers render their own title/meta interactions here. */
	body: ReactNode;
	/** Right slot: download, delete or overflow actions. */
	actions?: ReactNode;
	dataEntryRow?: string;
	grabbable?: boolean;
	/** Nesting guide bar inside the indent; only renders at depth > 0. */
	guide?: boolean;
	/** Wraps nested children in the bordered subtree container. */
	framed?: boolean;
	liProps?: React.ComponentPropsWithRef<'li'>;
	children?: ReactNode;
}) {
	const guided = guide && depth > 0;
	// Visual indent is capped so very deep paths (up to 32 segments) cannot push
	// the content column off-screen on narrow viewports; the guide line stays.
	const visualDepth = Math.min(depth, 8);
	return (
		<li {...liProps} data-entry-row={dataEntryRow}>
			<div className={`${leading ? TREE_ROW_GRID_LEADING : TREE_ROW_GRID_PLAIN}${grabbable ? ' cursor-grab' : ''} select-none`}>
				{leading}
				<div
					className={`flex min-w-0 items-center gap-2${guided ? ' border-l-2 border-gray-200' : ''}`}
					style={{ paddingLeft: visualDepth * TREE_DEPTH_INDENT_PX - (guided ? 2 : 0) }}
				>
					{glyph ?? <span className="w-6 shrink-0" aria-hidden="true" />}
					<div className="min-w-0 flex-1">{body}</div>
				</div>
				<div className="flex shrink-0 items-center gap-2">{actions}</div>
			</div>
			{framed && children ? <div className="ml-3 border-l-2 border-gray-200 pl-3">{children}</div> : children}
		</li>
	);
}

// Plain folder glyph for rows without an expand toggle (search results): the same 20px
// FolderIcon the toggle button carries, in the shared directory amber.
export function StaticFolderIcon() {
	return <FolderIcon width={20} height={20} className="shrink-0 text-gray-400" />;
}

// The one loading/empty/error line inside every directory tree: the same
// TreeRow + folder glyph + grey text the move/copy and provider browsers hand
// wrote in two places.
export function TreeStatusRow({
	depth = 0,
	guide = false,
	leading,
	text,
}: {
	depth?: number;
	guide?: boolean;
	leading?: ReactNode;
	text: ReactNode;
}) {
	return (
		<TreeRow
			depth={depth}
			guide={guide}
			leading={leading}
			glyph={<TreeRowGlyph kind="directory" />}
			body={<span className="text-xs text-gray-500">{text}</span>}
		/>
	);
}

// The one selectable directory row for every picker tree: toggle + name button
// with the selected destination in semibold blue. The move/copy dialog and the
// provider local-root browser only differ in data source after this.
export function SelectableDirRow({
	depth,
	name,
	path,
	selected,
	open,
	onSelect,
	onToggle,
	guide,
}: {
	depth: number;
	name: string;
	path: string;
	selected: boolean;
	open: boolean;
	onSelect: () => void;
	onToggle: () => void;
	guide?: boolean;
}) {
	return (
		<TreeRow
			depth={depth}
			guide={guide ?? depth > 0}
			glyph={<TreeRowGlyph kind="directory" toggle={<FolderToggleButton open={open} name={name} onToggle={onToggle} />} />}
			body={<RowBody name={name} title={path} kind="directory" selected={selected} onPress={onSelect} />}
		/>
	);
}

function defaultFileRow(
	file: ShareTreeFile,
	actions: {
		onDownload?: (file: ShareTreeFile) => void;
		downloadLabel?: (file: ShareTreeFile) => string;
		onDownloadUnavailable?: (file: ShareTreeFile) => void;
	},
): ReactNode {
	const base = file.path.includes('/') ? (file.path.split('/').pop() as string) : file.path;
	const hasMeta = file.size !== undefined || file.modifiedAt != null || file.extra !== undefined;
	const meta = hasMeta ? { size: file.size, modifiedAt: file.modifiedAt ?? null, extra: file.extra } : undefined;
	const subtitle = hasMeta ? undefined : file.subtitle;
	const download = actions.onDownload ? (
		file.dead ? (
			<DownloadIconButton
				label={actions.downloadLabel?.(file) ?? file.path}
				disabled
				disabledReason={file.subtitle ?? actions.downloadLabel?.(file) ?? file.path}
				onPress={() => actions.onDownloadUnavailable?.(file)}
			/>
		) : (
			<DownloadIconButton label={actions.downloadLabel?.(file) ?? file.path} onPress={() => actions.onDownload?.(file)} />
		)
	) : undefined;
	return (
		<TreeRow
			glyph={<TreeRowGlyph kind="file" dimmed={file.dead} />}
			body={<RowBody name={base} title={file.path} kind="file" meta={meta} subtitle={subtitle} dimmed={file.dead} />}
			actions={
				file.onRemove ? (
					<RowRemoveButton label={file.removeLabel ?? file.path} title={file.removeLabel ?? file.path} onPress={file.onRemove} />
				) : (
					download
				)
			}
		/>
	);
}

// The toggle lives on every directory: top-level folders start open, nested ones start
// closed, and the user's choice sticks for the rest of the session.
export function ShareFileTree({
	files,
	onRemoveDir,
	removeDirLabel,
	onDownload,
	downloadLabel,
	onDownloadUnavailable,
	onDownloadDir,
	downloadDirLabel,
	onDownloadDirUnavailable,
	downloadDirDisabledLabel,
	expandTopLevel = true,
}: ShareFileTreeProps) {
	const [toggled, setToggled] = useState<Map<string, boolean>>(new Map());
	const root = buildTree(files);

	const isOpen = (node: TreeNode): boolean => {
		const explicit = toggled.get(node.fullPath);
		return explicit ?? (node.depth === 0 ? expandTopLevel : false);
	};

	const toggle = (node: TreeNode) => {
		setToggled((current) => {
			const next = new Map(current);
			next.set(node.fullPath, !isOpen(node));
			return next;
		});
	};

	// A directory offers a bundle download only while something under it still downloads
	const hasLiveFiles = (node: TreeNode): boolean => {
		if (node.files.some((file) => !file.dead)) return true;
		return [...node.children.values()].some((child) => hasLiveFiles(child));
	};

	const renderNode = (node: TreeNode): ReactNode => (
		<ul className="divide-y divide-gray-100">
			{sortNodes(node.children.values()).map((child) => {
				const open = isOpen(child);
				return (
					<TreeRow
						key={`dir:${child.fullPath}`}
						glyph={
							<TreeRowGlyph kind="directory" toggle={<FolderToggleButton open={open} name={child.name} onToggle={() => toggle(child)} />} />
						}
						body={<RowBody name={child.name} kind="directory" />}
						actions={
							<>
								{onDownloadDir &&
									downloadDirLabel &&
									(hasLiveFiles(child) ? (
										<DownloadIconButton label={downloadDirLabel(child.fullPath)} onPress={() => onDownloadDir(child.fullPath)} />
									) : (
										<DownloadIconButton
											label={downloadDirLabel(child.fullPath)}
											disabled
											disabledReason={downloadDirDisabledLabel?.(child.fullPath) ?? downloadDirLabel(child.fullPath)}
											onPress={() => onDownloadDirUnavailable?.(child.fullPath)}
										/>
									))}
								{onRemoveDir && removeDirLabel && (
									<RowRemoveButton
										label={removeDirLabel(child.fullPath)}
										title={removeDirLabel(child.fullPath)}
										onPress={() => onRemoveDir(child.fullPath)}
									/>
								)}
							</>
						}
						framed
					>
						{open && renderNode(child)}
					</TreeRow>
				);
			})}
			{[...node.files]
				.sort((a, b) => a.path.localeCompare(b.path))
				.map((file) => (
					<Fragment key={file.key}>{defaultFileRow(file, { onDownload, downloadLabel, onDownloadUnavailable })}</Fragment>
				))}
		</ul>
	);

	return renderNode(root);
}
