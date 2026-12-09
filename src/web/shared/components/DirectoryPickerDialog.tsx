import type { ReactNode } from 'react';
import { Button } from '@/components/ui';
import { Dialog } from '@/components/Dialog';

export interface DirectoryPickerDialogProps {
	/** Dialog title. */
	title: string;
	onClose: () => void;
	/** Optional breadcrumb / location navigation slot rendered above the tree. */
	breadcrumb?: ReactNode;
	/** The directory tree (callers render their own list with TreeRow slots). */
	tree: ReactNode;
	/** Scroll-container height; callers keep their current size to avoid visual changes. */
	treeMaxHeightClass?: string;
	/** Optional note directly under the tree (e.g. truncation hints). */
	belowTree?: ReactNode;
	/** Optional slot between the tree and the new-folder row (e.g. rename field). */
	extra?: ReactNode;
	/** Inline new-folder row (shared by every directory picker). */
	newFolderValue: string;
	onNewFolderChange: (value: string) => void;
	onCreateFolder: () => void;
	creating: boolean;
	createDisabled?: boolean;
	newFolderPlaceholder: string;
	newFolderAriaLabel: string;
	createLabel: string;
	/** Optional slot after the create button (e.g. the move/copy overwrite checkbox). */
	newFolderAfter?: ReactNode;
	/** Optional creation-error line rendered under the new-folder row. */
	createError?: ReactNode;
	/** Footer status line (currently selected directory). */
	footerStatus: ReactNode;
	footerStatusTitle?: string;
	cancelLabel: string;
	confirmLabel: string;
	confirmDisabled?: boolean;
	busy?: boolean;
	onConfirm: () => void;
}

/**
 * The single shared directory-picker shell. Every place that asks the user to
 * pick a directory renders this dialog and injects its own behavior through
 * props and slots: the move/copy destination tree and the provider local-root
 * browser only differ in data source, breadcrumb and footer extras, so the
 * dialog frame, the scrollable tree container, the inline new-folder row and
 * the footer stay in exactly one place. Tree rows themselves keep using the
 * shared TreeRow / FolderToggleButton / TreeRowGlyph slots from ShareFileTree.
 */
export function DirectoryPickerDialog({
	title,
	onClose,
	breadcrumb,
	tree,
	treeMaxHeightClass = 'max-h-[40vh]',
	belowTree,
	extra,
	newFolderValue,
	onNewFolderChange,
	onCreateFolder,
	creating,
	createDisabled = false,
	newFolderPlaceholder,
	newFolderAriaLabel,
	createLabel,
	newFolderAfter,
	createError,
	footerStatus,
	footerStatusTitle,
	cancelLabel,
	confirmLabel,
	confirmDisabled = false,
	busy = false,
	onConfirm,
}: DirectoryPickerDialogProps) {
	return (
		<Dialog title={title} onClose={onClose}>
			{breadcrumb}
			<div className={`overflow-y-auto ${treeMaxHeightClass}`}>{tree}</div>
			{belowTree}
			{extra}
			<div className="mt-3 flex flex-wrap items-center gap-2">
				<input
					value={newFolderValue}
					onChange={(event) => onNewFolderChange(event.target.value)}
					placeholder={newFolderPlaceholder}
					aria-label={newFolderAriaLabel}
					className="w-36 min-w-0 flex-1 rounded-md border border-gray-300 px-2 py-1.5 text-sm sm:max-w-56"
				/>
				<Button disabled={creating || busy || createDisabled} onClick={onCreateFolder}>
					{createLabel}
				</Button>
				{newFolderAfter}
			</div>
			{createError}
			<div className="mt-3 flex flex-wrap items-center gap-2">
				<p className="min-w-0 flex-1 truncate font-mono text-xs text-gray-700" title={footerStatusTitle}>
					{footerStatus}
				</p>
				<Button onClick={onClose}>{cancelLabel}</Button>
				<Button variant="primary" disabled={busy || confirmDisabled} onClick={onConfirm}>
					{confirmLabel}
				</Button>
			</div>
		</Dialog>
	);
}
