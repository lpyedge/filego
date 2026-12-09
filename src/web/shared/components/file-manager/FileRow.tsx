import { useRef, useState } from 'react';
import { hideGhost, showGhost } from './DragGhost';
import { useRowTouch } from './useRowTouch';
import { MoreButton } from '@/components/Menu';
import { DownloadIconButton, RowBody, TreeRow, TreeRowGlyph } from '@/components/ShareFileTree';
import { filesApi, type FileEntry } from '@/lib/files-api';
import type { useI18n } from '@/i18n/I18nProvider';

// A press that turns into a drag too fast is usually a click with jitter:
// cancel the native drag unless the button was held down first, so a plain
// click never flashes the ghost badge or dims the row.
const DRAG_HOLD_MS = 120;

type PressStart = { x: number; y: number; time: number };

type I18nT = ReturnType<typeof useI18n>['t'];

export interface FileRowApi {
	toggleCheck: (path: string, index: number, checked: boolean, shiftKey: boolean) => void;
	rowClick: (entry: FileEntry, index: number, event: React.MouseEvent) => void;
	rowDoubleClick: (entry: FileEntry, event: React.MouseEvent) => void;
	rowMenu: (clientX: number, clientY: number, entry: FileEntry, returnFocus: HTMLElement | null) => void;
	// Touch drag of a long-pressed row onto the share bubble: selects the row when it is not selected, then adds it
	// (or the whole selection) to the share
	touchShare: (entry: FileEntry, index: number) => void;
	// How many entries a drag of this row carries: the whole selection when the row is part of one, else 1
	dragCount: (entry: FileEntry) => number;
	// The one drag ghost element of the file manager
	dragGhost: () => HTMLElement | null;
	dragStartEntry: (entry: FileEntry, event: React.DragEvent) => void;
	goTo: (path: string) => void;
	selectOnly: (path: string, index: number) => void;
	openEntry: (entry: FileEntry) => void;
	downloadDir: (entry: FileEntry, knownEmpty?: boolean) => void;
}

interface FileRowProps {
	entry: FileEntry;
	index: number;
	checked: boolean;
	busy: boolean;
	listLoading: boolean;
	storageId: string;
	shareDrag: boolean;
	toggle: React.ReactNode;
	/** Inline-expansion depth: only the icon-plus-text block indents, never the checkbox. */
	depth: number;
	/** An expanded directory known to hold nothing: its download renders disabled. */
	dirEmpty?: boolean;
	t: I18nT;
	locale: string;
	api: FileRowApi;
}

// One row of the file list, shared by the current directory and every inline-expanded
// subdirectory. Long-press, drag and keyboard behaviors live here; selection math that
// needs the flat list order stays with the parent, which passes flat-list indices.
export function FileRow(props: FileRowProps) {
	const { entry, index, checked, busy, listLoading, storageId, shareDrag, toggle, depth, dirEmpty, t, api } = props;
	const pressStart = useRef<PressStart | null>(null);
	// While the row itself is being dragged (mouse drag toward the share
	// composer), dim it so the drag source stays visible under the ghost badge.
	const [dragging, setDragging] = useState(false);
	const touch = useRowTouch({
		enabled: shareDrag,
		ghost: api.dragGhost,
		describe: () => ({ kind: entry.kind, count: api.dragCount(entry) }),
		onDrop: () => api.touchShare(entry, index),
	});
	// A fine pointer drags with the mouse; on a touch screen the browser's own drag would fight the long press
	const mouseDrag = shareDrag && !window.matchMedia('(pointer: coarse)').matches;
	const holdTimer = useRef<number | null>(null);
	const [mouseHold, setMouseHold] = useState(false);
	const endHold = () => {
		if (holdTimer.current !== null) window.clearTimeout(holdTimer.current);
		holdTimer.current = null;
		const ghost = api.dragGhost();
		if (ghost && ghost.style.opacity === '1') hideGhost(ghost);
		setMouseHold(false);
	};
	return (
		<>
			<TreeRow
				depth={depth}
				guide
				leading={
					<input
						type="checkbox"
						checked={checked}
						disabled={busy}
						aria-label={t('myfiles.selectItem', { name: entry.name })}
						onChange={(event) => {
							const shift =
								event.nativeEvent instanceof MouseEvent &&
								(event.nativeEvent.shiftKey || (event as unknown as { shiftKey?: boolean }).shiftKey);
							api.toggleCheck(entry.path, index, event.target.checked, !!shift);
						}}
						onClick={(event) => {
							if (event.shiftKey) {
								event.preventDefault();
								api.toggleCheck(entry.path, index, (event.currentTarget as HTMLInputElement).checked, true);
							}
						}}
						className="h-4 w-4 shrink-0 rounded border-gray-300"
					/>
				}
				glyph={<TreeRowGlyph kind={entry.kind} toggle={toggle ?? undefined} />}
				body={
					entry.kind === 'directory' ? (
						<RowBody
							name={entry.name}
							kind="directory"
							meta={{ modifiedAt: entry.modifiedAt ?? null }}
							onPress={() => api.goTo(entry.path)}
							disabled={busy}
							dataPrimary
						/>
					) : (
						<RowBody name={entry.name} kind="file" meta={{ size: entry.size, modifiedAt: entry.modifiedAt ?? null }} />
					)
				}
				actions={
					<>
						{entry.kind === 'file' ? (
							<DownloadIconButton
								label={`${t('myfiles.download')} · ${entry.name}`}
								href={filesApi.contentUrl(storageId, entry.path)}
								downloadName={entry.name}
							/>
						) : (
							<DownloadIconButton
								label={`${t('myfiles.download')} · ${entry.name}`}
								disabled={dirEmpty}
								disabledReason={dirEmpty ? t('retrieve.folderEmpty') : undefined}
								onPress={() => api.downloadDir(entry, dirEmpty)}
							/>
						)}
						<MoreButton
							label={`${entry.name} · ${t('myfiles.more')}`}
							disabled={busy || listLoading}
							align="right"
							onClick={() => {
								const button = document.activeElement as HTMLElement | null;
								const rect = button?.getBoundingClientRect();
								const x = rect ? Math.min(rect.left, window.innerWidth - 240) : window.innerWidth / 2;
								const y = rect ? rect.bottom + 4 : window.innerHeight / 2;
								api.rowMenu(x, y, entry, button);
							}}
							className="[--iconbtn-size:2.75rem] sm:[--iconbtn-size:1.75rem]"
						/>
					</>
				}
				dataEntryRow={entry.path}
				grabbable={shareDrag}
				liProps={{
					ref: touch.ref,
					draggable: mouseDrag,
					onMouseDown: (event) => {
						if (event.button !== 0) return;
						pressStart.current = { x: event.clientX, y: event.clientY, time: Date.now() };
						// The hold completes: the same ghost as on touch appears under the pointer, ready to drag
						if (!mouseDrag || (event.target as HTMLElement).closest('button, a, input, select, textarea')) return;
						const { clientX, clientY } = event;
						holdTimer.current = window.setTimeout(() => {
							const ghost = api.dragGhost();
							if (!ghost) return;
							showGhost(ghost, entry.kind, api.dragCount(entry), clientX, clientY);
							setMouseHold(true);
							window.addEventListener('mouseup', endHold, { once: true });
						}, DRAG_HOLD_MS);
					},
					onMouseUp: () => {
						pressStart.current = null;
						endHold();
					},
					onDragStart: (event) => {
						const start = pressStart.current;
						const held = start ? Date.now() - start.time : Number.POSITIVE_INFINITY;
						if (held < DRAG_HOLD_MS) {
							event.preventDefault();
							return;
						}
						setDragging(true);
						api.dragStartEntry(entry, event);
						if (holdTimer.current !== null) window.clearTimeout(holdTimer.current);
						setMouseHold(false);
					},
					onDragEnd: () => setDragging(false),
					onContextMenu: (event) => {
						event.preventDefault();
						event.stopPropagation();
						// A touch long press raises this too: touch has the More button instead
						if (touch.touching()) return;
						api.rowMenu(event.clientX, event.clientY, entry, event.currentTarget as HTMLElement);
					},
					onClick: (event) => api.rowClick(entry, index, event),
					onDoubleClick: (event) => api.rowDoubleClick(entry, event),
					className: `[-webkit-touch-callout:none] ${checked ? 'bg-blue-50' : ''}${dragging || touch.holding || mouseHold ? ' opacity-50' : ''}`,
					'aria-selected': checked,
				}}
			/>
		</>
	);
}
