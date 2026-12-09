import { useEffect, useState, type FormEvent } from 'react';
import { Button } from '@/components/ui';
import { filesApi } from '@/lib/files-api';
import { hexRow, parseOffset, ROW_BYTES } from '@/lib/hex';
import { useI18n } from '@/i18n/I18nProvider';

const PAGE_BYTES = 4096;

interface HexViewerProps {
	storageId: string;
	path: string;
	/** the size from the listing; the first read corrects it when the server knows better */
	size?: number;
	onFailure: (error: unknown) => void;
}

// Read-only hex dump, one 4 KiB page at a time over Range reads, so a file of any size opens instantly
export function HexViewer({ storageId, path, size, onFailure }: HexViewerProps) {
	const { t } = useI18n();
	const [start, setStart] = useState(0);
	const [total, setTotal] = useState<number | null>(size ?? null);
	const [page, setPage] = useState<Uint8Array | null>(null);
	const [jump, setJump] = useState('');
	const [jumpInvalid, setJumpInvalid] = useState(false);

	useEffect(() => {
		const controller = new AbortController();
		filesApi
			.readBytes(storageId, path, start, PAGE_BYTES, controller.signal)
			.then((result) => {
				setPage(result.bytes);
				if (result.size !== null) setTotal(result.size);
			})
			.catch((error) => {
				if (!controller.signal.aborted) onFailure(error);
			});
		return () => controller.abort();
	}, [storageId, path, start, onFailure]);

	const lines: string[] = [];
	if (page) for (let i = 0; i < page.length; i += ROW_BYTES) lines.push(hexRow(page.subarray(i, i + ROW_BYTES), start + i));
	const end = start + (page?.length ?? 0);
	const hasNext = total !== null ? end < total : (page?.length ?? 0) === PAGE_BYTES;

	const go = (event: FormEvent) => {
		event.preventDefault();
		const offset = parseOffset(jump);
		const limit = total ?? Number.MAX_SAFE_INTEGER;
		if (offset === null || offset >= Math.max(limit, 1)) {
			setJumpInvalid(true);
			return;
		}
		setJumpInvalid(false);
		setStart(Math.floor(offset / PAGE_BYTES) * PAGE_BYTES);
	};

	return (
		<div>
			<div className="mb-2 flex flex-wrap items-center gap-2">
				<Button size="sm" disabled={start === 0} onClick={() => setStart(Math.max(0, start - PAGE_BYTES))}>
					{t('myfiles.hexPrev')}
				</Button>
				<Button size="sm" disabled={!hasNext} onClick={() => setStart(start + PAGE_BYTES)}>
					{t('myfiles.hexNext')}
				</Button>
				<form onSubmit={go} className="flex items-center gap-1">
					<input
						value={jump}
						onChange={(event) => setJump(event.target.value)}
						aria-label={t('myfiles.hexOffset')}
						aria-invalid={jumpInvalid}
						placeholder={t('myfiles.hexOffsetHint')}
						className="w-44 rounded-md border border-gray-300 px-2 py-1 font-mono text-xs aria-[invalid=true]:border-red-500"
					/>
					<Button size="sm" htmlType="submit">
						{t('myfiles.hexGo')}
					</Button>
				</form>
				{total !== null && page && (
					<span className="ml-auto text-xs tabular-nums text-gray-500" aria-live="polite">
						{t('myfiles.hexRange', { from: page.length ? start : 0, to: Math.max(end - 1, 0), total })}
					</span>
				)}
			</div>
			<pre
				tabIndex={0}
				aria-label={path}
				className="max-h-[min(60dvh,36rem)] overflow-auto rounded-md border border-gray-200 bg-gray-50 p-2 font-mono text-xs leading-5 text-gray-800 focus-visible:outline-2 focus-visible:outline-blue-500"
			>
				{page ? lines.join('\n') : ''}
			</pre>
		</div>
	);
}
