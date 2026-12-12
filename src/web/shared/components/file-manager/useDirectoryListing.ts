import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { filesApi, FilesRequestError, type FileEntry } from '@/lib/files-api';
import { useI18n } from '@/i18n/I18nProvider';

export interface ExpandedDir {
	entries: FileEntry[];
	cursor: string | null;
	loading: boolean;
}

type Flash = { kind: 'error' | 'ok'; text: string };

/**
 * The current directory's page list plus its inline-expanded subfolders. A request for a folder the
 * user has already left must not overwrite the folder now on screen, hence the request sequence.
 */
export function useDirectoryListing({
	storageId,
	busy,
	failure,
	setMessage,
}: {
	storageId: string;
	busy: boolean;
	failure: (error: unknown) => string;
	setMessage: (message: Flash) => void;
}) {
	const { t } = useI18n();
	const [entries, setEntries] = useState<FileEntry[] | null>(null);
	const [cursor, setCursor] = useState<string | null>(null);
	const [loading, setLoading] = useState(true);
	// Keyed by absolute directory path. Cleared whenever the current directory changes or its contents are rewritten.
	const [expanded, setExpanded] = useState<Record<string, ExpandedDir>>({});
	const requestSeq = useRef(0);

	const load = useCallback(
		async (targetStorage: string, targetPath: string, from: string | null, replace: boolean) => {
			const seq = ++requestSeq.current;
			setLoading(true);
			if (replace) {
				setEntries(null);
				setCursor(null);
			}
			try {
				const page = await filesApi.list(targetStorage, targetPath, from ?? undefined);
				if (seq !== requestSeq.current) return;
				setEntries((current) => (replace || !current ? page.entries : [...current, ...page.entries]));
				setCursor(page.cursor);
			} catch (error) {
				if (seq !== requestSeq.current) return;
				setMessage({
					kind: 'error',
					text: error instanceof FilesRequestError && error.status !== 401 ? t('myfiles.loadFailed') : failure(error),
				});
			} finally {
				if (seq === requestSeq.current) setLoading(false);
			}
		},
		[failure, setMessage, t],
	);

	/** Reloads a directory from the start, collapsing every expanded subfolder. */
	const reload = useCallback(
		async (targetStorage: string, targetPath: string) => {
			setExpanded({});
			await load(targetStorage, targetPath, null, true);
		},
		[load],
	);

	/** Drops the listing and any request still in flight, ahead of navigating elsewhere. */
	const reset = () => {
		++requestSeq.current;
		setEntries(null);
		setCursor(null);
		setExpanded({});
		setLoading(true);
	};

	const toggleDir = (absPath: string) => {
		if (busy) return;
		if (expanded[absPath]) {
			const next = { ...expanded };
			delete next[absPath];
			setExpanded(next);
			return;
		}
		setExpanded((current) => ({ ...current, [absPath]: { entries: [], cursor: null, loading: true } }));
		void filesApi
			.list(storageId, absPath)
			.then((page) => {
				setExpanded((current) => {
					if (!current[absPath]) return current;
					return { ...current, [absPath]: { entries: page.entries, cursor: page.cursor, loading: false } };
				});
			})
			.catch((error: unknown) => {
				setExpanded((current) => {
					if (!current[absPath]) return current;
					const next = { ...current };
					delete next[absPath];
					return next;
				});
				setMessage({ kind: 'error', text: failure(error) });
			});
	};

	const loadMoreDir = (absPath: string) => {
		const state = expanded[absPath];
		if (!state || state.loading || !state.cursor || busy) return;
		setExpanded((current) => ({ ...current, [absPath]: { ...state, loading: true } }));
		void filesApi
			.list(storageId, absPath, state.cursor)
			.then((page) => {
				setExpanded((current) => {
					const currentState = current[absPath];
					if (!currentState) return current;
					return { ...current, [absPath]: { entries: [...currentState.entries, ...page.entries], cursor: page.cursor, loading: false } };
				});
			})
			.catch((error: unknown) => {
				setExpanded((current) => {
					const currentState = current[absPath];
					return currentState ? { ...current, [absPath]: { ...currentState, loading: false } } : current;
				});
				setMessage({ kind: 'error', text: failure(error) });
			});
	};

	return { entries, setEntries, cursor, loading, expanded, setExpanded, load, reload, reset, toggleDir, loadMoreDir };
}

/** Search one directory from its first page; normal listing and expansion state stay independent. */
export function useDirectorySearch(storageId: string, path: string, query: string, listing: FileEntry[] | null) {
	const [attempt, setAttempt] = useState(0);
	const enabled = query !== '';
	const key = JSON.stringify([storageId, path, attempt]);
	const [result, setResult] = useState<{ key: string; listing: FileEntry[] | null; entries: FileEntry[]; failed: boolean }>();
	const retry = () => setAttempt((value) => value + 1);

	useEffect(() => {
		if (!enabled || !listing) return;
		const controller = new AbortController();
		const search = async () => {
			const entries = new Map<string, FileEntry>();
			const seen = new Set<string>();
			let cursor: string | null = null;
			try {
				do {
					const page = await filesApi.list(storageId, path, cursor ?? undefined, controller.signal);
					for (const entry of page.entries) entries.set(entry.path, entry);
					cursor = page.cursor;
					if (cursor && seen.has(cursor)) throw new Error('Repeated directory cursor');
					if (cursor) seen.add(cursor);
				} while (cursor && !controller.signal.aborted);
				if (!controller.signal.aborted) setResult({ key, listing, entries: [...entries.values()], failed: false });
			} catch {
				if (!controller.signal.aborted) setResult({ key, listing, entries: [], failed: true });
			}
		};
		const timer = window.setTimeout(() => void search(), 200);
		return () => {
			window.clearTimeout(timer);
			controller.abort();
		};
	}, [enabled, key, listing, path, storageId]);

	const current = result?.key === key && result.listing === listing ? result : undefined;
	const matches = useMemo(() => current?.entries.filter((entry) => entry.name.toLowerCase().includes(query)), [current, query]);
	return { entries: matches, failed: current?.failed === true, retry, clear: () => setResult(undefined) };
}
